/**
 * Backtest de entradas en la SMA: short cuando el precio la toca desde abajo, long cuando la toca
 * desde arriba.
 *
 * Reglas (todas configurables):
 * - Short: desde el último toque de la SMA, alguna vela tuvo su mínimo al menos `minDepthPct` %
 *   por debajo de la SMA (el precio viene "desde abajo" con recorrido), las `noTouchBars` velas
 *   anteriores no la tocaron y la vela actual la toca (su máximo llega a la SMA de esa vela, la que
 *   dibuja el gráfico): se abre un short al cierre de esa vela.
 * - Long, el espejo: alguna vela tuvo su máximo al menos `minDepthPct` % por encima de la SMA,
 *   `noTouchBars` velas sin tocarla y la vela actual la toca desde arriba (su mínimo llega a la
 *   SMA): long al cierre.
 * - `sides`: 'short', 'long' o 'both'.
 * - TP a `tpPct` % a favor de la entrada y SL a `slPct` % en contra.
 * - `positionMode`: 'total' (una abierta en total), 'perSide' (una por lado) o 'multi' (hasta
 *   `maxOpen` a la vez, de cualquier lado). Las señales sin cupo se ignoran. Si una operación se
 *   cierra durante una vela, al cierre de esa misma vela ya se puede abrir otra.
 * - Tras un SL (o liquidación) no se abre nada durante `cooldownDays` días, contados desde la
 *   vela en que se tocó el stop: en ningún lado (`cooldownScope` 'all') o solo en el lado del
 *   stop ('side').
 * - Cada operación usa `marginUsd` de margen aislado con `leverage` de apalancamiento
 *   (posición = margen × apalancamiento). Si la liquidación llega antes que el SL, el stop es
 *   la liquidación. Nunca se pierde más que el margen más la comisión de entrada.
 * - Opcional, el margen sale del saldo de la cuenta: `marginPct` % del saldo, nunca menos de
 *   `marginUsd`, recalculado antes de cada operación o al empezar cada mes (`resizeEvery`). El
 *   saldo arranca en `capitalUsd`, suma `depositUsd` al empezar cada mes calendario siguiente
 *   (hora local) y la ganancia o pérdida de las operaciones cerradas (ver marginPlan). Con
 *   `marginPct` 0 el margen es siempre `marginUsd`. Cada operación conserva el margen con que abrió.
 * - La comisión (`feePct`) es por lado y se cobra sobre el valor de la posición al entrar y al
 *   salir: con 0.05% por lado y $200, un TP de 0.5% en short deja $1.00 − $0.20 = $0.80.
 *
 * Supuestos para no inventar información que las velas OHLC no tienen:
 * - La señal se evalúa al cierre de la vela, así que se puede usar la SMA con ese cierre
 *   (como `high >= ta.sma(close, n)` en Pine) sin mirar al futuro.
 * - TP y stop se revisan desde la vela siguiente a la entrada. Si esa vela abre más allá del TP
 *   o del stop (hueco), la salida es en la apertura.
 * - Si una vela toca TP y stop a la vez no se sabe cuál fue primero: se cuenta el stop.
 * - Si en la misma vela hay señal de short y de long (solo posible con 0 velas sin tocar y 0% de
 *   recorrido) y queda un solo cupo, entra el short.
 *
 * Las velas deben ser cerradas, ordenadas y de la misma temporalidad:
 * [{ time (s), open, high, low, close }].
 *
 * `context` (opcional): `tradeFrom` (s) para no abrir antes de esa vela (las anteriores solo
 * calientan la SMA), y `allowShort` / `allowLong`, arreglos alineados con las velas donde 1 permite
 * abrir ese lado en esa vela (filtros de tendencia, ver strategy.js).
 */
