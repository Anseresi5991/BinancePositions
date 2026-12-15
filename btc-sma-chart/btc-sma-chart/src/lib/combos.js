import { liquidationPct, marginGrows, marginPlan, monthIndex, periodStart } from './backtest.js';
import { parseFields } from './form.js';
import { aggregateWithIndex, summarizeSuperTrend } from './supertrend.js';
import { TF_SECONDS } from './timeframes.js';

/**
 * Backtest del indicador de TradingView "15 Combos Supertrend Multi-Estrategia" (Pine v5, 15m).
 *
 * Reglas, como en el script:
 * - Cada combo es un SuperTrend(`period`, `mult`) de las velas de `tf`, calculado como ta.supertrend
 *   de Pine, con tres filtros opcionales (0 = sin filtro) en la vela en que se da vuelta:
 *   - volatilidad (`vol`): ATR(`period`) ≤ `vol` × su promedio simple de `atrSmaPeriod` velas;
 *   - RSI (`rsi`): long solo con RSI(`rsiPeriod`) ≤ `rsi`; short solo con RSI ≥ 100 − `rsi`;
 *   - cuerpo (`body`): |cierre − apertura| / (máximo − mínimo) ≥ `body` (1 = vela sin mechas).
 *   Con `skipSunday`, ninguna señal en las velas que abren en domingo (UTC).
 * - Al cierre de la vela en que un combo activo se da vuelta y pasa sus filtros: long si pasa a
 *   alcista, short si pasa a bajista (`sides` limita a un lado). Si varios combos dan señal en la
 *   misma vela, abre el primero de la lista.
 * - TP y SL fijos, en % del precio de entrada, los del combo que abrió.
 * - Una operación a la vez: mientras está abierta no se miran las señales. Si cierra durante una
 *   vela, al cierre de esa vela ya puede abrir otra.
 *
 * Diferencias con el script, a propósito (las mismas reglas que los otros backtests):
 * - El script revisa el TP y el SL en las velas de `tf` y, si una vela toca los dos, cuenta el TP.
 *   Aquí se revisan en las velas de 5m (desde la siguiente a la entrada) y, si una vela de 5m toca
 *   los dos, cuenta el SL. Si una vela abre más allá del SL o del TP (hueco), sale en la apertura.
 * - Comisión: el script resta 0.05% del precio en el TP y 0.10% en el SL; aquí `feePct` por lado
 *   sobre el valor de la posición, a la entrada y a la salida.
 * - Dinero: el script suma % del margen ("neto simple") o reinvierte todo el capital en cada
 *   operación ("compuesto"); aquí margen, cuenta y liquidación como los otros backtests (margen
 *   aislado: si el SL queda más lejos que la liquidación, manda la liquidación).
 * - No incluye el funding.
 *
 * `base`: velas de 5m cerradas y ordenadas [{ time (s), open, high, low, close }].
 */
export const COMBO_TFS = ['5m', '15m', '1h', '4h'];

// Los 15 combos del script, en su orden (el orden es la prioridad)
export const PINE_COMBOS = [
  [8, 6.0, 1.5, 0, 1.0, 2.45, 2.6],
  [11, 5.0, 2.0, 0, 1.0, 1.25, 2.9],
  [14, 6.5, 1.0, 70, 0.9, 1.05, 2.9],
  [8, 3.5, 1.0, 60, 0.8, 0.45, 2.9],
  [17, 2.5, 0.0, 55, 1.0, 2.25, 2.1],
  [14, 3.5, 0.0, 50, 0.8, 2.95, 2.7],
  [8, 6.0, 1.0, 65, 0.1, 0.35, 2.4],
  [11, 1.0, 2.0, 25, 0.3, 1.05, 2.4],
  [8, 9.5, 1.0, 0, 0.8, 0.75, 2.8],
  [5, 6.5, 0.0, 0, 1.0, 2.65, 1.9],
  [14, 3.5, 0.0, 50, 0.8, 3.35, 2.9],
  [11, 1.5, 2.0, 30, 0.0, 1.65, 2.2],
  [14, 6.5, 1.0, 0, 0.9, 0.75, 2.9],
  [11, 7.5, 1.0, 70, 0.8, 0.75, 2.4],
  [5, 7.0, 1.0, 65, 0.8, 1.35, 2.8],
].map(([period, mult, vol, rsi, body, tpPct, slPct]) => ({ on: true, period, mult, vol, rsi, body, tpPct, slPct }));

