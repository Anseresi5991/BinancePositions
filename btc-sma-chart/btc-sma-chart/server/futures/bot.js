import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { SYMBOL, planOrder } from '../../src/lib/futures.js';
import { HISTORY_BARS, evaluateSignal, liveMargin, mainBarSeconds, nextEvaluation } from '../../src/lib/live.js';
import { DEFAULT_STRATEGY } from '../../src/lib/strategy.js';
import { createFuturesClient } from './client.js';
import { withTradingLock } from './lock.js';
import { UserError, cancelOrders, describeError, openPosition, protectPosition, tradingState } from './service.js';

/**
 * Bot en vivo con la estrategia por defecto (DEFAULT_STRATEGY) sobre BTCUSDC en futuros:
 * - 5 s antes del cierre de cada vela de 5m (hora de Binance) toma las últimas velas de futuros,
 *   trata la vela en formación como cerrada y evalúa la señal con el motor del backtest;
 * - si hay señal y no hay posición, abre a mercado con el % del saldo de la estrategia (con su
 *   mínimo y el tope del servidor), margen aislado y TP/SL de cierre total;
 * - una operación abierta a la vez (positionMode 'total'): la posición se lee de Binance al encender
 *   y en cada evaluación, así que la que quedó abierta antes de apagarlo (o una abierta a mano)
 *   bloquea abrir otra hasta que se cierre;
 * - si hay una posición sin TP o sin SL, se los pone (también al encender);
 * - tope de operaciones por día (cuenta también las del registro), y cada evaluación queda en
 *   logs/live-AAAA-MM.jsonl.
 * Corre dentro del servidor local (npm run dev): si se cierra, el bot se apaga y la posición
 * abierta conserva su TP/SL en Binance.
 */
const KEEP_EVALUATIONS = 60;
const LATE_MS = 1_000; // con menos de 1 s para el cierre ya no se opera esa vela
const RESYNC_MS = 3_600_000;

const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const STRATEGY_KEYS = [
  'sides', 'positionMode', 'mainTf', 'smaPeriod', 'minDepthPct', 'noTouchBars', 'filter15m', 'filter1h', 'filter4h', 'filter1d',
  'trendSmaPeriod', 'tpPct', 'slPct', 'cooldownDays', 'marginPct', 'marginUsd', 'leverage',
];

function compactSignal(sig) {
  const side = (x) => x && { ...x, runPct: Math.round(x.runPct * 1000) / 1000 };
  return { price: sig.price, sma: sig.sma, side: sig.side, agrees: sig.agrees, filters: sig.filters, short: side(sig.short), long: side(sig.long) };
}