// Valores con que arranca el formulario del backtest
export const DEFAULT_PARAMS = {
  sides: 'both',
  positionMode: 'total',
  maxOpen: 5, // solo con positionMode 'multi'
  cooldownScope: 'all', // solo importa con los dos lados
  smaPeriod: 10,
  minDepthPct: 1,
  noTouchBars: 12,
  tpPct: 5,
  slPct: 10,
  cooldownDays: 0,
  capitalUsd: 200, // saldo con que empieza el periodo
  depositUsd: 50, // depósito al empezar cada mes siguiente
  marginPct: 10, // margen = este % del saldo; 0 = margen fijo (`marginUsd`)
  resizeEvery: 'trade', // cuándo se recalcula el margen: 'trade' (antes de cada operación) o 'month'
  marginUsd: 20, // margen mínimo por operación
  leverage: 10,
  feePct: 0.05, // comisión por lado, en % del valor de la posición
};

export const SIDE_OPTIONS = [
  { value: 'short', label: 'Solo short' },
  { value: 'long', label: 'Solo long' },
  { value: 'both', label: 'Short y long' },
];
export const POSITION_MODES = [
  { value: 'total', label: 'Una en total' },
  { value: 'perSide', label: 'Una por lado' },
  { value: 'multi', label: 'Varias a la vez' },
];
export const COOLDOWN_SCOPES = [
  { value: 'all', label: 'Ambos lados' },
  { value: 'side', label: 'Solo el lado del SL' },
];

export const enabledSides = (sides = 'short') => (sides === 'both' ? ['short', 'long'] : [sides]);

/** Lados y manejo de posiciones en palabras, p. ej. "Short y long, una por lado". */
export function describeSetup({ sides = 'short', positionMode = 'total', maxOpen, cooldownScope = 'all' }) {
  const label = (list, v) => list.find((o) => o.value === v)?.label ?? v;
  let text = `${label(SIDE_OPTIONS, sides)}, ${label(POSITION_MODES, positionMode).toLowerCase()}`;
  if (positionMode === 'multi') text += ` (máx. ${maxOpen})`;
  if (sides === 'both') text += `, la espera tras un SL bloquea ${cooldownScope === 'side' ? 'solo el lado del SL' : 'ambos lados'}`;
  return text;
}

// Margen de mantenimiento de Binance Futuros para posiciones chicas de BTC (primer tramo).
export const MAINTENANCE_MARGIN_PCT = 0.4;

/** % de movimiento en contra al que se liquida la posición con margen aislado. */
export function liquidationPct(leverage, side = 'short', mmrPct = MAINTENANCE_MARGIN_PCT) {
  return side === 'long'
    ? (1 - (1 - 1 / leverage) / (1 - mmrPct / 100)) * 100
    : ((1 + 1 / leverage) / (1 + mmrPct / 100) - 1) * 100;
}

/** Stop efectivo de un lado: el SL o la liquidación, lo que llegue primero. */
export function effectiveStop({ slPct, leverage = 1 }, side = 'short') {
  const liq = liquidationPct(leverage, side);
  return liq <= slPct ? { pct: liq, label: 'LIQ' } : { pct: slPct, label: 'SL' };
}

/** Número de mes calendario (año × 12 + mes) de un instante en segundos, en hora local. */
export function monthIndex(time) {
  const d = new Date(time * 1000);
  return d.getFullYear() * 12 + d.getMonth();
}

/** ¿El margen cambia de un mes a otro? (sale del saldo) */
export const marginGrows = ({ marginPct = 0 }) => marginPct > 0;

/** ¿Hay una cuenta que seguir? (capital o depósitos) */
export const hasAccount = ({ capitalUsd = 0, depositUsd = 0 }) => capitalUsd > 0 || depositUsd > 0;

/**
 * El margen en palabras, p. ej. "10% del saldo antes de cada operación (capital $200 + $50 cada
 * mes; mín. $20)" o "$20 fijo".
 */
export function describeSizing({ marginUsd = 1, marginPct = 0, capitalUsd = 0, depositUsd = 0, resizeEvery = 'trade' }) {
  const usd = (v) => `$${v.toLocaleString('en-US')}`;
  if (!(marginPct > 0)) return `${usd(marginUsd)} fijo`;
  const account = `capital ${usd(capitalUsd)}${depositUsd > 0 ? ` + ${usd(depositUsd)} cada mes` : ''}`;
  const when = resizeEvery === 'month' ? 'al empezar cada mes' : 'antes de cada operación';
  return `${marginPct}% del saldo ${when} (${account}; mín. ${usd(marginUsd)})`;
}

