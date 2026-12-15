import path from 'node:path';
import { getLiveBot } from './bot.js';
import { HOSTS, createFuturesClient } from './client.js';
import { withTradingLock } from './lock.js';
import { getSuperTrendBot } from './stBot.js';
import { UserError, cancelOrders, closePosition, describeError, getStatus, openPosition, protectPosition } from './service.js';

/**
 * API local del panel "Operar" en /api/futures/*. Corre dentro del servidor de Vite (npm run dev o
 * npm run preview), así las API keys se quedan en este equipo.
 *
 * Configuración (archivo .env.local en la carpeta del proyecto, no se sube a git):
 *   BINANCE_ENV=demo | live                      demo por defecto
 *   BINANCE_DEMO_API_KEY / BINANCE_DEMO_API_SECRET  keys de Demo Trading (demo.binance.com)
 *   BINANCE_LIVE_API_KEY / BINANCE_LIVE_API_SECRET  keys reales (binance.com)
 *   BINANCE_MAX_MARGIN_USD=50                    tope de margen por operación
 *   BINANCE_MAX_LEVERAGE=20                      tope de apalancamiento
 *   BINANCE_BOT_MAX_TRADES_PER_DAY=3             tope de operaciones que abre el bot por día
 *
 * Protecciones: solo acepta peticiones desde este equipo (dirección y Host locales, Origin de la
 * misma app), con la cabecera X-Trading-UI (así otra página web no puede enviar órdenes), y las
 * órdenes deben nombrar el entorno activo: si cambias de demo a real, el panel tiene que
 * enterarse antes de poder operar.
 */
// Bots en vivo: se elige uno al encender y nunca corren dos a la vez (una posición por símbolo)
const BOT_NAMES = { sma: 'la SMA', supertrend: 'SuperTrend 4h' };

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function readConfig(env) {
  const name = (env.BINANCE_ENV || 'demo').trim().toLowerCase();
  if (!(name in HOSTS)) throw new UserError(`BINANCE_ENV debe ser "demo" o "live" (está en "${env.BINANCE_ENV}")`, 500);
  const prefix = `BINANCE_${name.toUpperCase()}_API_`;
  // Los valores de ejemplo de .env.local ("PON_AQUI_...") cuentan como vacíos
  const value = (key) => {
    const v = env[key]?.trim() || '';
    return /^PON_AQUI/i.test(v) ? '' : v;
  };
  const apiKey = value(`${prefix}KEY`);
  const apiSecret = value(`${prefix}SECRET`);
  const positive = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);
  return {
    env: name,
    baseUrl: env.BINANCE_BASE_URL?.trim() || HOSTS[name], // solo para pruebas
    apiKey,
    apiSecret,
    configured: Boolean(apiKey && apiSecret),
    missing: [!apiKey && `${prefix}KEY`, !apiSecret && `${prefix}SECRET`].filter(Boolean),
    maxMarginUsd: positive(env.BINANCE_MAX_MARGIN_USD, 50),
    maxLeverage: Math.min(125, Math.floor(positive(env.BINANCE_MAX_LEVERAGE, 20))),
    maxTradesPerDay: Math.floor(positive(env.BINANCE_BOT_MAX_TRADES_PER_DAY, 3)),
  };
}

