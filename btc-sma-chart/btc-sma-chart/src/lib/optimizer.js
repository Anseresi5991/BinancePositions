import { COOLDOWN_SCOPES, POSITION_MODES, SIDE_OPTIONS, summarize } from './backtest.js';
import { DEFAULT_STRATEGY, MAIN_TFS, TREND_FILTERS, activeFilters, runStrategy } from './strategy.js';

/**
 * Optimizador del backtest: prueba todas las combinaciones y las ordena. Margen (y la cuenta de
 * la que sale: capital, depósitos, % del saldo), apalancamiento, comisión e historial no se
 * combinan, se toman del formulario: el margen solo
 * escala los dólares y más apalancamiento siempre "gana" más en dólares, así que optimizarlos no
 * diría nada de la estrategia.
 *
 * La grilla tiene dos partes:
 * - reglas numéricas (SMA, recorrido, velas, espera, TP, SL): todas con todas;
 * - configuración (lados, posiciones, temporalidad principal, filtros de tendencia): las
 *   combinaciones equivalentes se prueban una sola vez (p. ej. "una por lado" con un solo lado es
 *   lo mismo que "una en total", y un filtro de 15m no aplica con temporalidad principal de 1h).
 * Combinación n = configuración ⌊n / reglas⌋ con la regla n mod reglas: no hace falta guardar la
 * lista completa, que pueden ser millones.
 */
export const RULE_FIELDS = [
  { key: 'smaPeriod', label: 'Periodo SMA', short: 'SMA', min: 2, max: 1000, integer: true },
  { key: 'minDepthPct', label: 'Recorrido mínimo desde la SMA (%)', short: 'Recorr.', min: 0, max: 50 },
  { key: 'noTouchBars', label: 'Velas previas sin tocar la SMA', short: 'Velas', min: 0, max: 5000, integer: true },
  { key: 'cooldownDays', label: 'Espera tras un SL (días)', short: 'Espera', min: 0, max: 365 },
  { key: 'tpPct', label: 'TP (% del precio)', short: 'TP', min: 0.01, max: 100 },
  { key: 'slPct', label: 'SL (% del precio)', short: 'SL', min: 0.01, max: 100 },
];

const FILTER_OPTIONS = [
  { value: false, label: 'Sin filtro' },
  { value: true, label: 'A favor' },
];
export const SETUP_FIELDS = [
  { key: 'sides', label: 'Operar', options: SIDE_OPTIONS },
  { key: 'positionMode', label: 'Posiciones abiertas', options: POSITION_MODES },
  { key: 'maxOpen', label: 'Máx. abiertas a la vez (con "varias")', min: 1, max: 100, integer: true },
  { key: 'cooldownScope', label: 'La espera tras un SL bloquea (con los dos lados)', options: COOLDOWN_SCOPES },
  { key: 'mainTf', label: 'Temporalidad principal', options: MAIN_TFS.map((tf) => ({ value: tf, label: tf })) },
  ...TREND_FILTERS.map((f) => ({ key: f.key, label: `Filtro SMA de ${f.tf}`, options: FILTER_OPTIONS })),
  { key: 'trendSmaPeriod', label: 'Periodo de la SMA de los filtros', min: 2, max: 500, integer: true },
];

export const DEFAULT_RANGES = {
  smaPeriod: { from: 50, to: 200, step: 50 },
  minDepthPct: { from: 1, to: 3, step: 0.5 },
  noTouchBars: { from: 6, to: 24, step: 6 },
  cooldownDays: { from: 0, to: 4, step: 2 },
  tpPct: { from: 0.5, to: 3, step: 0.5 },
  slPct: { from: 2, to: 10, step: 2 },
  sides: ['short', 'long', 'both'],
  positionMode: ['total', 'perSide'],
  maxOpen: { from: 3, to: 3, step: 1 },
  cooldownScope: ['all'],
  mainTf: ['5m'],
  filter15m: [false, true],
  filter1h: [false, true],
  filter4h: [false, true],
  filter1d: [false, true],
  trendSmaPeriod: { from: 100, to: 100, step: 50 },
};