export function createLiveBot({
  logDir,
  params = DEFAULT_STRATEGY,
  fetchImpl = fetch,
  makeClient = (cfg) => createFuturesClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, apiSecret: cfg.apiSecret, fetchImpl }),
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const strategy = { ...params };
  const barSec = mainBarSeconds(strategy);
  const interval = strategy.mainTf;
  let cfg = null;
  let client = null;
  let timer = null;
  let lastSync = 0;
  let history = []; // velas cerradas, en orden
  let preview = null; // { key, client }
  const s = { running: false, env: null, startedAt: null, stoppedAt: null, stopReason: null, next: null, position: null, evaluations: [], trades: [], logError: null };

  const logFile = () => {
    const d = new Date(now());
    return path.join(logDir, `live-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.jsonl`);
  };
  async function log(entry) {
    if (!logDir) return;
    try {
      await mkdir(logDir, { recursive: true });
      await appendFile(logFile(), `${JSON.stringify({ at: new Date(now()).toISOString(), env: cfg?.env, ...entry })}\n`);
    } catch (e) {
      s.logError = e.message;
    }
  }

  const todayTrades = () => {
    const d = new Date(now());
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return s.trades.filter((t) => t.openedAt >= start).length;
  };

  /** Operaciones abiertas en `env` según el registro del mes, así el tope por día aguanta reinicios. */
  async function tradesFromLog(env) {
    if (!logDir) return [];
    let text;
    try {
      text = await readFile(logFile(), 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of text.split('\n')) {
      try {
        const e = JSON.parse(line);
        if (e.type === 'evaluation' && e.decision === 'abierta' && e.env === env && e.order) {
          out.push({ openedAt: Date.parse(e.at), env, candleTime: e.candleTime, ...e.order });
        }
      } catch {
        // línea vacía o a medio escribir
      }
    }
    return out;
  }

  async function loadHistory() {
    const k = await client.klines(SYMBOL, interval, HISTORY_BARS);
    const t = client.serverNow();
    history = k.filter((c) => c.closeTime < t);
  }

  /** Historial cerrado + la vela en formación de `target`, o { error }. */
  async function candlesFor(target) {
    const recent = await client.klines(SYMBOL, interval, 5);
    const forming = recent.find((c) => c.time === target.candleTime);
    if (!forming) return { error: 'Binance todavía no tiene la vela en formación' };
    let gap = false; // el historial termina antes de las velas recientes (p. ej. el equipo estuvo suspendido)
    for (const c of recent) {
      if (c.time >= target.candleTime) continue;
      const last = history.at(-1);
      if (!last || c.time > last.time) {
        if (last && c.time !== last.time + barSec) gap = true;
        history.push(c);
      } else if (c.time === last.time) history[history.length - 1] = c;
    }
    const prevTime = target.candleTime - barSec;
    if (gap || history.at(-1)?.time !== prevTime) await loadHistory(); // hubo un corte: se recarga todo
    if (history.at(-1)?.time !== prevTime) return { error: 'falta la vela anterior en los datos de Binance' };
    if (history.length > HISTORY_BARS) history = history.slice(-HISTORY_BARS);
    return { candles: [...history.slice(-(HISTORY_BARS - 1)), forming] };
  }

  /** Con la vela anterior ya cerrada, ¿la señal que se vio 5 s antes se mantuvo? */
  function confirmPrevious(closedCandles) {
    const prev = s.evaluations[0];
    if (!prev?.signal || prev.candleTime !== closedCandles.at(-1).time) return;
    const side = evaluateSignal(closedCandles, strategy).side;
    prev.closedSide = side;
    prev.closedMatches = side === prev.signal.side;
  }

  function finish(rec) {
    rec.ms = Math.round(client.serverNow() - rec.startedAt);
    s.evaluations.unshift(rec);
    if (s.evaluations.length > KEEP_EVALUATIONS) s.evaluations.length = KEEP_EVALUATIONS;
    log({ type: 'evaluation', ...rec });
    return rec;
  }

  /**
   * La posición abierta en Binance según `account` (la fuente de verdad: así la reconoce aunque el
   * bot se haya apagado y encendido, o la hayas abierto a mano), con sus TP/SL.
   */
  function positionView(account, prev = s.position) {
    const p = account.positions[0];
    if (!p) return null;
    const trigger = (types) => account.algo.find((o) => types.includes(o.type))?.triggerPrice ?? null;
    const view = {
      side: p.side,
      size: p.size,
      entryPrice: p.entryPrice,
      count: account.positions.length,
      tp: trigger(['TAKE_PROFIT_MARKET', 'TAKE_PROFIT']),
      sl: trigger(['STOP_MARKET', 'STOP']),
      checkedAt: client.serverNow(),
    };
    // Sigue siendo la misma que se encontró al encender
    if (prev?.resumed && prev.side === view.side && prev.entryPrice === view.entryPrice) view.resumed = true;
    return view;
  }

  /** Si a la posición le falta el TP o el SL, se los pone; devuelve lo que hizo o null. */
  async function healProtection(account) {
    const hasTp = account.algo.some((o) => o.type === 'TAKE_PROFIT_MARKET' || o.type === 'TAKE_PROFIT');
    const hasSl = account.algo.some((o) => o.type === 'STOP_MARKET' || o.type === 'STOP');
    if (hasTp && hasSl) return null;
    const r = await withTradingLock('bot', () => protectPosition(client, { tpPct: strategy.tpPct, slPct: strategy.slPct }));
    if (r.busy) return { busy: r.busy };
    const { tp, sl } = r.value.protection;
    if (s.position) {
      // protectPosition cancela los TP/SL que hubiera y pone los dos: quedan solo los que salieron bien
      s.position.tp = tp?.ok ? tp.price : null;
      s.position.sl = sl?.ok ? sl.price : null;
    }
    return r.value.protection;
  }

  async function cycle(target) {
    const rec = { candleTime: target.candleTime, closesAt: target.closesAt, startedAt: client.serverNow() };
    try {
      if (client.serverNow() > target.closesAt - LATE_MS) {
        rec.decision = 'tarde';
        rec.note = 'la evaluación llegó tarde (¿el equipo estuvo suspendido?)';
        return finish(rec);
      }
      const [data, account] = await Promise.all([candlesFor(target), tradingState(client)]);
      if (data.error) {
        rec.decision = 'omitida';
        rec.note = data.error;
        return finish(rec);
      }
      const sig = evaluateSignal(data.candles, strategy);
      rec.signal = compactSignal(sig);
      confirmPrevious(data.candles.slice(0, -1));

      // Una operación abierta a la vez (positionMode 'total' del backtest), la haya abierto el bot
      // antes de apagarse y encenderse, o tú a mano
      s.position = positionView(account);
      if (s.position) {
        rec.position = { side: s.position.side, size: s.position.size, entryPrice: s.position.entryPrice };
        const healed = await healProtection(account);
        if (healed) rec.healed = healed;
        rec.decision = sig.side ? 'señal, pero ya hay una posición abierta' : 'posición abierta';
        return finish(rec);
      }
      if (!sig.side) {
        rec.decision = 'sin señal';
        return finish(rec);
      }
      if (todayTrades() >= cfg.maxTradesPerDay) {
        rec.decision = 'señal, pero se llegó al tope de operaciones del día';
        return finish(rec);
      }
      const m = liveMargin({ balanceUsd: account.wallet, marginPct: strategy.marginPct, marginUsd: strategy.marginUsd, maxMarginUsd: cfg.maxMarginUsd });
      const plan = planOrder({
        side: sig.side,
        marginUsd: m.margin,
        leverage: strategy.leverage,
        slPct: strategy.slPct,
        price: sig.price,
        filters: account.filters,
        availableUsd: account.available,
        maxMarginUsd: cfg.maxMarginUsd,
      });
      rec.margin = { ...m, wallet: account.wallet, qty: plan.qty };
      if (plan.errors.length) {
        rec.decision = 'señal, pero no se pudo armar la orden';
        rec.note = plan.errors.join(' ');
        return finish(rec);
      }
      if (!s.running) {
        rec.decision = 'señal, pero el bot se apagó antes de enviar';
        return finish(rec);
      }
      const r = await withTradingLock('bot', async () => {
        // TP/SL sueltos de una posición que ya se cerró: sin posición no protegen nada
        if (account.orders.length || account.algo.length) rec.cancelledOrphans = await cancelOrders(client);
        return openPosition(client, cfg, { side: sig.side, qty: plan.qty, leverage: strategy.leverage, tpPct: strategy.tpPct, slPct: strategy.slPct });
      });
      if (r.busy) {
        rec.decision = 'señal, pero había otra orden en curso';
        return finish(rec);
      }
      rec.decision = 'abierta';
      rec.order = r.value;
      rec.sentBeforeClose = client.serverNow() < target.closesAt;
      const { tp, sl } = r.value.protection ?? {};
      s.position = {
        side: r.value.side,
        size: Number(r.value.qty),
        entryPrice: r.value.entryPrice,
        count: 1,
        tp: tp?.ok ? tp.price : null,
        sl: sl?.ok ? sl.price : null,
        checkedAt: client.serverNow(),
      };
      s.trades.unshift({ openedAt: now(), env: cfg.env, candleTime: target.candleTime, ...r.value });
      if (s.trades.length > 100) s.trades.length = 100;
      return finish(rec);
    } catch (e) {
      rec.decision = 'error';
      rec.note = describeError(e);
      return finish(rec);
    }
  }

  function schedule() {
    if (!s.running) return;
    const target = nextEvaluation(client.serverNow(), barSec);
    s.next = target;
    timer = setTimer(async () => {
      if (!s.running) return;
      try {
        await cycle(target);
        if (now() - lastSync > RESYNC_MS) {
          await client.syncTime();
          lastSync = now();
        }
      } catch (e) {
        log({ type: 'error', note: describeError(e) });
      }
      schedule();
    }, Math.max(0, target.at - client.serverNow()));
  }

  /** `cfgNow`: la configuración actual del servidor, para mostrar sus topes con el bot apagado. */
  function status(cfgNow = null) {
    const shown = s.running ? cfg : (cfgNow ?? cfg);
    return {
      running: s.running,
      env: s.env,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      stopReason: s.stopReason,
      next: s.next,
      serverNow: client ? client.serverNow() : null,
      strategy: pick(strategy, STRATEGY_KEYS),
      maxTradesPerDay: shown?.maxTradesPerDay ?? null,
      maxMarginUsd: shown?.maxMarginUsd ?? null,
      tradesToday: todayTrades(),
      position: s.running ? s.position : null,
      trades: s.trades.slice(0, 20),
      evaluations: s.evaluations.slice(0, 30),
      logFile: logDir ? path.relative(path.dirname(logDir), logFile()) : null,
      logError: s.logError,
    };
  }

  return {
    status,
    async start(cfgNow) {
      if (s.running) throw new UserError('El bot ya está encendido', 409);
      if (!cfgNow.configured) throw new UserError(`Faltan ${cfgNow.missing.join(' y ')} en .env.local`);
      if (strategy.mainTf !== '5m') throw new UserError('El bot solo evalúa con velas principales de 5m');
      if (strategy.leverage > cfgNow.maxLeverage) throw new UserError(`La estrategia usa ${strategy.leverage}x y el tope es ${cfgNow.maxLeverage}x`);
      if ((strategy.positionMode ?? 'total') !== 'total') {
        throw new UserError('El bot abre una operación a la vez: la estrategia debe usar "una en total" en Posiciones abiertas');
      }
      const c = makeClient(cfgNow);
      await c.syncTime();
      const account = await tradingState(c); // también comprueba que las keys sirvan
      if (!account.canTrade) throw new UserError('La cuenta o la key no tiene permiso para operar futuros', 403);
      if (account.multiAssets) throw new UserError('Desactiva el modo multi-activos en Binance para usar margen aislado', 409);
      cfg = cfgNow;
      client = c;
      lastSync = now();
      await loadHistory();
      // Operaciones de este entorno: las del registro más las de memoria que aún no se escribieron
      const logged = await tradesFromLog(cfg.env);
      const seen = new Set(logged.map((t) => t.candleTime));
      s.trades = [...s.trades.filter((t) => t.env === cfg.env && !seen.has(t.candleTime)), ...logged]
        .sort((a, b) => b.openedAt - a.openedAt)
        .slice(0, 100);
      // Si quedó una posición abierta (de antes de apagarlo, o a mano), la retoma: no abrirá otra
      // hasta que se cierre, y si le falta el TP o el SL se los pone ya, sin esperar a la próxima vela
      s.position = positionView(account, null);
      let healed = null;
      if (s.position) {
        s.position.resumed = true;
        try {
          healed = await healProtection(account);
        } catch (e) {
          healed = { error: describeError(e) };
        }
        if (healed) s.position.healed = healed;
      }
      Object.assign(s, { running: true, env: cfg.env, startedAt: now(), stoppedAt: null, stopReason: null });
      log({
        type: 'start',
        strategy: pick(strategy, STRATEGY_KEYS),
        wallet: account.wallet,
        maxMarginUsd: cfg.maxMarginUsd,
        maxTradesPerDay: cfg.maxTradesPerDay,
        position: s.position,
      });
      schedule();
      return status();
    },
    stop(reason = 'apagado desde el panel') {
      if (timer) clearTimer(timer);
      timer = null;
      if (!s.running) return status();
      // La posición no se guarda: al volver a encender se lee otra vez de Binance
      Object.assign(s, { running: false, stoppedAt: now(), stopReason: reason, next: null, position: null });
      log({ type: 'stop', reason });
      return status();
    },
    /** Lo que vería el bot si la vela de 5m en formación cerrara ahora (no opera). */
    async preview(cfgNow) {
      const key = cfgNow.baseUrl;
      if (preview?.key !== key) {
        preview = { key, client: makeClient({ ...cfgNow, apiKey: '', apiSecret: '' }) };
        await preview.client.syncTime();
      }
      const candles = await preview.client.klines(SYMBOL, interval, HISTORY_BARS);
      const sig = evaluateSignal(candles, strategy);
      return {
        env: cfgNow.env,
        candleTime: sig.candleTime,
        next: nextEvaluation(preview.client.serverNow(), barSec),
        serverNow: preview.client.serverNow(),
        signal: compactSignal(sig),
      };
    },
    /** Solo para pruebas: corre una evaluación ya. */
    _cycle: (target) => cycle(target),
  };
}

/**
 * Un solo bot por proceso. Vite se reinicia solo (al cambiar .env.local o la configuración) y
 * vuelve a cargar este módulo: si el bot está encendido se conserva el mismo, para que nunca haya
 * dos operando; si está apagado se crea uno nuevo con el código actual.
 */
export function getLiveBot(options) {
  const KEY = Symbol.for('btc-sma-chart.liveBot');
  if (!globalThis[KEY]?.status().running) globalThis[KEY] = createLiveBot(options);
  return globalThis[KEY];
}