export const RESIZE_OPTIONS = [
  { value: 'trade', label: 'Antes de cada operación' },
  { value: 'month', label: 'Al empezar cada mes' },
];

/**
 * Saldo y margen desde el mes `startMonth` (ver monthIndex).
 * - El saldo arranca en `capitalUsd`. Al empezar cada mes siguiente se le suma el depósito
 *   `depositUsd`; cada operación que se cierra le suma su ganancia o pérdida.
 * - Margen: `marginPct` % del saldo, nunca menos de `marginUsd`. Sube y baja con el saldo. Con
 *   `marginPct` 0 es siempre `marginUsd`. Se calcula según `resizeEvery`:
 *   - 'trade': antes de cada operación, con el saldo de ese momento (interés compuesto
 *     operación a operación);
 *   - 'month': al empezar cada mes, con el saldo de ese momento, y vale todo el mes.
 * - Las posiciones abiertas no cuentan para el saldo hasta que cierran.
 * `add(m, pnl)` informa una operación cerrada en el mes m, en orden de cierre; `at(m)`, el margen de
 * una operación que abre ahora, en el mes m. Un mes se da por terminado al pedir o informar uno
 * posterior.
 */
export function marginPlan(
  { marginUsd = 1, capitalUsd = 0, depositUsd = 0, marginPct = 0, resizeEvery = 'trade' },
  startMonth,
) {
  const share = marginPct / 100;
  const perTrade = resizeEvery !== 'month';
  let month = startMonth;
  let balance = capitalUsd; // saldo al empezar el mes en curso (con su depósito)
  let net = 0; // neto del mes en curso (operaciones ya cerradas)
  const marginOf = (b) => Math.max(marginUsd, share * b);
  let monthMargin = marginOf(balance);
  const next = () => {
    balance += net + depositUsd;
    net = 0;
    month++;
    monthMargin = marginOf(balance);
  };
  return {
    add(m, pnl) {
      while (month < m) next();
      net += pnl;
    },
    at(m) {
      while (month < m) next();
      return perTrade ? marginOf(balance + net) : monthMargin;
    },
    /** Saldo al empezar el último mes pedido, ya con su depósito. */
    get balance() {
      return balance;
    },
  };
}

/** Primera vela con `time` ≥ `from` (o la primera de todas): donde empieza el periodo operado. */
export function periodStart(candles, from = -Infinity) {
  let lo = 0;
  let hi = candles.length - 1;
  if (!(from > candles[0].time)) return candles[0].time;
  if (from > candles[hi].time) return candles[hi].time;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].time >= from) hi = mid;
    else lo = mid + 1;
  }
  return candles[lo].time;
}

// --- Motor por eventos ---------------------------------------------------------------------------
// En vez de recorrer todas las velas en cada corrida, se guarda una vez por arreglo de velas (y por
// periodo de SMA) qué velas tocan la SMA, cuántas velas llevaba el precio sin tocarla y cuánto se
// alejó. Cada corrida recorre solo esos toques y, por cada operación que abre, busca la vela de
// salida desde la entrada, saltando de a 64 velas los tramos que no llegan ni al TP ni al stop.
// Da exactamente lo mismo que recorrer vela por vela, pero el optimizador, que corre miles de
// combinaciones sobre las mismas velas, va decenas de veces más rápido. Por eso las velas no deben
// modificarse después de usarlas.

const BLOCK_BITS = 6;
const BLOCK = 1 << BLOCK_BITS;
const TOUCH_LISTS_KEPT = 12; // periodos de SMA guardados por arreglo de velas (los más recientes)
const EXITS_KEPT = 150_000; // salidas recordadas por arreglo de velas (≈ 15 MB); al pasarse, se vacía
const engineCaches = new WeakMap();

