import { liquidationPct, marginGrows, marginPlan, monthIndex, periodStart } from './backtest.js';
import { TF_SECONDS } from './timeframes.js';

/**
 * Backtest de SuperTrend con filtro de tendencia de una temporalidad mayor.
 *
 * Reglas (todas configurables):
 * - SuperTrend como el de TradingView: línea a `stMult` × ATR(`stPeriod`, RMA) del precio medio
 *   (máximo + mínimo) / 2 de cada vela de `stTf`. Mientras la tendencia sigue, la línea solo se
 *   acerca al precio; cuando una vela cierra al otro lado de la línea anterior, la tendencia se da
 *   vuelta.
 * - Entrada al cierre de la vela de `stTf` en que el SuperTrend se da vuelta: long si pasa a
 *   alcista, short si pasa a bajista (`sides` limita a un lado).
 * - Filtro (`filterTf`, opcional): solo si el SuperTrend(`filterPeriod`, `filterMult`) de esa
 *   temporalidad mayor, en su última vela ya cerrada, apunta al mismo lado. No mira al futuro.
 * - Salida (`exitMode`):
 *   - 'line': stop en la línea del SuperTrend. Se mueve a favor al cierre de cada vela de `stTf` y
 *     se ejecuta dentro de la vela en cuanto el precio la toca;
 *   - 'flip': al cierre de la vela en que el SuperTrend se da vuelta (sin stop en el medio, solo la
 *     liquidación).
 *   En los dos casos, si la tendencia se da vuelta al cierre de una vela, se cierra ahí.
 * - TP opcional a `tpPct` % del precio (0 = sin TP: la ganancia corre).
 * - Una operación a la vez. Si una cierra durante una vela, al cierre de esa vela ya puede abrir
 *   otra (p. ej. la del lado contrario).
 * - Margen, apalancamiento, comisión, liquidación y cuenta: igual que el backtest de la SMA
 *   (ver backtest.js): margen aislado, se pierde como mucho el margen más la comisión de entrada.
 *
 * Supuestos (los mismos que el otro backtest):
 * - Las salidas se revisan en las velas de 5m, desde la siguiente a la entrada. Si una vela abre
 *   más allá del stop o del TP (hueco), la salida es en la apertura.
 * - Si una vela de 5m toca el TP y el stop, se cuenta el stop.
 * - Si el stop está más lejos que la liquidación, manda la liquidación.
 * - No incluye el funding (ver fundingEstimate).
 *
 * `base`: velas de 5m cerradas y ordenadas [{ time (s), open, high, low, close }].
 */
export const ST_TFS = ['1h', '4h', '1d'];
export const FILTER_OPTIONS = [
  { value: 'none', label: 'Sin filtro' },
  { value: '4h', label: 'SuperTrend de 4h' },
  { value: '1d', label: 'SuperTrend diario' },
];
export const EXIT_MODES = [
  { value: 'line', label: 'Stop en la línea' },
  { value: 'flip', label: 'Al darse vuelta' },
];
export const EXIT_LABEL = { SL: 'Stop', FLIP: 'Giro', TP: 'TP', LIQ: 'LIQ', open: 'abierta' };

// La configuración que se estudió: SuperTrend(20, 3) de 4h con filtro SuperTrend(10, 3) diario,
// stop en la línea, sin TP, $20 fijos a 10x
export const SUPERTREND_DEFAULTS = {
  sides: 'both',
  stTf: '4h',
  stPeriod: 20,
  stMult: 3,
  filterTf: '1d',
  filterPeriod: 10,
  filterMult: 3,
  exitMode: 'line',
  tpPct: 0,
  capitalUsd: 200,
  depositUsd: 0,
  marginPct: 0,
  resizeEvery: 'trade',
  marginUsd: 20,
  leverage: 10,
  feePct: 0.05,
};

const BASE_SEC = TF_SECONDS['5m'];

/** ¿El filtro aplica? Solo con una temporalidad mayor que la del SuperTrend. */
export const usesFilter = (p) => p.filterTf !== 'none' && TF_SECONDS[p.filterTf] > TF_SECONDS[p.stTf];

/** Historial previo para que el ATR arranque asentado (4 periodos de cada SuperTrend) y un día más. */
export function superTrendWarmup(p) {
  let sec = 4 * p.stPeriod * TF_SECONDS[p.stTf];
  if (usesFilter(p)) sec = Math.max(sec, 4 * p.filterPeriod * TF_SECONDS[p.filterTf]);
  return sec + 86_400;
}