// Los valores de un combo (columnas del editor)
export const COMBO_FIELDS = [
  { key: 'period', label: 'Per.', title: 'Periodo del ATR, en velas (RMA, como TradingView)', min: 1, max: 200, integer: true },
  { key: 'mult', label: 'Mult.', title: 'Multiplicador del ATR: distancia de la línea al precio medio de la vela', min: 0.1, max: 20, step: 0.5 },
  {
    key: 'vol',
    label: 'Vol.',
    title: 'Filtro de volatilidad: solo si el ATR es ≤ este valor × su promedio. 0 = sin filtro',
    min: 0,
    max: 10,
    step: 0.1,
  },
  {
    key: 'rsi',
    label: 'RSI',
    title: 'Filtro de RSI: long solo con RSI ≤ este valor; short solo con RSI ≥ 100 − este valor. 0 = sin filtro',
    min: 0,
    max: 100,
    step: 5,
  },
  {
    key: 'body',
    label: 'Cuerpo',
    title: 'Cuerpo mínimo de la vela: |cierre − apertura| / (máximo − mínimo). 1 = vela sin mechas. 0 = sin filtro',
    min: 0,
    max: 1,
    step: 0.1,
  },
  { key: 'tpPct', label: 'TP %', title: 'Take profit, % del precio de entrada', min: 0.01, max: 50, step: 0.05 },
  { key: 'slPct', label: 'SL %', title: 'Stop loss, % del precio de entrada', min: 0.01, max: 50, step: 0.05 },
];

export const COMBOS_DEFAULTS = {
  sides: 'both',
  tf: '15m',
  skipSunday: true,
  atrSmaPeriod: 20,
  rsiPeriod: 14,
  combos: PINE_COMBOS,
  capitalUsd: 200,
  depositUsd: 0,
  marginPct: 0,
  resizeEvery: 'trade',
  marginUsd: 20,
  leverage: 10,
  feePct: 0.05,
};

const BASE_SEC = TF_SECONDS['5m'];

/** Combos activos, con su número (C1, C2…: la posición en la lista). */
export const activeCombos = (combos) => combos.map((c, i) => ({ ...c, n: i + 1 })).filter((c) => c.on);

/** Valida las filas del editor: { combos } o { error }. Las filas apagadas no se validan. */
export function parseCombos(rows) {
  const combos = [];
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i].on) {
      combos.push({ on: false });
      continue;
    }
    const { params, error } = parseFields(rows[i], COMBO_FIELDS, {});
    if (error) return { error: `C${i + 1} · ${error}` };
    combos.push({ on: true, ...params });
  }
  if (!combos.some((c) => c.on)) return { error: 'Activa al menos un combo' };
  return { combos };
}

/** Historial previo para que los ATR, sus promedios y el RSI arranquen asentados, y un día más. */
export function combosWarmup(p) {
  const longest = Math.max(0, ...activeCombos(p.combos).map((c) => c.period));
  const bars = Math.max(200, 4 * (longest + p.atrSmaPeriod), 10 * p.rsiPeriod);
  return bars * TF_SECONDS[p.tf] + 86_400;
}

// ── Indicadores tal como los define Pine v5 (NaN donde Pine da na) ────────────

/** ta.rma: arranca con el promedio simple de las primeras `len` velas con valor y sigue como Wilder. */
function rma(src, len) {
  const out = new Float64Array(src.length).fill(NaN);
  let prev = NaN;
  let run = 0;
  let sum = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (Number.isNaN(prev)) {
      if (Number.isNaN(x)) {
        run = 0;
        sum = 0;
        continue;
      }
      run++;
      sum += x;
      if (run > len) sum -= src[i - len];
      if (run >= len) prev = sum / len;
    } else prev = x / len + (1 - 1 / len) * prev;
    out[i] = prev;
  }
  return out;
}

/** ta.sma: na si falta alguno de los últimos `len` valores. */
function smaOf(src, len) {
  const out = new Float64Array(src.length).fill(NaN);
  let sum = 0;
  let run = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (Number.isNaN(x)) {
      run = 0;
      sum = 0;
      continue;
    }
    run++;
    sum += x;
    if (run > len) sum -= src[i - len];
    if (run >= len) out[i] = sum / len;
  }
  return out;
}

/** ta.atr: RMA del rango verdadero (la primera vela, máximo − mínimo). */
function atrOf(bars, len) {
  const tr = new Float64Array(bars.length);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (i === 0) tr[i] = b.high - b.low;
    else {
      const pc = bars[i - 1].close;
      tr[i] = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    }
  }
  return rma(tr, len);
}

/** ta.rsi sobre el cierre. */
function rsiOf(bars, len) {
  const n = bars.length;
  const up = new Float64Array(n).fill(NaN);
  const down = new Float64Array(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    const ch = bars[i].close - bars[i - 1].close;
    up[i] = Math.max(ch, 0);
    down[i] = -Math.min(ch, 0);
  }
  const u = rma(up, len);
  const d = rma(down, len);
  const out = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (!Number.isNaN(u[i]) && !Number.isNaN(d[i])) out[i] = d[i] === 0 ? 100 : u[i] === 0 ? 0 : 100 - 100 / (1 + u[i] / d[i]);
  }
  return out;
}