// Una sola lista de valores no puede tener más que esto: evita que un paso mal escrito
// (p. ej. 0.0001) congele la página armando millones de valores de una regla.
const MAX_VALUES_PER_FIELD = 100_000;

/** Ordenamientos posibles del ranking; todos de mayor a menor. */
export const SORTS = [
  { key: 'netUsd', label: 'Ganancia neta' },
  { key: 'returnOnCapitalPct', label: 'Neto / capital necesario' },
  { key: 'profitFactor', label: 'Profit factor' },
  { key: 'worstThird', label: 'Peor tercio del historial' },
];

function expandRange(f, r) {
  const from = Number(r.from);
  const to = Number(r.to);
  const inRange = (v) => Number.isFinite(v) && v >= f.min && v <= f.max && (!f.integer || Number.isInteger(v));
  if (r.from === '' || !inRange(from) || r.to === '' || !inRange(to)) {
    return { error: `${f.label}: desde y hasta deben ser ${f.integer ? 'enteros ' : ''}entre ${f.min} y ${f.max}` };
  }
  if (to < from) return { error: `${f.label}: "hasta" no puede ser menor que "desde"` };
  if (to === from) return { values: [from] };
  const step = Number(r.step);
  if (r.step === '' || !Number.isFinite(step) || step <= 0 || (f.integer && !Number.isInteger(step))) {
    return { error: `${f.label}: el paso debe ser ${f.integer ? 'un entero ' : 'un número '}mayor que 0` };
  }
  const n = Math.floor((to - from) / step + 1e-9) + 1;
  if (n > MAX_VALUES_PER_FIELD) return { error: `${f.label}: el paso es demasiado chico (${n.toLocaleString()} valores)` };
  // Se redondea para que 0.1 + 0.2 no quede en 0.30000000000000004
  return { values: Array.from({ length: n }, (_, k) => Number((from + k * step).toFixed(6))) };
}

/** Deja una configuración en su forma canónica: lo que no aplica queda en un valor fijo. */
export function normalizeSetup(s) {
  const n = { ...s };
  if (n.sides !== 'both') {
    n.cooldownScope = 'all';
    if (n.positionMode === 'perSide') n.positionMode = 'total';
  }
  if (n.positionMode === 'multi' && n.maxOpen === 1) n.positionMode = 'total';
  if (n.positionMode !== 'multi') n.maxOpen = 1;
  const active = new Set(activeFilters(n).map((f) => f.key));
  for (const f of TREND_FILTERS) n[f.key] = active.has(f.key);
  if (!active.size) n.trendSmaPeriod = DEFAULT_STRATEGY.trendSmaPeriod;
  return n;
}

/** Campos de configuración que importan con estos valores (los demás no cambian el resultado). */
export function relevantSetupKeys(p) {
  const keys = ['sides', 'positionMode', 'mainTf', ...TREND_FILTERS.map((f) => f.key)];
  if (p.positionMode === 'multi') keys.push('maxOpen');
  if (p.sides === 'both') keys.push('cooldownScope');
  if (activeFilters(p).length) keys.push('trendSmaPeriod');
  return keys;
}

const setupKey = (s) => SETUP_FIELDS.map((f) => String(s[f.key])).join('|');

/**
 * Convierte el formulario de rangos en la grilla: { rules, ruleCount, setups, count } o { error }.
 * Rangos numéricos: { from, to, step } como texto; opciones: lista de valores marcados.
 */