/**
 * Velas de `sec` segundos a partir de las de 5m, con el índice de su última vela de 5m (`endIdx`).
 * Sin la primera ni la última si están incompletas.
 */
export function aggregateWithIndex(base, sec) {
  const out = [];
  let cur = null;
  for (let i = 0; i < base.length; i++) {
    const c = base[i];
    const t = Math.floor(c.time / sec) * sec;
    if (cur && cur.time === t) {
      if (c.high > cur.high) cur.high = c.high;
      if (c.low < cur.low) cur.low = c.low;
      cur.close = c.close;
      cur.endIdx = i;
    } else {
      cur = { time: t, open: c.open, high: c.high, low: c.low, close: c.close, endIdx: i };
      out.push(cur);
    }
  }
  if (out.length && base[0].time !== out[0].time) out.shift();
  const last = out.at(-1);
  if (last && base[last.endIdx].time + BASE_SEC < last.time + sec) out.pop();
  return out;
}

/** SuperTrend como el de TradingView: { dir (1 alcista, −1 bajista), line } por vela. */
export function supertrend(bars, period, mult) {
  const n = bars.length;
  const dir = new Int8Array(n);
  const line = new Float64Array(n);
  let atr = 0;
  let up = 0;
  let dn = 0;
  let trend = 1;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const pc = i ? bars[i - 1].close : b.close;
    const tr = i ? Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc)) : b.high - b.low;
    // RMA (Wilder); las primeras `period` velas, promedio simple de lo que hay
    atr = i < period ? (atr * i + tr) / (i + 1) : (atr * (period - 1) + tr) / period;
    const mid = (b.high + b.low) / 2;
    let u = mid - mult * atr;
    let d = mid + mult * atr;
    if (i) {
      if (pc > up) u = Math.max(u, up);
      if (pc < dn) d = Math.min(d, dn);
      if (trend === -1 && b.close > dn) trend = 1;
      else if (trend === 1 && b.close < up) trend = -1;
    }
    up = u;
    dn = d;
    dir[i] = trend;
    line[i] = trend === 1 ? up : dn;
  }
  return { dir, line };
}

// Velas agrupadas y SuperTrends por arreglo de velas de 5m: no cambian entre corridas
const caches = new WeakMap();
function cached(base, key, make) {
  let c = caches.get(base);
  if (!c) caches.set(base, (c = new Map()));
  if (!c.has(key)) c.set(key, make());
  return c.get(key);
}
const barsOf = (base, tf) => cached(base, `bars|${tf}`, () => aggregateWithIndex(base, TF_SECONDS[tf]));
const trendOf = (base, tf, period, mult) =>
  cached(base, `st|${tf}|${period}|${mult}`, () => supertrend(barsOf(base, tf), period, mult));

