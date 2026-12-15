import { runStrategy, activeFilters, entryMasks } from './strategy.js';
import { TF_SECONDS } from './timeframes.js';

/**
 * Evaluación en vivo de la estrategia: la vela en formación se trata como si cerrara en ese
 * instante (su precio actual es el cierre). La decisión la toma el mismo motor del backtest
 * (runStrategy con tradeFrom = esa vela), así que en vivo se aplican exactamente las mismas reglas;
 * `touchState` solo explica el porqué (toque, velas sin tocar, recorrido, filtro).
 */
export const EVAL_LEAD_MS = 5_000; // se evalúa 5 s antes del cierre de la vela principal
export const HISTORY_BARS = 1_500; // velas de historial que usa cada evaluación (máximo de Binance)

/** Próxima evaluación: `leadMs` antes del cierre de la siguiente vela de `barSec` segundos. */
export function nextEvaluation(nowMs, barSec, leadMs = EVAL_LEAD_MS) {
  const barMs = barSec * 1000;
  let closesAt = Math.floor(nowMs / barMs) * barMs + barMs;
  if (closesAt - leadMs <= nowMs + 250) closesAt += barMs; // ya pasó (o casi) el momento de esta vela
  return { at: closesAt - leadMs, closesAt, candleTime: (closesAt - barMs) / 1000 };
}

/**
 * Estado de la última vela frente a la SMA `P`, con las mismas cuentas que el motor: SMA con el
 * cierre de la vela, si el máximo (short) o el mínimo (long) la toca, cuántas velas seguidas
 * pasaron antes sin tocarla y cuánto se alejó el precio en ese tramo (fracción).
 */
export function touchState(candles, P) {
  const n = candles.length;
  if (n < P) return null;
  let prevSum = 0;
  for (let k = 0; k < P - 1; k++) prevSum += candles[k].close;
  let sAway = 0;
  let sRun = 0;
  let lAway = 0;
  let lRun = 0;
  for (let i = P - 1; i < n; i++) {
    const c = candles[i];
    const sma = (prevSum + c.close) / P;
    if (i === n - 1) {
      return {
        sma,
        short: { touch: c.high >= sma, away: sAway, run: sRun },
        long: { touch: c.low <= sma, away: lAway, run: lRun },
      };
    }
    if (c.high >= sma) {
      sAway = 0;
      sRun = 0;
    } else {
      sAway++;
      const d = 1 - c.low / sma;
      if (d > sRun) sRun = d;
    }
    if (c.low <= sma) {
      lAway = 0;
      lRun = 0;
    } else {
      lAway++;
      const d = c.high / sma - 1;
      if (d > lRun) lRun = d;
    }
    prevSum += c.close - candles[i - P + 1].close;
  }
  return null;
}

/**
 * ¿Hay señal en la última vela de `candles` (velas de la temporalidad base, 5m)? Devuelve el lado
 * que abriría el motor y, por lado, cada condición. `agrees` es false si la explicación no coincide
 * con el motor (no debería pasar; manda el motor).
 */
export function evaluateSignal(candles, params) {
  const last = candles.at(-1);
  const { trades } = runStrategy(candles, params, { tradeFrom: last.time });
  const opened = trades.find((t) => t.entryTime === last.time);
  const side = opened ? opened.side : null;

  const st = touchState(candles, params.smaPeriod);
  const masks = entryMasks(candles, params);
  const i = candles.length - 1;
  const filters = activeFilters(params).map((f) => f.tf);
  const wanted = params.sides === 'both' ? ['short', 'long'] : [params.sides];
  const sideInfo = (s) => {
    if (!st) return null;
    const x = st[s];
    const filter = masks ? masks[s][i] === 1 : null;
    return {
      enabled: wanted.includes(s),
      touch: x.touch,
      away: x.away,
      runPct: x.run * 100,
      filter,
      ok: wanted.includes(s) && x.touch && x.away >= params.noTouchBars && x.run * 100 >= params.minDepthPct && filter !== false,
    };
  };
  const short = sideInfo('short');
  const long = sideInfo('long');
  const explained = short?.ok ? 'short' : long?.ok ? 'long' : null;
  return {
    candleTime: last.time,
    price: last.close,
    high: last.high,
    low: last.low,
    sma: st?.sma ?? null,
    filters,
    short,
    long,
    side,
    agrees: explained === side,
  };
}

/**
 * Margen de una operación en vivo: `marginPct` % del saldo de la cuenta, nunca menos de
 * `marginUsd` (el mínimo de la estrategia) y nunca más que el tope del servidor.
 */
export function liveMargin({ balanceUsd, marginPct, marginUsd, maxMarginUsd }) {
  const wanted = Math.max(marginUsd, ((marginPct || 0) / 100) * balanceUsd);
  return { wanted, margin: Math.min(wanted, maxMarginUsd), capped: wanted > maxMarginUsd };
}

/** Segundos de la vela principal de la estrategia. */
export const mainBarSeconds = (params) => TF_SECONDS[params.mainTf ?? '5m'];