export function parseGrid(form) {
  const rules = {};
  let ruleCount = 1;
  for (const f of RULE_FIELDS) {
    const r = expandRange(f, form[f.key]);
    if (r.error) return { error: r.error };
    rules[f.key] = r.values;
    ruleCount *= r.values.length;
  }
  const lists = {};
  for (const f of SETUP_FIELDS) {
    if (f.options) {
      const picked = f.options.map((o) => o.value).filter((v) => form[f.key].includes(v));
      if (!picked.length) return { error: `${f.label}: marca al menos una opción` };
      lists[f.key] = picked;
    } else {
      const r = expandRange(f, form[f.key]);
      if (r.error) return { error: r.error };
      lists[f.key] = r.values;
    }
  }
  // Se recorren solo los valores que importan en cada caso y se quitan las equivalentes
  const setups = [];
  const seen = new Set();
  const add = (s) => {
    const n = normalizeSetup(s);
    const k = setupKey(n);
    if (!seen.has(k)) {
      seen.add(k);
      setups.push(n);
    }
  };
  for (const sides of lists.sides)
    for (const positionMode of lists.positionMode)
      for (const maxOpen of positionMode === 'multi' ? lists.maxOpen : [1])
        for (const cooldownScope of sides === 'both' ? lists.cooldownScope : ['all'])
          for (const mainTf of lists.mainTf) {
            const base = { sides, positionMode, maxOpen, cooldownScope, mainTf };
            const usable = activeFilters({ ...base, ...Object.fromEntries(TREND_FILTERS.map((f) => [f.key, true])) });
            // Todas las combinaciones de filtros que aplican con esta temporalidad
            let combos = [{}];
            for (const f of usable) combos = combos.flatMap((c) => lists[f.key].map((v) => ({ ...c, [f.key]: v })));
            for (const c of combos) {
              const withFilters = { ...base, ...c };
              const periods = activeFilters(withFilters).length ? lists.trendSmaPeriod : [DEFAULT_STRATEGY.trendSmaPeriod];
              for (const trendSmaPeriod of periods) add({ ...withFilters, trendSmaPeriod });
            }
          }
  return { rules, ruleCount, setups, count: setups.length * ruleCount };
}

/** Parámetros completos de la combinación número `index` de la grilla. */
export function paramsAt(grid, index, fixed) {
  const setup = grid.setups[Math.floor(index / grid.ruleCount)];
  let r = index % grid.ruleCount;
  const p = { ...fixed, ...setup };
  for (let k = RULE_FIELDS.length - 1; k >= 0; k--) {
    const vals = grid.rules[RULE_FIELDS[k].key];
    p[RULE_FIELDS[k].key] = vals[r % vals.length];
    r = Math.floor(r / vals.length);
  }
  return p;
}

/** ¿Son la misma estrategia? (solo compara lo que cambia el resultado) */
export function sameConfig(a, b) {
  if (!RULE_FIELDS.every((f) => a[f.key] === b[f.key])) return false;
  const na = normalizeSetup(a);
  const nb = normalizeSetup(b);
  return SETUP_FIELDS.every((f) => na[f.key] === nb[f.key]);
}

/**
 * Corre una combinación y devuelve solo las métricas del ranking. `thirds` es la ganancia neta de
 * las operaciones que se abrieron en cada tercio del periodo operado: una configuración que solo
 * gana en un tramo probablemente tuvo suerte con ese tramo.
 */
export function evaluate(base, params, { tradeFrom = -Infinity } = {}) {
  const { trades, candles, barSec } = runStrategy(base, params, { tradeFrom });
  const s = summarize(trades, params);
  const thirds = [0, 0, 0];
  if (candles.length) {
    const start = Math.max(tradeFrom, candles[0].time);
    const span = (candles.at(-1).time + barSec - start) / 3;
    for (const t of trades) {
      if (t.result !== 'open') thirds[Math.min(2, Math.floor((t.entryTime - start) / span))] += t.pnlUsd;
    }
  }
  return {
    trades: s.trades,
    tp: s.tp,
    netUsd: s.netUsd,
    maxDrawdownUsd: s.maxDrawdownUsd,
    // sin pérdidas: ∞ si hubo operaciones, NaN si no hubo ninguna
    profitFactor: s.profitFactor ?? (s.trades ? Infinity : NaN),
    returnOnCapitalPct: s.returnOnCapitalPct,
    breakEven: s.breakEven,
    thirds,
    maxConcurrent: s.maxConcurrent,
  };
}

// Métricas por combinación en arreglos compactos: neto y caída en Float64 (centavos exactos), el
// resto en Float32. ~52 bytes por combinación: un millón ≈ 52 MB.
export const METRICS = 11;
export function writeMetrics(buf, k, m) {
  const o = k * METRICS;
  buf[o] = m.netUsd;
  buf[o + 1] = m.maxDrawdownUsd;
  buf[o + 2] = m.trades;
  buf[o + 3] = m.tp;
  buf[o + 4] = m.profitFactor;
  buf[o + 5] = m.returnOnCapitalPct;
  buf[o + 6] = m.breakEven;
  buf[o + 7] = m.thirds[0];
  buf[o + 8] = m.thirds[1];
  buf[o + 9] = m.thirds[2];
  buf[o + 10] = m.maxConcurrent;
}