/**
 * ta.supertrend(mult, period) con su ATR: dirección por vela, 1 alcista y −1 bajista (Pine usa el
 * signo contrario). A diferencia del SuperTrend clásico de la comunidad (supertrend.js), el cierre
 * se compara con la línea ya ajustada de esta vela, no con la de la anterior.
 */
function pineSupertrendDir(bars, mult, atr) {
  const n = bars.length;
  const dir = new Int8Array(n);
  const nz = (x) => (Number.isNaN(x) ? 0 : x);
  let prevLower = NaN;
  let prevUpper = NaN;
  let prevLine = NaN;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const mid = (b.high + b.low) / 2;
    let upper = mid + mult * atr[i];
    let lower = mid - mult * atr[i];
    const pL = nz(prevLower);
    const pU = nz(prevUpper);
    const pc = i ? bars[i - 1].close : NaN;
    // Comparaciones con NaN dan falso, como con na en Pine
    lower = lower > pL || pc < pL ? lower : pL;
    upper = upper < pU || pc > pU ? upper : pU;
    let d;
    if (i === 0 || Number.isNaN(atr[i - 1])) d = -1;
    else if (prevLine === pU) d = b.close > upper ? 1 : -1;
    else d = b.close < lower ? -1 : 1;
    dir[i] = d;
    prevLower = lower;
    prevUpper = upper;
    prevLine = d === 1 ? lower : upper;
  }
  return dir;
}

// Velas agrupadas e indicadores por arreglo de velas de 5m: no cambian entre corridas
const caches = new WeakMap();
function cached(base, key, make) {
  let c = caches.get(base);
  if (!c) caches.set(base, (c = new Map()));
  if (!c.has(key)) c.set(key, make());
  return c.get(key);
}
const barsOf = (base, tf) => cached(base, `bars|${tf}`, () => aggregateWithIndex(base, TF_SECONDS[tf]));
const atrCached = (base, tf, period) => cached(base, `atr|${tf}|${period}`, () => atrOf(barsOf(base, tf), period));

/** Señal de cada combo activo por vela: 1 long, −1 short, 0 nada. */
function comboSignals(base, p, combos) {
  const { tf } = p;
  const bars = barsOf(base, tf);
  const rsi = cached(base, `rsi|${tf}|${p.rsiPeriod}`, () => rsiOf(bars, p.rsiPeriod));
  const body = cached(base, `body|${tf}`, () =>
    Float64Array.from(bars, (b) => (b.high - b.low > 0 ? Math.abs(b.close - b.open) / (b.high - b.low) : 0)),
  );
  const sunday = cached(base, `sun|${tf}`, () => Uint8Array.from(bars, (b) => new Date(b.time * 1000).getUTCDay() === 0));
  const canLong = p.sides !== 'short';
  const canShort = p.sides !== 'long';
  return combos.map((c) => {
    const atr = atrCached(base, tf, c.period);
    const atrAvg = cached(base, `atrsma|${tf}|${c.period}|${p.atrSmaPeriod}`, () => smaOf(atr, p.atrSmaPeriod));
    const dir = cached(base, `pst|${tf}|${c.period}|${c.mult}`, () => pineSupertrendDir(bars, c.mult, atr));
    const sig = new Int8Array(bars.length);
    for (let i = 1; i < bars.length; i++) {
      if (dir[i] === dir[i - 1]) continue;
      if (p.skipSunday && sunday[i]) continue;
      if (c.vol > 0 && !(atr[i] <= c.vol * atrAvg[i])) continue; // también descarta NaN
      if (c.body > 0 && !(body[i] >= c.body)) continue;
      if (dir[i] === 1) {
        if (canLong && (c.rsi === 0 || rsi[i] <= c.rsi)) sig[i] = 1;
      } else if (canShort && (c.rsi === 0 || rsi[i] >= 100 - c.rsi)) sig[i] = -1;
    }
    return sig;
  });
}

