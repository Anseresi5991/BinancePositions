import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { liquidationPct } from '../../src/lib/backtest.js';
import { SYMBOL, planOrder } from '../../src/lib/futures.js';
import { liveMargin } from '../../src/lib/live.js';
import {
  ST_FILTER_BARS,
  ST_HISTORY_BARS,
  ST_LATE_MS,
  SUPERTREND_BOT,
  compactState,
  nextStEvaluation,
  superTrendState,
} from '../../src/lib/stLive.js';
import { usesFilter } from '../../src/lib/supertrend.js';
import { TF_SECONDS } from '../../src/lib/timeframes.js';
import { createFuturesClient } from './client.js';
import { withTradingLock } from './lock.js';
import { UserError, cancelOrders, closePosition, describeError, openPosition, protectPosition, tradingState } from './service.js';

/**
 * Bot en vivo de SuperTrend sobre BTCUSDC en futuros (reglas en src/lib/stLive.js):
 * - 3 s después del cierre de cada vela de 4h (hora de Binance) toma las velas cerradas de 4h y
 *   diarias de futuros y calcula el SuperTrend y el filtro;
 * - si hay una posición y el SuperTrend apunta al otro lado, la cierra a mercado; si además se dio
 *   vuelta en esa vela y el filtro acompaña, abre la contraria (como el backtest);
 * - entradas solo en giros que ocurren con el bot encendido: al encenderlo a mitad de una tendencia
 *   espera el próximo giro;
 * - cada posición lleva un stop de seguridad de cierre total a `stopPct` % en contra (se repone si
 *   falta, también al encender); la salida normal es el giro;
 * - margen: `marginPct` % del saldo al empezar el mes (el primero que ve el bot en el mes, guardado
 *   en el registro), mínimo `marginUsd` y nunca más que BINANCE_MAX_MARGIN_USD;
 * - una operación abierta a la vez, tope de aperturas por día y registro en
 *   logs/supertrend-AAAA-MM.jsonl.
 * Si falla una evaluación (datos o red), la repite al minuto, hasta MAX_RETRIES veces.
 */
const KEEP_EVALUATIONS = 60;
const RETRY_MS = 60_000;
const MAX_RETRIES = 10;
const RESYNC_MS = 3_600_000;
const LOG_PREFIX = 'supertrend';

const monthKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export function createSuperTrendBot({
  logDir,
  params = SUPERTREND_BOT,
  fetchImpl = fetch,
  makeClient = (cfg) => createFuturesClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, apiSecret: cfg.apiSecret, fetchImpl }),
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const strategy = { ...params };
  const barSec = TF_SECONDS[strategy.stTf];
  let cfg = null;
  let client = null;
  let timer = null;
  let lastSync = 0;
  let preview = null; // { key, client }
  const s = {
    running: false,
    env: null,
    startedAt: null,
    startedAtServer: null,
    stoppedAt: null,
    stopReason: null,
    next: null,
    position: null,
    trend: null, // último estado visto del SuperTrend
    month: null, // { key, wallet, at }
    entryTried: null, // vela en la que ya se intentó abrir: nunca dos intentos por vela
    evaluations: [],
    trades: [],
    logError: null,
  };

  const logFile = () => path.join(logDir, `${LOG_PREFIX}-${monthKey(now())}.jsonl`);
  async function log(entry) {
    if (!logDir) return;
    try {
      await mkdir(logDir, { recursive: true });
      await appendFile(logFile(), `${JSON.stringify({ at: new Date(now()).toISOString(), env: cfg?.env, ...entry })}\n`);
    } catch (e) {
      s.logError = e.message;
    }
  }
  async function readLog() {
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
        out.push(JSON.parse(line));
      } catch {
        // línea vacía o a medio escribir
      }
    }
    return out;
  }

  const todayTrades = () => {
    const d = new Date(now());
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return s.trades.filter((t) => t.openedAt >= start).length;
  };

  /** Margen de las operaciones de este mes (con el tope actual del servidor). */
  const monthMargin = () =>
    s.month && cfg
      ? liveMargin({ balanceUsd: s.month.wallet, marginPct: strategy.marginPct, marginUsd: strategy.marginUsd, maxMarginUsd: cfg.maxMarginUsd })
      : null;

  /** Al empezar un mes (o la primera vez que lo ve el bot) fija el saldo base y lo registra. */
  function ensureMonth(wallet) {
    const key = monthKey(now());
    if (s.month?.key === key) return;
    s.month = { key, wallet, at: now() };
    log({ type: 'month', month: key, wallet });
  }

  async function loadBars() {
    const filtered = usesFilter(strategy);
    const [k, kf] = await Promise.all([
      client.klines(SYMBOL, strategy.stTf, ST_HISTORY_BARS),
      filtered ? client.klines(SYMBOL, strategy.filterTf, ST_FILTER_BARS) : [],
    ]);
    const t = client.serverNow();
    return { bars: k.filter((c) => c.closeTime < t), filterBars: kf.filter((c) => c.closeTime < t) };
  }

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
    if (prev?.resumed && prev.side === view.side && prev.entryPrice === view.entryPrice) view.resumed = true;
    return view;
  }

  /** Si a la posición le falta el stop de seguridad, lo pone; devuelve lo que hizo o null. */
  async function healStop(account) {
    if (account.algo.some((o) => o.type === 'STOP_MARKET' || o.type === 'STOP')) return null;
    const r = await withTradingLock('bot', () => protectPosition(client, { tpPct: 0, slPct: strategy.stopPct }));
    if (r.busy) return { busy: r.busy };
    const { sl } = r.value.protection;
    if (s.position) {
      s.position.sl = sl?.ok ? sl.price : null;
      s.position.tp = null; // protectPosition cancela las órdenes algo que hubiera
    }
    return r.value.protection;
  }

  function finish(rec) {
    rec.ms = Math.round(client.serverNow() - rec.startedAt);
    s.evaluations.unshift(rec);
    if (s.evaluations.length > KEEP_EVALUATIONS) s.evaluations.length = KEEP_EVALUATIONS;
    log({ type: 'evaluation', ...rec });
    return rec;
  }

  /** Por qué no se abre en esta vela (null: se puede abrir). */
  function entryBlock(st, account) {
    if (!st.flipped) return 'sin giro';
    if (!st.allowed) return 'giro, pero ese lado está desactivado';
    if (!st.filterOk) return 'giro, pero el filtro diario no acompaña';
    if (st.closeTime <= s.startedAtServer) return 'giro anterior al encendido: espera el próximo';
    if (client.serverNow() - st.closeTime > ST_LATE_MS) return 'giro, pero la evaluación llegó tarde';
    if (s.entryTried === st.candleTime) return 'giro, pero ya se intentó abrir en esta vela';
    if (account.positions.length) return 'giro, pero hay otra posición abierta';
    if (todayTrades() >= cfg.maxTradesPerDay) return 'giro, pero se llegó al tope de operaciones del día';
    return null;
  }

  async function cycle(target) {
    const rec = { candleTime: target.candleTime, startedAt: client.serverNow() };
    if (target.retry) rec.retry = target.retry;
    try {
      const [data, before] = await Promise.all([loadBars(), tradingState(client)]);
      let account = before;
      const st = superTrendState(data.bars, data.filterBars, strategy);
      if (!st || st.candleTime < target.candleTime) {
        rec.decision = 'omitida';
        rec.note = 'Binance todavía no tiene la vela de 4h cerrada';
        rec.again = true;
        return finish(rec);
      }
      rec.candleTime = st.candleTime;
      rec.signal = compactState(st);
      s.trend = rec.signal;
      ensureMonth(account.wallet);

      // 1) Salida: la posición va contra el SuperTrend → se cierra a mercado (aunque la evaluación llegue tarde)
      s.position = positionView(account);
      if (s.position && s.position.side !== st.trend) {
        if (!s.running) {
          rec.decision = 'había que cerrar, pero el bot se apagó antes';
          return finish(rec);
        }
        const r = await withTradingLock('bot', () => closePosition(client));
        if (r.busy) {
          rec.decision = 'había que cerrar, pero había otra orden en curso';
          rec.again = true;
          return finish(rec);
        }
        rec.closed = r.value;
        s.position = null;
        account = await tradingState(client); // saldo y órdenes después del cierre
      } else if (s.position) {
        rec.position = { side: s.position.side, size: s.position.size, entryPrice: s.position.entryPrice };
        const healed = await healStop(account);
        if (healed) {
          rec.healed = healed;
          if (!healed.sl?.ok) rec.again = true; // sigue sin stop: se reintenta al minuto, no en 4 h
        }
        rec.decision = 'posición abierta a favor';
        return finish(rec);
      }

      // 2) Entrada en el giro
      const why = entryBlock(st, account);
      if (why) {
        rec.decision = rec.closed ? 'cerrada' : why;
        if (rec.closed && why !== 'sin giro') rec.note = why;
        return finish(rec);
      }
      const m = monthMargin();
      // Precio de marca: el mismo con que openPosition revisa el tope de margen
      const price = Number((await client.premiumIndex(SYMBOL)).markPrice);
      const plan = planOrder({
        side: st.entry,
        marginUsd: m.margin,
        leverage: strategy.leverage,
        slPct: strategy.stopPct,
        price,
        filters: account.filters,
        availableUsd: account.available,
        maxMarginUsd: cfg.maxMarginUsd,
      });
      rec.margin = { ...m, wallet: s.month.wallet, month: s.month.key, qty: plan.qty };
      if (plan.errors.length) {
        rec.decision = rec.closed ? 'cerrada' : 'giro, pero no se pudo armar la orden';
        rec.note = plan.errors.join(' ');
        return finish(rec);
      }
      if (!s.running) {
        rec.decision = rec.closed ? 'cerrada' : 'giro, pero el bot se apagó antes de enviar';
        return finish(rec);
      }
      s.entryTried = st.candleTime;
      let r;
      try {
        r = await withTradingLock('bot', async () => {
          // Stop suelto de una posición que ya se cerró: sin posición no protege nada
          if (account.orders.length || account.algo.length) rec.cancelledOrphans = await cancelOrders(client);
          return openPosition(client, cfg, { side: st.entry, qty: plan.qty, leverage: strategy.leverage, tpPct: 0, slPct: strategy.stopPct });
        });
      } catch (e) {
        rec.decision = rec.closed ? 'cerrada' : 'error';
        rec.note = `no se pudo abrir: ${describeError(e)}`;
        return finish(rec);
      }
      if (r.busy) {
        rec.decision = rec.closed ? 'cerrada' : 'giro, pero había otra orden en curso';
        rec.note = 'había otra orden en curso';
        return finish(rec);
      }
      rec.decision = rec.closed ? 'cerrada y abierta' : 'abierta';
      rec.order = r.value;
      const { tp, sl } = r.value.protection ?? {};
      if (!sl?.ok) rec.again = true; // abierta sin stop: el reintento (al minuto) lo repone
      s.position = {
        side: r.value.side,
        size: Number(r.value.qty),
        entryPrice: r.value.entryPrice,
        count: 1,
        tp: tp?.ok ? tp.price : null,
        sl: sl?.ok ? sl.price : null,
        checkedAt: client.serverNow(),
      };
      s.trades.unshift({ openedAt: now(), env: cfg.env, candleTime: st.candleTime, ...r.value });
      if (s.trades.length > 100) s.trades.length = 100;
      return finish(rec);
    } catch (e) {
      rec.decision = 'error';
      rec.note = describeError(e);
      rec.again = true;
      return finish(rec);
    }
  }

  function schedule(retryOf = null) {
    if (!s.running) return;
    const target = retryOf
      ? { ...retryOf, at: client.serverNow() + RETRY_MS, retry: (retryOf.retry ?? 0) + 1 }
      : nextStEvaluation(client.serverNow(), barSec);
    s.next = target;
    timer = setTimer(async () => {
      if (!s.running) return;
      let rec = null;
      try {
        rec = await cycle(target);
        if (now() - lastSync > RESYNC_MS) {
          await client.syncTime();
          lastSync = now();
        }
      } catch (e) {
        log({ type: 'error', note: describeError(e) });
      }
      schedule(rec?.again && (target.retry ?? 0) < MAX_RETRIES ? target : null);
    }, Math.max(0, target.at - client.serverNow()));
  }

  function status(cfgNow = null) {
    const shown = s.running ? cfg : (cfgNow ?? cfg);
    const m = s.running ? monthMargin() : null;
    return {
      running: s.running,
      env: s.env,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      stopReason: s.stopReason,
      next: s.next,
      serverNow: client ? client.serverNow() : null,
      strategy: { ...strategy },
      liquidationPct: { long: liquidationPct(strategy.leverage, 'long'), short: liquidationPct(strategy.leverage, 'short') },
      maxTradesPerDay: shown?.maxTradesPerDay ?? null,
      maxMarginUsd: shown?.maxMarginUsd ?? null,
      tradesToday: todayTrades(),
      month: m && { key: s.month.key, wallet: s.month.wallet, ...m },
      trend: s.running ? s.trend : null,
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
      if (strategy.leverage > cfgNow.maxLeverage) throw new UserError(`La estrategia usa ${strategy.leverage}x y el tope es ${cfgNow.maxLeverage}x`);
      const liq = Math.min(liquidationPct(strategy.leverage, 'long'), liquidationPct(strategy.leverage, 'short'));
      if (!(strategy.stopPct > 0 && strategy.stopPct < liq)) {
        throw new UserError(`El stop de seguridad (${strategy.stopPct}%) tiene que quedar antes de la liquidación (~${liq.toFixed(2)}% con ${strategy.leverage}x)`);
      }
      const c = makeClient(cfgNow);
      await c.syncTime();
      const account = await tradingState(c); // también comprueba que las keys sirvan
      if (!account.canTrade) throw new UserError('La cuenta o la key no tiene permiso para operar futuros', 403);
      if (account.multiAssets) throw new UserError('Desactiva el modo multi-activos en Binance para usar margen aislado', 409);
      cfg = cfgNow;
      client = c;
      lastSync = now();
      const data = await loadBars();
      const st = superTrendState(data.bars, data.filterBars, strategy);
      if (!st) throw new UserError('Binance no devolvió velas de 4h suficientes');
      s.trend = compactState(st);

      // Del registro del mes: aperturas de este entorno (para el tope por día) y el saldo base del mes
      const logged = await readLog();
      const opened = logged
        .filter((e) => e.type === 'evaluation' && e.env === cfg.env && e.order)
        .map((e) => ({ openedAt: Date.parse(e.at), env: cfg.env, candleTime: e.candleTime, ...e.order }));
      const seen = new Set(opened.map((t) => t.candleTime));
      s.trades = [...s.trades.filter((t) => t.env === cfg.env && !seen.has(t.candleTime)), ...opened]
        .sort((a, b) => b.openedAt - a.openedAt)
        .slice(0, 100);
      const key = monthKey(now());
      const base = logged.find((e) => e.type === 'month' && e.env === cfg.env && e.month === key);
      s.month = base ? { key, wallet: base.wallet, at: Date.parse(base.at) } : null;

      // Si hay una posición abierta, la retoma: le pone el stop si le falta y la cierra cuando el
      // SuperTrend apunte al otro lado
      s.position = positionView(account, null);
      if (s.position) {
        s.position.resumed = true;
        s.position.againstTrend = s.position.side !== st.trend;
        let healed = null;
        try {
          healed = await healStop(account);
        } catch (e) {
          healed = { error: describeError(e) };
        }
        if (healed) s.position.healed = healed;
      }
      s.entryTried = null;
      Object.assign(s, { running: true, env: cfg.env, startedAt: now(), startedAtServer: c.serverNow(), stoppedAt: null, stopReason: null });
      if (!s.month) ensureMonth(account.wallet);
      log({
        type: 'start',
        strategy: { ...strategy },
        wallet: account.wallet,
        month: s.month,
        maxMarginUsd: cfg.maxMarginUsd,
        maxTradesPerDay: cfg.maxTradesPerDay,
        trend: s.trend,
        position: s.position,
      });
      schedule();
      return status();
    },
    stop(reason = 'apagado desde el panel') {
      if (timer) clearTimer(timer);
      timer = null;
      if (!s.running) return status();
      Object.assign(s, { running: false, stoppedAt: now(), stopReason: reason, next: null, position: null });
      log({ type: 'stop', reason });
      return status();
    },
    /** El SuperTrend con la última vela de 4h cerrada y si la que está en formación cerrara ahora (no opera). */
    async preview(cfgNow) {
      const key = cfgNow.baseUrl;
      if (preview?.key !== key) {
        preview = { key, client: makeClient({ ...cfgNow, apiKey: '', apiSecret: '' }) };
        await preview.client.syncTime();
      }
      const pc = preview.client;
      const [k, kf] = await Promise.all([
        pc.klines(SYMBOL, strategy.stTf, ST_HISTORY_BARS),
        usesFilter(strategy) ? pc.klines(SYMBOL, strategy.filterTf, ST_FILTER_BARS) : [],
      ]);
      const t = pc.serverNow();
      const closedBars = k.filter((c) => c.closeTime < t);
      return {
        env: cfgNow.env,
        serverNow: t,
        next: nextStEvaluation(t, barSec),
        closed: compactState(superTrendState(closedBars, kf.filter((c) => c.closeTime < t), strategy)),
        // La vela en formación como si cerrara ahora (y la diaria también, si cierra a la misma hora)
        forming: closedBars.length < k.length ? compactState(superTrendState(k, kf, strategy)) : null,
      };
    },
    /** Solo para pruebas: corre una evaluación ya. */
    _cycle: (target) => cycle(target),
  };
}

/** Un solo bot de SuperTrend por proceso (ver getLiveBot en bot.js). */
export function getSuperTrendBot(options) {
  const KEY = Symbol.for('btc-sma-chart.superTrendBot');
  if (!globalThis[KEY]?.status().running) globalThis[KEY] = createSuperTrendBot(options);
  return globalThis[KEY];
}