function engineCache(candles) {
  let cache = engineCaches.get(candles);
  if (cache) return cache;
  const n = candles.length;
  const blockHigh = new Float64Array((n >> BLOCK_BITS) + 1).fill(-Infinity);
  const blockLow = new Float64Array((n >> BLOCK_BITS) + 1).fill(Infinity);
  // Saltar un bloque solo es exacto si la apertura está entre el mínimo y el máximo, como en toda
  // vela real; si no, se revisa vela por vela
  let skip = true;
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const b = i >> BLOCK_BITS;
    if (c.high > blockHigh[b]) blockHigh[b] = c.high;
    if (c.low < blockLow[b]) blockLow[b] = c.low;
    if (!(c.low <= c.open && c.open <= c.high)) skip = false;
  }
  cache = { blockHigh, blockLow, skip, touches: new Map(), exits: new Map(), exitCount: 0, months: null };
  engineCaches.set(candles, cache);
  return cache;
}

/** Mes calendario (como monthIndex) de cada vela; se calcula una vez por arreglo de velas. */
function candleMonths(candles, cache) {
  if (cache.months) return cache.months;
  const out = new Int32Array(candles.length);
  let start = Infinity; // inicio y fin (s) del mes de la vela anterior
  let end = -Infinity;
  let m = 0;
  for (let i = 0; i < candles.length; i++) {
    const t = candles[i].time;
    if (t < start || t >= end) {
      const d = new Date(t * 1000);
      m = d.getFullYear() * 12 + d.getMonth();
      start = new Date(d.getFullYear(), d.getMonth(), 1).getTime() / 1000;
      end = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() / 1000;
    }
    out[i] = m;
  }
  cache.months = out;
  return out;
}

/**
 * Salidas ya calculadas de un lado con un TP y un stop dados, por vela de entrada: el optimizador
 * abre muchas veces en la misma vela con el mismo TP y SL (cambian la espera, el recorrido, etc.).
 */
function exitMemo(cache, side, tpPct, stopPct) {
  if (cache.exitCount > EXITS_KEPT) {
    cache.exits.clear();
    cache.exitCount = 0;
  }
  const key = `${side}|${tpPct}|${stopPct}`;
  let m = cache.exits.get(key);
  if (!m) cache.exits.set(key, (m = new Map()));
  return m;
}

/**
 * Velas que tocan la SMA `P`, por lado: índice, velas seguidas sin tocarla antes de esa
 * (`away`) y cuánto se alejó el precio en ese tramo (`run`, fracción). Mismo cálculo y mismo
 * orden de operaciones que la SMA del gráfico. Sin `all` se omiten los toques justo después de
 * otro toque (0 velas, 0%), que solo cuentan con "0 velas" y "0%" a la vez.
 */
function touchList(candles, P, cache, all) {
  const key = all ? -P : P;
  const kept = cache.touches;
  let t = kept.get(key);
  if (t) {
    kept.delete(key); // queda como el más reciente
    kept.set(key, t);
    return t;
  }
  const n = candles.length;
  const s = { idx: [], away: [], run: [] };
  const l = { idx: [], away: [], run: [] };
  let prevSum = 0; // suma de los cierres de las P−1 velas anteriores a la actual
  for (let k = 0; k < P - 1; k++) prevSum += candles[k].close;
  let sAway = 0;
  let sRun = 0;
  let lAway = 0;
  let lRun = 0;
  for (let i = P - 1; i < n; i++) {
    const c = candles[i];
    const sma = (prevSum + c.close) / P; // SMA al cierre de la vela: la que dibuja el gráfico
    if (c.high >= sma) {
      // El máximo llega a la SMA: toque desde abajo
      if (all || sAway > 0) {
        s.idx.push(i);
        s.away.push(sAway);
        s.run.push(sRun);
      }
      sAway = 0;
      sRun = 0;
    } else {
      sAway++;
      const d = 1 - c.low / sma;
      if (d > sRun) sRun = d;
    }
    if (c.low <= sma) {
      // El mínimo baja a la SMA: toque desde arriba
      if (all || lAway > 0) {
        l.idx.push(i);
        l.away.push(lAway);
        l.run.push(lRun);
      }
      lAway = 0;
      lRun = 0;
    } else {
      lAway++;
      const d = c.high / sma - 1;
      if (d > lRun) lRun = d;
    }
    prevSum += c.close - candles[i - P + 1].close;
  }
  const pack = (x) => ({ idx: Int32Array.from(x.idx), away: Int32Array.from(x.away), run: Float64Array.from(x.run) });
  t = { short: pack(s), long: pack(l) };
  kept.set(key, t);
  if (kept.size > TOUCH_LISTS_KEPT) kept.delete(kept.keys().next().value);
  return t;
}

