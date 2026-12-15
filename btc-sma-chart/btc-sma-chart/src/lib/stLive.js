import { supertrend, usesFilter } from './supertrend.js';
import { TF_SECONDS } from './timeframes.js';

/**
 * Bot en vivo de SuperTrend: qué decide al cierre de cada vela de `stTf`, con las mismas reglas que
 * el backtest (runSuperTrend) con salida "al darse vuelta":
 * - entra al cierre de la vela en que el SuperTrend se da vuelta, si el filtro (su última vela ya
 *   cerrada a esa hora) apunta al mismo lado;
 * - sale al cierre de la vela en que se da vuelta al otro lado, y ahí mismo puede abrir el contrario.
 * El bot agrega un stop de seguridad a `stopPct` % en contra (el backtest solo tiene la liquidación).
 */
export const SUPERTREND_BOT = {
  sides: 'both',
  stTf: '4h',
  stPeriod: 20,
  stMult: 3,
  filterTf: '1d',
  filterPeriod: 10,
  filterMult: 3,
  exitMode: 'flip',
  tpPct: 0,
  stopPct: 9, // stop de seguridad de cierre total, antes de la liquidación (~9.6% con 10x)
  marginPct: 10, // % del saldo al empezar cada mes
  marginUsd: 20, // mínimo por operación
  resizeEvery: 'month',
  leverage: 10,
};

export const ST_HISTORY_BARS = 1_500; // velas de 4h por evaluación (máximo de Binance): ~250 días
export const ST_FILTER_BARS = 500; // velas diarias para el filtro
export const ST_EVAL_DELAY_MS = 3_000; // se evalúa 3 s después del cierre, con la vela ya cerrada
export const ST_LATE_MS = 15 * 60_000; // pasados 15 min del cierre ya no abre (cerrar, siempre)

/** Próxima evaluación: `delayMs` después del próximo cierre de una vela de `barSec` segundos. */
export function nextStEvaluation(nowMs, barSec, delayMs = ST_EVAL_DELAY_MS) {
  const barMs = barSec * 1000;
  let closesAt = Math.floor(nowMs / barMs) * barMs;
  if (closesAt + delayMs <= nowMs + 250) closesAt += barMs; // ya pasó (o casi) la de esta vela
  return { at: closesAt + delayMs, closesAt, candleTime: (closesAt - barMs) / 1000 };
}

const trendOf = (dir) => (dir === 1 ? 'long' : dir === -1 ? 'short' : null);

/**
 * Estado al cierre de la última vela de `bars` (velas cerradas de `stTf`, en orden): dirección del
 * SuperTrend, si se dio vuelta en esa vela, el filtro y la entrada que tocaría (`entry`).
 * `filterBars`: velas de `filterTf`; solo cuentan las que cerraron a más tardar junto con esa vela
 * (la diaria que cierra a las 00:00 UTC cuenta para la vela de 4h que cierra a la misma hora).
 */
export function superTrendState(bars, filterBars, p) {
  const i = bars.length - 1;
  if (i < 1) return null;
  const barSec = TF_SECONDS[p.stTf];
  const st = supertrend(bars, p.stPeriod, p.stMult);
  const last = bars[i];
  const closeTime = (last.time + barSec) * 1000;
  const dir = st.dir[i];
  let filter = null;
  if (usesFilter(p)) {
    const fSec = TF_SECONDS[p.filterTf];
    let n = filterBars.length;
    while (n > 0 && (filterBars[n - 1].time + fSec) * 1000 > closeTime) n--;
    const f = n ? supertrend(filterBars.slice(0, n), p.filterPeriod, p.filterMult) : null;
    filter = f ? { candleTime: filterBars[n - 1].time, dir: f.dir[n - 1], line: f.line[n - 1] } : { candleTime: null, dir: 0, line: null };
  }
  const flipped = st.dir[i - 1] !== dir;
  const allowed = p.sides === 'both' || p.sides === trendOf(dir);
  const filterOk = !filter || filter.dir === dir;
  return {
    candleTime: last.time,
    closeTime,
    price: last.close,
    dir,
    trend: trendOf(dir),
    line: st.line[i],
    flipped,
    allowed,
    filter,
    filterOk,
    entry: flipped && allowed && filterOk ? trendOf(dir) : null,
  };
}

/** Versión corta para el registro y el panel. */
export function compactState(st) {
  if (!st) return null;
  const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
  return {
    candleTime: st.candleTime,
    price: st.price,
    trend: st.trend,
    line: r1(st.line),
    flipped: st.flipped,
    filter: st.filter && { candleTime: st.filter.candleTime, trend: trendOf(st.filter.dir), line: r1(st.filter.line) },
    filterOk: st.filterOk,
    entry: st.entry,
  };
}