export class ResultStore {
  constructor(count) {
    this.count = count;
    this.f64 = new Float64Array(count * 2);
    this.f32 = new Float32Array(count * 9).fill(NaN); // trades = NaN: combinación aún sin calcular
    this.done = 0;
  }

  /** Copia un bloque de métricas (Float64Array de `n` × METRICS) desde la combinación `start`. */
  put(start, buf) {
    const n = buf.length / METRICS;
    for (let k = 0; k < n; k++) {
      const i = start + k;
      const o = k * METRICS;
      this.f64[i * 2] = buf[o];
      this.f64[i * 2 + 1] = buf[o + 1];
      for (let j = 0; j < 9; j++) this.f32[i * 9 + j] = buf[o + 2 + j];
    }
    this.done += n;
  }

  get(i) {
    const f = this.f32;
    const o = i * 9;
    return {
      index: i,
      netUsd: this.f64[i * 2],
      maxDrawdownUsd: this.f64[i * 2 + 1],
      trades: f[o],
      tp: f[o + 1],
      stops: f[o] - f[o + 1],
      winRate: f[o] ? (f[o + 1] / f[o]) * 100 : null,
      profitFactor: f[o + 2],
      returnOnCapitalPct: f[o + 3],
      breakEven: f[o + 4],
      thirds: [f[o + 5], f[o + 6], f[o + 7]],
      maxConcurrent: f[o + 8],
    };
  }
}

/**
 * Las `limit` mejores según `sortBy`, entre las combinaciones ya calculadas que cumplen los
 * filtros. Recorre todo una sola vez guardando solo las mejores: sirve con millones.
 */
export function rankStore(store, { sortBy = 'netUsd', minTrades = 0, allThirdsPositive = false } = {}, limit = 100) {
  const { f64, f32, count } = store;
  const metric = (i) => {
    const o = i * 9;
    if (sortBy === 'netUsd') return f64[i * 2];
    if (sortBy === 'returnOnCapitalPct') return f32[o + 3];
    if (sortBy === 'profitFactor') return Number.isNaN(f32[o + 2]) ? -Infinity : f32[o + 2];
    return Math.min(f32[o + 5], f32[o + 6], f32[o + 7]);
  };
  const better = (a, ma, b, mb) => ma > mb || (ma === mb && f64[a * 2] > f64[b * 2]);
  const top = []; // [índice, métrica], de mejor a peor
  let passing = 0;
  for (let i = 0; i < count; i++) {
    const o = i * 9;
    const trades = f32[o];
    if (!(trades >= minTrades)) continue; // NaN = sin calcular
    if (allThirdsPositive && !(f32[o + 5] > 0 && f32[o + 6] > 0 && f32[o + 7] > 0)) continue;
    passing++;
    const m = metric(i);
    if (top.length === limit && !better(i, m, top[limit - 1][0], top[limit - 1][1])) continue;
    let lo = 0;
    let hi = top.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (better(i, m, top[mid][0], top[mid][1])) hi = mid;
      else lo = mid + 1;
    }
    top.splice(lo, 0, [i, m]);
    if (top.length > limit) top.pop();
  }
  return { passing, top: top.map(([i]) => store.get(i)) };
}

// Las velas viajan a los workers como un solo arreglo numérico: copiarlo es mucho más rápido
// que copiar cientos de miles de objetos.
export function packCandles(candles) {
  const out = new Float64Array(candles.length * 5);
  candles.forEach((c, i) => out.set([c.time, c.open, c.high, c.low, c.close], i * 5));
  return out;
}

export function unpackCandles(packed) {
  const out = new Array(packed.length / 5);
  for (let i = 0; i < out.length; i++) {
    const k = i * 5;
    out[i] = { time: packed[k], open: packed[k + 1], high: packed[k + 2], low: packed[k + 3], close: packed[k + 4] };
  }
  return out;
}