export function runSuperTrend(base, params, { tradeFrom = -Infinity } = {}) {
  const p = { ...SUPERTREND_DEFAULTS, ...params };
  const { leverage, feePct, marginUsd, sides, exitMode, tpPct } = p;
  const bars = barsOf(base, p.stTf);
  const st = trendOf(base, p.stTf, p.stPeriod, p.stMult);
  const filter = usesFilter(p)
    ? { tf: p.filterTf, bars: barsOf(base, p.filterTf), st: trendOf(base, p.filterTf, p.filterPeriod, p.filterMult) }
    : null;
  const barSec = TF_SECONDS[p.stTf];
  const trades = [];
  const n = base.length;
  if (bars.length < 2) return { trades, bars, st, filter, barSec, params: p };

  const plan = marginGrows(p) ? marginPlan(p, monthIndex(periodStart(base, tradeFrom))) : null;
  const liq = { 1: liquidationPct(leverage, 'long') / 100, [-1]: liquidationPct(leverage, 'short') / 100 };
  const allowed = { 1: sides !== 'short', [-1]: sides !== 'long' };
  const useLine = exitMode === 'line';
  let pos = null;

  const close = (k, price, result, ambiguous = false) => {
    const { dir, entryPrice, margin, notional, stopPct } = pos;
    const grossPct = ((dir * (price - entryPrice)) / entryPrice) * 100;
    const netPct = grossPct - feePct * (1 + price / entryPrice);
    const liquidated = result === 'LIQ' || (result !== 'open' && (notional * grossPct) / 100 <= -margin);
    const pnlUsd = liquidated ? -margin - (notional * feePct) / 100 : (notional * netPct) / 100;
    const worst = dir === 1 ? (entryPrice - pos.worst) / entryPrice : (pos.worst - entryPrice) / entryPrice;
    const t = {
      side: dir === 1 ? 'long' : 'short',
      entryTime: pos.entryTime,
      entryPrice,
      exitTime: result === 'open' ? null : base[k].time,
      exitPrice: price,
      result: liquidated ? 'LIQ' : result,
      exitLabel: EXIT_LABEL[liquidated ? 'LIQ' : result],
      grossPct,
      netPct,
      pnlUsd,
      marginUsd: margin,
      roiPct: (pnlUsd / margin) * 100,
      bars: k - pos.entryIdx, // velas de 5m
      days: ((k - pos.entryIdx) * BASE_SEC) / 86_400,
      maePct: Math.max(0, worst) * 100,
      stopPct, // distancia del stop inicial (% del precio); null si sale solo al darse vuelta
      ambiguous,
    };
    trades.push(t);
    if (plan && result !== 'open') plan.add(monthIndex(t.exitTime), pnlUsd);
    pos = null;
  };

  let bi = 0; // próxima vela del SuperTrend por cerrar
  let fj = -1; // última vela cerrada del filtro
  for (let k = bars[0].endIdx; k < n; k++) {
    const c = base[k];
    // 1) Salidas dentro de la vela de 5m (desde la siguiente a la entrada)
    if (pos && k > pos.entryIdx) {
      const L = pos.dir === 1;
      if (L ? c.low < pos.worst : c.high > pos.worst) pos.worst = L ? c.low : c.high;
      let stop = pos.stop;
      let isLiq = false;
      if (stop == null || (L ? pos.liqPrice > stop : pos.liqPrice < stop)) {
        stop = pos.liqPrice;
        isLiq = true;
      }
      const hitTp = pos.tp != null && (L ? c.high >= pos.tp : c.low <= pos.tp);
      if (L ? c.open <= stop : c.open >= stop) close(k, isLiq ? stop : c.open, isLiq ? 'LIQ' : 'SL');
      else if (pos.tp != null && (L ? c.open >= pos.tp : c.open <= pos.tp)) close(k, c.open, 'TP');
      else if (L ? c.low <= stop : c.high >= stop) close(k, stop, isLiq ? 'LIQ' : 'SL', hitTp);
      else if (hitTp) close(k, pos.tp, 'TP');
    }
    // 2) Cierre de una vela del SuperTrend
    if (bi < bars.length && bars[bi].endIdx === k) {
      const d = st.dir[bi];
      if (pos && d !== pos.dir) close(k, c.close, 'FLIP');
      else if (pos && useLine) pos.stop = pos.dir === 1 ? Math.max(pos.stop, st.line[bi]) : Math.min(pos.stop, st.line[bi]);
      if (filter) while (fj + 1 < filter.bars.length && filter.bars[fj + 1].endIdx <= k) fj++;
      const flipped = bi > 0 && st.dir[bi - 1] !== d;
      const filterOk = !filter || (fj >= 0 && filter.st.dir[fj] === d);
      if (!pos && flipped && allowed[d] && filterOk && bars[bi].time >= tradeFrom) {
        const margin = plan ? plan.at(monthIndex(c.time)) : marginUsd;
        const notional = margin * leverage;
        const stop = useLine ? st.line[bi] : null;
        pos = {
          dir: d,
          entryTime: bars[bi].time, // la vela del SuperTrend; la entrada es a su cierre
          entryIdx: k,
          entryPrice: c.close,
          margin,
          notional,
          liqPrice: c.close * (1 - d * liq[d]),
          stop,
          stopPct: stop == null ? null : (Math.abs(c.close - stop) / c.close) * 100,
          tp: tpPct > 0 ? c.close * (1 + (d * tpPct) / 100) : null,
          worst: c.close,
        };
      }
      bi++;
    }
  }
  if (pos) close(n - 1, base[n - 1].close, 'open');
  return { trades, bars, st, filter, barSec, params: p };
}

/**
 * Funding que no está en el backtest, estimado con la tasa habitual de 0.01% cada 8 h sobre el valor
 * de la posición: normalmente lo pagan los longs y lo cobran los shorts (puede cambiar de signo).
 */
export function fundingEstimate(trades, leverage, ratePer8h = 0.0001) {
  let longPays = 0;
  let shortGets = 0;
  for (const t of trades) {
    if (t.result === 'open') continue;
    const usd = t.marginUsd * leverage * ratePer8h * 3 * t.days;
    if (t.side === 'long') longPays += usd;
    else shortGets += usd;
  }
  return { longPays, shortGets };
}