/**
 * Salida de una operación abierta al cierre de la vela `i`: la primera vela posterior que toca el
 * TP o el stop, con los supuestos de arriba (hueco en la apertura, TP y stop en la misma vela =
 * stop). `k` es -1 si sigue abierta al final. `worst` es el precio más en contra hasta la salida
 * (el máximo para un short, el mínimo para un long), incluida la vela de salida.
 */
function findExit(candles, cache, i, short, tp, stop) {
  const n = candles.length;
  const { blockHigh, blockLow, skip } = cache;
  let worst = short ? -Infinity : Infinity;
  let k = i + 1;
  while (k < n) {
    if (skip && (k & (BLOCK - 1)) === 0) {
      const b = k >> BLOCK_BITS;
      const hi = blockHigh[b];
      const lo = blockLow[b];
      // Ninguna vela del bloque llega al TP ni al stop: se salta entero
      if (short ? hi < stop && lo > tp : lo > stop && hi < tp) {
        if (short) {
          if (hi > worst) worst = hi;
        } else if (lo < worst) worst = lo;
        k += BLOCK;
        continue;
      }
    }
    const c = candles[k];
    if (short) {
      if (c.high > worst) worst = c.high;
      if (c.open >= stop) return { k, price: c.open, tp: false, ambiguous: false, worst };
      if (c.open <= tp) return { k, price: c.open, tp: true, ambiguous: false, worst };
      if (c.high >= stop) return { k, price: stop, tp: false, ambiguous: c.low <= tp, worst };
      if (c.low <= tp) return { k, price: tp, tp: true, ambiguous: false, worst };
    } else {
      if (c.low < worst) worst = c.low;
      if (c.open <= stop) return { k, price: c.open, tp: false, ambiguous: false, worst };
      if (c.open >= tp) return { k, price: c.open, tp: true, ambiguous: false, worst };
      if (c.low <= stop) return { k, price: stop, tp: false, ambiguous: c.high >= tp, worst };
      if (c.high >= tp) return { k, price: tp, tp: true, ambiguous: false, worst };
    }
    k++;
  }
  return { k: -1, price: candles[n - 1].close, tp: false, ambiguous: false, worst };
}

