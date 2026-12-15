import { DEFAULT_PARAMS, runBacktest } from './backtest.js';
import { TF_SECONDS } from './timeframes.js';

/**
 * Arma una corrida completa del backtest a partir de las velas de 5m descargadas:
 * - agrupa las velas en la temporalidad principal (`mainTf`);
 * - calcula los filtros de tendencia: un short solo entra si el precio está por debajo de la SMA
 *   `trendSmaPeriod` de cada temporalidad marcada (`filter15m`, `filter1h`, …) y un long si está
 *   por encima. Solo cuentan las temporalidades mayores que la principal;
 * - opera desde `tradeFrom`: las velas anteriores solo sirven para que las SMAs arranquen
 *   completas (calentamiento).
 * El backtest y el optimizador usan esta misma función, así que dan lo mismo.
 */
export const BASE_TF = '5m';
export const MAIN_TFS = ['5m', '15m', '1h', '4h'];
export const TREND_FILTERS = [
  { key: 'filter15m', tf: '15m' },
  { key: 'filter1h', tf: '1h' },
  { key: 'filter4h', tf: '4h' },
  { key: 'filter1d', tf: '1d' },
];

export const DEFAULT_STRATEGY = {
  ...DEFAULT_PARAMS,
  mainTf: BASE_TF,
  filter15m: true,
  filter1h: false,
  filter4h: false,
  filter1d: false,
  trendSmaPeriod: 60,
};

/** Filtros que aplican con esta configuración (los de temporalidad mayor que la principal). */
export function activeFilters(params) {
  const mainSec = TF_SECONDS[params.mainTf ?? BASE_TF];
  return TREND_FILTERS.filter((f) => params[f.key] && TF_SECONDS[f.tf] > mainSec);
}

/** Segundos de historial previo que necesitan las SMAs de esta configuración. */
export function warmupSeconds(params) {
  const mainSec = TF_SECONDS[params.mainTf ?? BASE_TF];
  let sec = params.smaPeriod * mainSec;
  for (const f of activeFilters(params)) sec = Math.max(sec, params.trendSmaPeriod * TF_SECONDS[f.tf]);
  return sec + 86_400; // un día más por si la primera vela de la temporalidad mayor viene incompleta
}

/**
 * Velas de `sec` segundos a partir de velas de `baseSec`. Se descartan la primera y la última si
 * están incompletas (la última suele estar en formación); las de en medio se conservan aunque
 * falte alguna vela chica, como hace Binance.
 */
export function aggregate(candles, baseSec, sec) {
  if (sec === baseSec) return candles;
  const out = [];
  let cur = null;
  for (const c of candles) {
    const t = Math.floor(c.time / sec) * sec;
    if (cur && cur.time === t) {
      if (c.high > cur.high) cur.high = c.high;
      if (c.low < cur.low) cur.low = c.low;
      cur.close = c.close;
      cur.n++;
    } else {
      cur = { time: t, open: c.open, high: c.high, low: c.low, close: c.close, n: 1 };
      out.push(cur);
    }
  }
  const full = sec / baseSec;
  if (out.length && candles[0].time !== out[0].time) out.shift();
  if (out.length && out.at(-1).n < full) out.pop();
  return out.map(({ n, ...c }) => c);
}

/**
 * Para cada vela de `candles`: +1 si su cierre está sobre la SMA `period` de la temporalidad de
 * `sec` segundos, −1 si está debajo, 0 si no hay datos suficientes (o es igual). La SMA es la que
 * se ve en ese momento: los cierres de las `period` − 1 velas completas más la vela en formación,
 * que en ese instante cierra en el precio actual. No mira al futuro.
 */
export function trendSigns(candles, sec, period) {
  const out = new Int8Array(candles.length);
  const ring = new Float64Array(Math.max(1, period - 1)); // últimos period−1 cierres completos
  let filled = 0;
  let head = 0;
  let sum = 0;
  let bucket = null;
  let lastClose = 0;
  // Si los datos empiezan a mitad de una vela de esa temporalidad, esa vela no cuenta
  let skip = candles.length > 0 && candles[0].time !== Math.floor(candles[0].time / sec) * sec;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const b = Math.floor(c.time / sec) * sec;
    if (bucket !== null && b !== bucket) {
      if (skip) skip = false;
      else if (period > 1) {
        if (filled === period - 1) sum -= ring[head];
        else filled++;
        ring[head] = lastClose;
        sum += lastClose;
        head = (head + 1) % (period - 1);
      }
    }
    bucket = b;
    lastClose = c.close;
    if (filled === period - 1) {
      const sma = (sum + c.close) / period;
      out[i] = c.close > sma ? 1 : c.close < sma ? -1 : 0;
    }
  }
  return out;
}

// Cálculos que se repiten entre corridas sobre las mismas velas de 5m
const caches = new WeakMap();
function cacheFor(base) {
  let c = caches.get(base);
  if (!c) caches.set(base, (c = { tf: new Map(), signs: new Map(), masks: new Map() }));
  return c;
}

/** Velas de la temporalidad principal (agrupadas de las de 5m, con caché). */
export function mainCandles(base, mainTf = BASE_TF) {
  const cache = cacheFor(base);
  if (!cache.tf.has(mainTf)) cache.tf.set(mainTf, aggregate(base, TF_SECONDS[BASE_TF], TF_SECONDS[mainTf]));
  return cache.tf.get(mainTf);
}

/** Máscaras de entrada (1 = permitido) por lado según los filtros de tendencia, o null sin filtros. */
export function entryMasks(base, params) {
  const filters = activeFilters(params);
  if (!filters.length) return null;
  const mainTf = params.mainTf ?? BASE_TF;
  const cache = cacheFor(base);
  const key = `${mainTf}|${filters.map((f) => f.tf).join(',')}|${params.trendSmaPeriod}`;
  if (cache.masks.has(key)) return cache.masks.get(key);
  const main = mainCandles(base, mainTf);
  const signs = filters.map((f) => {
    const k = `${mainTf}|${f.tf}|${params.trendSmaPeriod}`;
    if (!cache.signs.has(k)) cache.signs.set(k, trendSigns(main, TF_SECONDS[f.tf], params.trendSmaPeriod));
    return cache.signs.get(k);
  });
  const short = new Uint8Array(main.length);
  const long = new Uint8Array(main.length);
  for (let i = 0; i < main.length; i++) {
    let down = true;
    let up = true;
    for (const s of signs) {
      if (s[i] !== -1) down = false;
      if (s[i] !== 1) up = false;
    }
    short[i] = down ? 1 : 0;
    long[i] = up ? 1 : 0;
  }
  const masks = { short, long };
  cache.masks.set(key, masks);
  return masks;
}

/** Corre el backtest con la temporalidad principal, los filtros y la ventana de operación. */
export function runStrategy(base, params, { tradeFrom = -Infinity } = {}) {
  const mainTf = params.mainTf ?? BASE_TF;
  const candles = mainCandles(base, mainTf);
  const masks = entryMasks(base, params);
  const trades = runBacktest(candles, params, { tradeFrom, allowShort: masks?.short, allowLong: masks?.long });
  return { trades, candles, barSec: TF_SECONDS[mainTf] };
}