/** Métricas de las operaciones cerradas. Ganadora = neto positivo (con stop móvil no hay "TP"). */
export function summarizeSuperTrend(trades, params) {
  const closed = trades.filter((t) => t.result !== 'open');
  const openPositions = trades.filter((t) => t.result === 'open');
  const { leverage = 1 } = params;
  let net = 0;
  let gross = 0;
  let peak = 0;
  let maxDrawdownUsd = 0;
  let winsUsd = 0;
  let lossesUsd = 0;
  let wins = 0;
  let streak = 0;
  let maxLossStreak = 0;
  let bars = 0;
  let maxBars = 0;
  let ambiguous = 0;
  let maxMargin = 0;
  const stops = { n: 0, sum: 0, max: 0, beyondLiq: 0 };
  const byExit = {};
  const bySide = { long: { trades: 0, wins: 0, netUsd: 0 }, short: { trades: 0, wins: 0, netUsd: 0 } };
  for (const t of closed) {
    net += t.pnlUsd;
    gross += t.result === 'LIQ' ? -t.marginUsd : (t.marginUsd * leverage * t.grossPct) / 100;
    peak = Math.max(peak, net);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - net);
    const win = t.pnlUsd > 0;
    if (win) {
      wins++;
      winsUsd += t.pnlUsd;
      streak = 0;
    } else {
      lossesUsd -= t.pnlUsd;
      maxLossStreak = Math.max(maxLossStreak, ++streak);
    }
    const e = (byExit[t.result] ??= { trades: 0, netUsd: 0 });
    e.trades++;
    e.netUsd += t.pnlUsd;
    const s = bySide[t.side];
    s.trades++;
    s.netUsd += t.pnlUsd;
    if (win) s.wins++;
    bars += t.bars;
    maxBars = Math.max(maxBars, t.bars);
    if (t.ambiguous) ambiguous++;
    maxMargin = Math.max(maxMargin, t.marginUsd);
    if (t.stopPct != null) {
      stops.n++;
      stops.sum += t.stopPct;
      stops.max = Math.max(stops.max, t.stopPct);
      if (t.stopPct >= liquidationPct(leverage, t.side)) stops.beyondLiq++;
    }
  }
  const n = closed.length;
  const losses = n - wins;
  // Una operación a la vez: lo mínimo para aguantar es el mayor margen más la peor caída
  const capitalUsd = Math.max(maxMargin, params.marginUsd ?? 0) + maxDrawdownUsd;
  return {
    trades: n,
    wins,
    losses,
    winRate: n ? (wins / n) * 100 : null,
    avgWinUsd: wins ? winsUsd / wins : null,
    avgLossUsd: losses ? -lossesUsd / losses : null,
    netUsd: net,
    grossUsd: gross,
    feesUsd: gross - net,
    expectancyUsd: n ? net / n : null,
    profitFactor: lossesUsd > 0 ? winsUsd / lossesUsd : null,
    maxDrawdownUsd,
    maxLossStreak,
    avgBars: n ? bars / n : null,
    maxBars,
    ambiguous,
    // Distancia del stop inicial (% del precio) y cuántas veces quedó más lejos que la liquidación
    stop: stops.n ? { avgPct: stops.sum / stops.n, maxPct: stops.max, beyondLiq: stops.beyondLiq } : null,
    byExit,
    bySide,
    openPositions,
    capitalUsd,
    returnOnCapitalPct: capitalUsd > 0 ? (net / capitalUsd) * 100 : null,
    funding: fundingEstimate(closed, leverage),
  };
}

/**
 * Líneas para el gráfico: cada punto vale desde el cierre de su vela (`time`) hasta el cierre de la
 * siguiente, que es cuando ese stop está vigente.
 */
export function superTrendOverlay({ bars, st, filter, params }) {
  const layer = (bs, s, tf, label) => ({
    sec: TF_SECONDS[tf],
    label,
    points: bs.map((b, i) => ({ time: b.time + TF_SECONDS[tf], value: s.line[i], dir: s.dir[i] })),
  });
  return {
    main: layer(bars, st, params.stTf, `ST(${params.stPeriod}, ${params.stMult}) ${params.stTf}`),
    filter: filter ? layer(filter.bars, filter.st, filter.tf, `ST(${params.filterPeriod}, ${params.filterMult}) ${filter.tf}`) : null,
  };
}