export function runBacktest(candles, params, { tradeFrom = -Infinity, allowShort = null, allowLong = null } = {}) {
  const {
    smaPeriod: P,
    minDepthPct,
    noTouchBars: N,
    tpPct,
    cooldownDays = 0,
    leverage = 1,
    feePct = 0,
    sides = 'short',
    positionMode = 'total',
    maxOpen = 1,
    cooldownScope = 'all',
    marginUsd = 1,
  } = params;
  const trades = [];
  if (!candles || P < 2 || candles.length < P) return trades;

  const n = candles.length;
  const cache = engineCache(candles);
  const touches = touchList(candles, P, cache, N <= 0 && minDepthPct <= 0);
  // Margen según el saldo: depende de lo ganado en los meses anteriores. Al abrir en un mes ya se
  // cerraron todas las operaciones que salen en meses anteriores (closeUntil va antes de abrir).
  const growing = marginGrows(params);
  const months = growing ? candleMonths(candles, cache) : null;
  const plan = growing ? marginPlan(params, monthIndex(periodStart(candles, tradeFrom))) : null;
  const depth = minDepthPct / 100;
  const tpMove = tpPct / 100;
  const maxTotal = positionMode === 'total' ? 1 : positionMode === 'perSide' ? 2 : maxOpen;
  const maxPerSide = positionMode === 'multi' ? maxOpen : 1;
  const cooldownSec = cooldownDays * 86_400;
  const lane = (side) => {
    const stop = effectiveStop(params, side);
    return {
      side,
      short: side === 'short',
      stop,
      stopMove: stop.pct / 100,
      exits: exitMemo(cache, side, tpPct, stop.pct),
      allow: side === 'short' ? allowShort : allowLong,
      open: 0, // posiciones abiertas de este lado
      blockedUntil: -Infinity, // fin de la espera tras un stop de este lado
    };
  };
  const shortLane = sides !== 'long' ? lane('short') : null;
  const longLane = sides !== 'short' ? lane('long') : null;
  let blockedAll = -Infinity; // fin de la espera tras un stop, para todos los lados
  let positions = []; // abiertas, en orden de entrada; cada una ya sabe en qué vela sale

  const record = (pos, exitIndex, price, result, ambiguous) => {
    const grossPct =
      (pos.short ? (pos.entryPrice - price) / pos.entryPrice : (price - pos.entryPrice) / pos.entryPrice) * 100;
    const netPct = grossPct - feePct * (1 + price / pos.entryPrice);
    // Con margen aislado, si la pérdida por precio llega al margen la posición se liquida: se
    // pierde el margen entero, más la comisión de entrada, que ya se había pagado aparte.
    const { margin, notional } = pos;
    const liquidated = result === 'LIQ' || (notional * grossPct) / 100 <= -margin;
    const pnlUsd = liquidated ? -margin - (notional * feePct) / 100 : (notional * netPct) / 100;
    return {
      side: pos.lane.side,
      entryTime: pos.entryTime,
      entryPrice: pos.entryPrice,
      exitTime: exitIndex == null ? null : candles[exitIndex].time,
      exitPrice: price,
      result,
      grossPct,
      netPct,
      pnlUsd,
      marginUsd: margin,
      roiPct: (pnlUsd / margin) * 100,
      bars: (exitIndex ?? candles.length - 1) - pos.entryIndex,
      maePct: pos.mae * 100,
      depthPct: pos.depthPct,
      barsAway: pos.barsAway,
      ambiguous,
    };
  };
  // Cierra las posiciones que salen hasta la vela `upTo` (incluida), en el orden en que salen y,
  // si salen en la misma vela, en el de entrada. Tras un stop empieza la espera desde esa vela.
  const closeUntil = (upTo) => {
    while (positions.length) {
      let j = Infinity;
      for (const p of positions) if (p.exitIndex >= 0 && p.exitIndex < j) j = p.exitIndex;
      if (j > upTo) return;
      const keep = [];
      for (const p of positions) {
        if (p.exitIndex !== j) {
          keep.push(p);
          continue;
        }
        const t = record(p, j, p.exitPrice, p.result, p.ambiguous);
        trades.push(t);
        if (plan) plan.add(months[j], t.pnlUsd);
        p.lane.open--;
        if (p.result !== 'TP') {
          const until = candles[j].time + cooldownSec;
          if (cooldownScope === 'side') p.lane.blockedUntil = Math.max(p.lane.blockedUntil, until);
          else blockedAll = Math.max(blockedAll, until);
        }
      }
      positions = keep;
    }
  };

  // ¿Se puede abrir este lado al cierre de la vela i? (ya se sabe que hay señal)
  const canOpen = (ln, i, time) =>
    time >= tradeFrom &&
    (ln.allow === null || ln.allow[i] === 1) &&
    time >= blockedAll &&
    time >= ln.blockedUntil &&
    positions.length < maxTotal &&
    ln.open < maxPerSide;
  const open = (ln, i, c, run, away) => {
    const entryPrice = c.close;
    const tp = entryPrice * (ln.short ? 1 - tpMove : 1 + tpMove);
    const stop = entryPrice * (ln.short ? 1 + ln.stopMove : 1 - ln.stopMove);
    let exit = ln.exits.get(i);
    if (exit === undefined) {
      exit = findExit(candles, cache, i, ln.short, tp, stop);
      ln.exits.set(i, exit);
      cache.exitCount++;
    }
    const margin = plan ? plan.at(months[i]) : marginUsd;
    positions.push({
      lane: ln,
      short: ln.short,
      margin,
      notional: margin * leverage,
      entryIndex: i,
      entryTime: c.time,
      entryPrice,
      // Peor movimiento en contra (fracción), 0 si nunca fue en contra
      mae: Math.max(0, ln.short ? (exit.worst - entryPrice) / entryPrice : (entryPrice - exit.worst) / entryPrice),
      depthPct: (ln.short ? -run : run) * 100,
      barsAway: away,
      exitIndex: exit.k,
      exitPrice: exit.price,
      result: exit.tp ? 'TP' : ln.stop.label,
      ambiguous: exit.ambiguous,
    });
    ln.open++;
  };

  // Señales de cada lado: toques con suficientes velas sin tocar y suficiente recorrido, en orden.
  // En la misma vela, primero el short.
  const sList = shortLane ? touches.short : null;
  const lList = longLane ? touches.long : null;
  const sLen = sList ? sList.idx.length : 0;
  const lLen = lList ? lList.idx.length : 0;
  let ks = 0;
  let kl = 0;
  for (;;) {
    while (ks < sLen && (sList.away[ks] < N || sList.run[ks] < depth)) ks++;
    while (kl < lLen && (lList.away[kl] < N || lList.run[kl] < depth)) kl++;
    const is = ks < sLen ? sList.idx[ks] : n;
    const il = kl < lLen ? lList.idx[kl] : n;
    const i = is < il ? is : il;
    if (i >= n) break;
    const c = candles[i];
    closeUntil(i); // lo que sale durante esta vela libera cupo antes de la entrada a su cierre
    if (is === i) {
      if (canOpen(shortLane, i, c.time)) open(shortLane, i, c, sList.run[ks], sList.away[ks]);
      ks++;
    }
    if (il === i) {
      if (canOpen(longLane, i, c.time)) open(longLane, i, c, lList.run[kl], lList.away[kl]);
      kl++;
    }
  }
  closeUntil(n);

  for (const pos of positions) trades.push(record(pos, null, candles[n - 1].close, 'open', false));
  return trades;
}