function rejectReason(req) {
  if (!LOOPBACK.has(req.socket.remoteAddress)) return 'Solo se acepta desde este equipo';
  const host = String(req.headers.host || '').toLowerCase();
  if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ''))) return 'Host no permitido';
  const origin = req.headers.origin;
  if (origin) {
    let originHost = null;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      // origen inválido
    }
    if (originHost !== host) return 'Origen no permitido';
  }
  if (req.headers['x-trading-ui'] !== '1') return 'Falta la cabecera del panel';
  if (req.method === 'POST' && !String(req.headers['content-type'] || '').startsWith('application/json')) return 'Se espera JSON';
  return null;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 10_000) reject(new UserError('Petición demasiado grande', 413));
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new UserError('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

const ACTIONS = {
  open: (client, cfg, body) => openPosition(client, cfg, body),
  close: (client) => closePosition(client),
  cancel: (client) => cancelOrders(client),
  protect: (client, cfg, body) => protectPosition(client, body),
};

export function createFuturesMiddleware({ getEnv, fetchImpl = fetch, log = console, logDir = null, bot = null, stBot = null }) {
  const clients = new Map(); // conserva el ajuste de reloj y la caché de filtros entre peticiones
  const bots = {
    sma: bot ?? getLiveBot({ logDir, fetchImpl }),
    supertrend: stBot ?? getSuperTrendBot({ logDir, fetchImpl }),
  };
  const activeBot = () => Object.keys(bots).find((k) => bots[k].status().running) ?? null;
  const askedBot = (req) => {
    const v = new URL(req.url, 'http://local').searchParams.get('strategy');
    return v && Object.hasOwn(bots, v) ? v : 'sma';
  };
  const botStatus = (key, cfg) => ({ ...bots[key].status(cfg), kind: key });
  let starting = false;
  const clientFor = (cfg) => {
    const key = `${cfg.baseUrl}|${cfg.apiKey}|${cfg.apiSecret}`;
    if (!clients.has(key)) {
      clients.clear();
      clients.set(key, createFuturesClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, apiSecret: cfg.apiSecret, fetchImpl }));
    }
    return clients.get(key);
  };
  const checkEnv = (body, cfg) => {
    if (body.env !== cfg.env) {
      throw new UserError(`El panel pidió operar en "${body.env}" pero el servidor está en "${cfg.env}". Actualiza y revisa de nuevo.`, 409);
    }
    if (!cfg.configured) throw new UserError(`Faltan ${cfg.missing.join(' y ')} en .env.local`, 400);
  };

  return async function futuresApi(req, res, next) {
    const route = (req.url || '').split('?')[0];
    if (!route.startsWith('/api/futures/')) return next();
    const reason = rejectReason(req);
    if (reason) return send(res, 403, { error: reason });
    const action = route.slice('/api/futures/'.length);
    try {
      const cfg = readConfig(getEnv());
      const client = clientFor(cfg);
      if (req.method === 'GET') {
        if (action === 'status') return send(res, 200, await getStatus(client, cfg));
        // El que está encendido; con los dos apagados, el que pide el panel
        if (action === 'bot') return send(res, 200, botStatus(activeBot() ?? askedBot(req), cfg));
        if (action === 'bot/preview') return send(res, 200, { ...(await bots[askedBot(req)].preview(cfg)), kind: askedBot(req) });
        return send(res, 404, { error: 'Ruta no encontrada' });
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'Ruta no encontrada' });
      const body = await readJson(req);
      if (action === 'bot/stop') {
        const key = activeBot() ?? askedBot(req);
        for (const b of Object.values(bots)) b.stop();
        return send(res, 200, botStatus(key, cfg));
      }
      if (action === 'bot/start') {
        checkEnv(body, cfg);
        const key = body.strategy ?? 'sma';
        if (!Object.hasOwn(bots, key)) throw new UserError('Estrategia del bot inválida');
        const other = activeBot();
        if (other && other !== key) throw new UserError(`Ya está encendido el bot de ${BOT_NAMES[other]}: apágalo antes de encender otro`, 409);
        if (starting) throw new UserError('El bot se está encendiendo; espera un momento', 409);
        starting = true;
        try {
          await bots[key].start(cfg);
        } finally {
          starting = false;
        }
        log.info?.(`[futuros ${cfg.env}] bot de ${BOT_NAMES[key]} encendido`);
        return send(res, 200, botStatus(key, cfg));
      }
      if (!(action in ACTIONS)) return send(res, 404, { error: 'Ruta no encontrada' });
      checkEnv(body, cfg);
      const r = await withTradingLock('panel', () => ACTIONS[action](client, cfg, body));
      if (r.busy) throw new UserError(r.busy === 'bot' ? 'El bot está enviando una orden; espera un momento' : 'Hay otra orden en curso; espera a que termine', 409);
      log.info?.(`[futuros ${cfg.env}] ${action} ok`);
      return send(res, 200, r.value);
    } catch (e) {
      const status = e instanceof UserError ? e.status : 502;
      if (!(e instanceof UserError)) log.warn?.(`[futuros] ${action}: ${describeError(e)}`);
      return send(res, status, { error: describeError(e) });
    }
  };
}

/** Plugin de Vite: monta la API en el servidor de desarrollo y en el de vista previa. */
export function futuresApiPlugin() {
  let middleware;
  return {
    name: 'binance-futures-api',
    async configResolved(config) {
      const { loadEnv } = await import('vite');
      // Se relee en cada petición: si cambias .env.local no hace falta reiniciar
      middleware = createFuturesMiddleware({
        getEnv: () => loadEnv(config.mode, config.envDir, 'BINANCE_'),
        log: config.logger,
        logDir: path.join(config.root, 'logs'),
      });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => middleware(req, res, next));
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => middleware(req, res, next));
    },
  };
}