export function runCombos(base, params, { tradeFrom = -Infinity } = {}) {
  const p = { ...COMBOS_DEFAULTS, ...params };
  const { leverage, feePct, marginUsd } = p;
  const bars = barsOf(base, p.tf);
  const barSec = TF_SECONDS[p.tf];
  const combos = activeCombos(p.combos);
  const trades = [];
  const n = base.length;
  if (bars.length < 2 || !combos.length) return { trades, bars, barSec, params: p };
  const signals = comboSignals(base, p, combos);

  const plan = marginGrows(p) ? marginPlan(p, monthIndex(periodStart(base, tradeFrom))) : null;
  const liq = { 1: liquidationPct(leverage, 'long') / 100, [-1]: liquidationPct(leverage, 'short') / 100 };
  let pos = null;

  const close = (k, price, result, ambiguous = false) => {
    const { dir, entryPrice, margin, notional, combo } = pos;
    const grossPct = ((dir * (price - entryPrice)) / entryPrice) * 100;
    const netPct = grossPct - feePct * (1 + price / entryPrice);
    const liquidated = result === 'LIQ' || (result !== 'open' && (notional * grossPct) / 100 <= -margin);
    const pnlUsd = liquidated ? -margin - (notional * feePct) / 100 : (notional * netPct) / 100;
    const worst = dir === 1 ? (entryPrice - pos.worst) / entryPrice : (pos.worst - entryPrice) / entryPrice;
    const t = {
      side: dir === 1 ? 'long' : 'short',
      combo: combo.n,
      entryLabel: `C${combo.n}`,
      entryTime: pos.entryTime,
      entryPrice,
      exitTime: result === 'open' ? null : base[k].time,
      exitPrice: price,
      result: liquidated ? 'LIQ' : result,
      exitLabel: liquidated ? 'LIQ' : result === 'open' ? 'abierta' : result,
      grossPct,
      netPct,
      pnlUsd,
      marginUsd: margin,
      roiPct: (pnlUsd / margin) * 100,
      bars: k - pos.entryIdx, // velas de 5m
      days: ((k - pos.entryIdx) * BASE_SEC) / 86_400,
      maePct: Math.max(0, worst) * 100,
      tpPct: combo.tpPct,
      stopPct: combo.slPct,
      ambiguous,
    };
    trades.push(t);
    if (plan && result !== 'open') plan.add(monthIndex(t.exitTime), pnlUsd);
    pos = null;
  };

  let bi = 0; // próxima vela de `tf` por cerrar
  for (let k = bars[0].endIdx; k < n; k++) {
    const c = base[k];
    // 1) Salidas dentro de la vela de 5m (desde la siguiente a la entrada)
    if (pos && k > pos.entryIdx) {
      const L = pos.dir === 1;
      if (L ? c.low < pos.worst : c.high > pos.worst) pos.worst = L ? c.low : c.high;
      const isLiq = L ? pos.liqPrice > pos.sl : pos.liqPrice < pos.sl;
      const stop = isLiq ? pos.liqPrice : pos.sl;
      const hitTp = L ? c.high >= pos.tp : c.low <= pos.tp;
      if (L ? c.open <= stop : c.open >= stop) close(k, isLiq ? stop : c.open, isLiq ? 'LIQ' : 'SL');
      else if (L ? c.open >= pos.tp : c.open <= pos.tp) close(k, c.open, 'TP');
      else if (L ? c.low <= stop : c.high >= stop) close(k, stop, isLiq ? 'LIQ' : 'SL', hitTp);
      else if (hitTp) close(k, pos.tp, 'TP');
    }
    // 2) Cierre de una vela de `tf`: señales, en el orden de los combos
    if (bi < bars.length && bars[bi].endIdx === k) {
      if (!pos && bars[bi].time >= tradeFrom) {
        const j = signals.findIndex((s) => s[bi] !== 0);
        if (j >= 0) {
          const combo = combos[j];
          const d = signals[j][bi];
          const margin = plan ? plan.at(monthIndex(c.time)) : marginUsd;
          pos = {
            dir: d,
            combo,
            entryTime: bars[bi].time, // la vela de la señal; la entrada es a su cierre
            entryIdx: k,
            entryPrice: c.close,
            margin,
            notional: margin * leverage,
            liqPrice: c.close * (1 - d * liq[d]),
            tp: c.close * (1 + (d * combo.tpPct) / 100),
            sl: c.close * (1 - (d * combo.slPct) / 100),
            worst: c.close,
          };
        }
      }
      bi++;
    }
  }
  if (pos) close(n - 1, base[n - 1].close, 'open');
  return { trades, bars, barSec, params: p };
}

/**
 * Acierto mínimo para no perder con un TP y un SL dados (% del precio) y la comisión por lado:
 * pérdida neta / (ganancia neta + pérdida neta).
 */
export function breakEvenWinRate(tpPct, slPct, feePct) {
  const win = tpPct - feePct * (2 + tpPct / 100);
  const loss = slPct + feePct * (2 - slPct / 100);
  return win > 0 ? (loss / (win + loss)) * 100 : null;
}

/** Métricas como las del SuperTrend (acierto = ganancia neta), más el detalle por combo. */
export function summarizeCombos(trades, params) {
  const byCombo = {};
  for (const t of trades) {
    if (t.result === 'open') continue;
    const c = (byCombo[t.combo] ??= { trades: 0, wins: 0, netUsd: 0 });
    c.trades++;
    if (t.pnlUsd > 0) c.wins++;
    c.netUsd += t.pnlUsd;
  }
  return { ...summarizeSuperTrend(trades, params), byCombo };
}
