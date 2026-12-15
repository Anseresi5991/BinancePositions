import { liquidationPct } from './backtest.js';

/**
 * Cálculos de órdenes de futuros sin red: cantidad según margen y apalancamiento, redondeo a los
 * pasos de Binance y precios de TP/SL. Los usa el panel (vista previa) y el servidor local (que
 * vuelve a validar con el precio del momento antes de enviar).
 */
export const SYMBOL = 'BTCUSDC';
export const FUTURES_ENVS = { demo: 'Demo (dinero ficticio)', live: 'REAL' };

/** Decimales de un paso de Binance ("0.001" → 3, "0.1" → 1, "1" → 0). */
export function stepDecimals(step) {
  const s = String(step);
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : Math.max(0, s.replace(/0+$/, '').length - dot - 1);
}

const fix = (n, step) => (n * Number(step)).toFixed(stepDecimals(step));
/** Mayor múltiplo de `step` que no pasa de `value`, como texto (así se envía a Binance). */
export const floorToStep = (value, step) => fix(Math.floor(value / Number(step) + 1e-9), step);
/** Menor múltiplo de `step` que no queda por debajo de `value`. */
export const ceilToStep = (value, step) => fix(Math.ceil(value / Number(step) - 1e-9), step);
/** Múltiplo de `step` más cercano. */
export const roundToStep = (value, step) => fix(Math.round(value / Number(step)), step);
/** ¿`value` es múltiplo exacto de `step`? */
export const isMultiple = (value, step) => Math.abs(value / Number(step) - Math.round(value / Number(step))) < 1e-6;

/** Filtros de un símbolo de /fapi/v1/exchangeInfo, con los nombres que usa la app. */
export function parseFilters(symbolInfo) {
  const f = Object.fromEntries(symbolInfo.filters.map((x) => [x.filterType, x]));
  const lot = f.LOT_SIZE;
  const market = f.MARKET_LOT_SIZE ?? lot;
  return {
    symbol: symbolInfo.symbol,
    marginAsset: symbolInfo.marginAsset,
    tickSize: f.PRICE_FILTER.tickSize,
    stepSize: market.stepSize,
    minQty: Number(market.minQty),
    maxQty: Number(market.maxQty),
    minNotional: Number(f.MIN_NOTIONAL?.notional ?? 0),
  };
}

/** Lados de Binance para abrir y cerrar un long o un short. */
export function orderSides(side) {
  const long = side === 'long';
  return { open: long ? 'BUY' : 'SELL', close: long ? 'SELL' : 'BUY', positionSide: long ? 'LONG' : 'SHORT' };
}

/** Cantidad mínima que acepta Binance a este precio (mínimo de BTC y mínimo en dólares). */
export function minQuantity(filters, price) {
  return Math.max(filters.minQty, Number(ceilToStep(filters.minNotional / price, filters.stepSize)));
}

/**
 * Orden a mercado para usar `marginUsd` de margen con `leverage`: la cantidad se redondea hacia
 * abajo al paso de Binance, así que el margen real queda igual o un poco por debajo.
 * `errors` impide enviarla; `warnings` solo avisa.
 */
export function planOrder({ side, marginUsd, leverage, slPct, price, filters, availableUsd, feePct = 0.05, maxMarginUsd }) {
  const errors = [];
  const warnings = [];
  const qty = floorToStep((marginUsd * leverage) / price, filters.stepSize);
  const qtyNum = Number(qty);
  const notional = qtyNum * price;
  const margin = notional / leverage;
  const feeUsd = (notional * feePct) / 100;
  const minQty = minQuantity(filters, price);
  const minMargin = (minQty * price) / leverage;
  if (qtyNum < minQty) {
    errors.push(
      `Binance pide al menos ${minQty} BTC por orden (mín. ${filters.minNotional} ${filters.marginAsset ?? 'USDC'}): ` +
        `con ${leverage}x el margen debe ser de al menos $${minMargin.toFixed(2)}.`,
    );
  }
  if (qtyNum > filters.maxQty) errors.push(`Binance acepta hasta ${filters.maxQty} BTC por orden a mercado.`);
  if (maxMarginUsd != null && margin > maxMarginUsd) {
    errors.push(`El margen ($${margin.toFixed(2)}) pasa el tope de $${maxMarginUsd} por operación (BINANCE_MAX_MARGIN_USD).`);
  }
  if (availableUsd != null && margin + feeUsd > availableUsd) {
    errors.push(`Saldo disponible insuficiente: hace falta $${(margin + feeUsd).toFixed(2)} y hay $${availableUsd.toFixed(2)}.`);
  }
  const liq = liquidationPct(leverage, side);
  if (slPct > 0 && slPct >= liq) {
    warnings.push(
      `Con ${leverage}x la posición se liquida cerca de ${liq.toFixed(2)}% en contra, antes que el SL de ${slPct}%: ` +
        'si el precio llega ahí se pierde el margen completo y el SL no alcanza a actuar.',
    );
  }
  return { qty, qtyNum, notional, margin, feeUsd, minQty, minMargin, liqPct: liq, errors, warnings };
}

/** Precios de TP y SL a `tpPct` / `slPct` % del precio de entrada (null si el % es 0 o vacío). */
export function protectionPrices({ side, entryPrice, tpPct, slPct, tickSize }) {
  const dir = side === 'long' ? 1 : -1;
  return {
    tp: tpPct > 0 ? roundToStep(entryPrice * (1 + (dir * tpPct) / 100), tickSize) : null,
    sl: slPct > 0 ? roundToStep(entryPrice * (1 - (dir * slPct) / 100), tickSize) : null,
  };
}

/** Lado ('long' / 'short') de una posición de /fapi/v3/positionRisk. */
export function positionSideOf(p) {
  if (p.positionSide === 'LONG') return 'long';
  if (p.positionSide === 'SHORT') return 'short';
  return Number(p.positionAmt) > 0 ? 'long' : 'short';
}