/** Resultado neto de un TP y de un stop de un lado, con la comisión de entrada y salida. */
export function sideEconomics(params, side = 'short') {
  const { tpPct, feePct = 0, marginUsd = 1, leverage = 1 } = params;
  const notional = marginUsd * leverage;
  const stop = effectiveStop(params, side);
  const dir = side === 'short' ? 1 : -1; // la salida del short en TP es más barata que la entrada
  const winUsd = (notional * (tpPct - feePct * (2 - (dir * tpPct) / 100))) / 100;
  const maxLossUsd = marginUsd + (notional * feePct) / 100; // margen + comisión de entrada
  const lossUsd =
    stop.label === 'LIQ'
      ? maxLossUsd
      : Math.min(maxLossUsd, (notional * (stop.pct + feePct * (2 + (dir * stop.pct) / 100))) / 100);
  return { side, stop, winUsd, lossUsd };
}

/**
 * Máximo de posiciones abiertas a la vez (una que sale en una vela no se cruza con la que entra a
 * su cierre). Con `weight` suma ese valor de cada operación en vez de contarlas.
 */
export function maxConcurrent(trades, weight = null) {
  const events = [];
  for (const t of trades) {
    const w = weight ? weight(t) : 1;
    events.push([t.entryTime, w]);
    if (t.exitTime != null) events.push([t.exitTime, -w]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let max = 0;
  for (const [, d] of events) max = Math.max(max, (open += d));
  return max;
}

/** Métricas de las operaciones cerradas, en dólares con el margen de cada operación. */
export function summarize(trades, params) {
  const { marginUsd = 1, leverage = 1, sides = 'short' } = params;
  const closed = trades.filter((t) => t.result !== 'open');
  const openPositions = trades.filter((t) => t.result === 'open');
  const notional = marginUsd * leverage;

  let grossUsd = 0;
  let netUsd = 0;
  let peak = 0;
  let maxDrawdownUsd = 0;
  let winsUsd = 0;
  let lossesUsd = 0;
  let streak = 0;
  let maxStopStreak = 0;
  let bars = 0;
  let maxBars = 0;
  let ambiguous = 0;
  let tp = 0;
  let liq = 0;
  let tpUsd = 0;
  let stopUsd = 0;
  const bySide = Object.fromEntries(
    enabledSides(sides).map((side) => [side, { ...sideEconomics(params, side), trades: 0, tp: 0, stops: 0, netUsd: 0 }]),
  );

  // Las operaciones están en orden de cierre: la curva de ganancias es la realizada
  for (const t of closed) {
    const s = bySide[t.side];
    s.trades++;
    s.netUsd += t.pnlUsd;
    if (t.result === 'TP') s.tp++;
    else s.stops++;
    if (t.result === 'TP') tp++;
    if (t.result === 'LIQ') liq++;
    if (t.result === 'TP') tpUsd += t.pnlUsd;
    else stopUsd += t.pnlUsd;
    const margin = t.marginUsd ?? marginUsd;
    grossUsd += t.result === 'LIQ' ? -margin : (margin * leverage * t.grossPct) / 100;
    netUsd += t.pnlUsd;
    peak = Math.max(peak, netUsd);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - netUsd);
    if (t.pnlUsd > 0) winsUsd += t.pnlUsd;
    else lossesUsd -= t.pnlUsd;
    streak = t.result === 'TP' ? 0 : streak + 1;
    maxStopStreak = Math.max(maxStopStreak, streak);
    bars += t.bars;
    maxBars = Math.max(maxBars, t.bars);
    if (t.ambiguous) ambiguous++;
  }

  // % de acierto necesario para no perder, con la mezcla de lados que hubo (o en partes
  // iguales si no hubo operaciones)
  const sideList = Object.values(bySide);
  const n = closed.length;
  let lossW = 0;
  let totalW = 0;
  for (const s of sideList) {
    const w = n ? s.trades / n : 1 / sideList.length; // con un solo lado, w = 1 exacto
    lossW += w * s.lossUsd;
    totalW += w * (s.winUsd + s.lossUsd);
  }
  const first = sideList[0];
  const concurrent = Math.max(1, maxConcurrent(trades));
  // Lo mínimo para seguir operando tras la peor racha: el margen de las posiciones que llegaron a
  // estar abiertas a la vez más la peor caída acumulada. Con margen creciente, el mayor margen
  // sumado que hubo abierto a la vez.
  const openMarginUsd = marginGrows(params)
    ? Math.max(marginUsd, maxConcurrent(trades, (t) => t.marginUsd ?? marginUsd))
    : marginUsd * concurrent;
  const capitalUsd = openMarginUsd + maxDrawdownUsd;

  return {
    trades: n,
    tp,
    stops: n - tp,
    liq,
    openPositions,
    bySide,
    notionalUsd: notional,
    stop: first.stop,
    winUsd: first.winUsd,
    lossUsd: first.lossUsd,
    winRate: n ? (tp / n) * 100 : null,
    breakEven: (lossW / totalW) * 100,
    grossUsd,
    netUsd,
    tpUsd,
    stopUsd,
    expectancyUsd: n ? netUsd / n : null,
    profitFactor: lossesUsd > 0 ? winsUsd / lossesUsd : null,
    maxDrawdownUsd,
    maxConcurrent: concurrent,
    openMarginUsd,
    capitalUsd,
    returnOnCapitalPct: (netUsd / capitalUsd) * 100,
    maxStopStreak,
    avgBars: n ? bars / n : null,
    maxBars,
    ambiguous,
  };
}
