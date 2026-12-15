import {
  SYMBOL,
  isMultiple,
  minQuantity,
  orderSides,
  positionSideOf,
  protectionPrices,
  stepDecimals,
} from '../../src/lib/futures.js';
import { BinanceError } from './client.js';

/**
 * Operaciones del panel sobre BTCUSDC:
 * - status: precio, filtros, saldo, posición y órdenes abiertas;
 * - open: una posición a mercado con margen aislado, su apalancamiento y TP/SL de cierre total;
 * - close: cierra a mercado y cancela los TP/SL que queden;
 * - cancel: cancela todas las órdenes del símbolo;
 * - protect: vuelve a poner TP/SL a la posición abierta.
 * Una posición a la vez (como "una en total" del backtest).
 */

export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Textos para los errores de Binance más comunes
const HINTS = {
  [-1021]: 'el reloj de este equipo está desfasado con el de Binance',
  [-1022]: 'firma inválida: revisa el API secret',
  [-2014]: 'el API key no tiene un formato válido',
  [-2015]: 'API key inválida, sin permiso de futuros, o tu IP no está autorizada en esa key',
  [-2019]: 'margen insuficiente',
  [-2021]: 'el TP/SL se dispararía de inmediato (el precio ya pasó ese nivel)',
  [-2022]: 'orden de solo reducción rechazada (no hay posición que reducir)',
  [-4047]: 'no se puede cambiar a margen aislado con órdenes abiertas',
  [-4048]: 'no se puede cambiar a margen aislado con una posición abierta',
  [-4164]: 'la orden no llega al mínimo en dólares de Binance',
};
export function describeError(e) {
  if (e instanceof BinanceError) {
    const hint = HINTS[e.code];
    return `Binance: ${e.message}${e.code != null ? ` (código ${e.code})` : ''}${hint ? ` — ${hint}` : ''}`;
  }
  return e.message;
}

const num = (v) => (v == null || v === '' ? null : Number(v));
const settled = (r) => (r.status === 'fulfilled' ? { ok: true, value: r.value } : { ok: false, error: describeError(r.reason) });

function cleanPosition(p) {
  return {
    side: positionSideOf(p),
    positionSide: p.positionSide,
    positionAmt: p.positionAmt,
    size: Math.abs(Number(p.positionAmt)),
    entryPrice: num(p.entryPrice),
    breakEvenPrice: num(p.breakEvenPrice),
    markPrice: num(p.markPrice),
    unrealizedPnl: num(p.unRealizedProfit ?? p.unrealizedProfit),
    liquidationPrice: num(p.liquidationPrice),
    margin: num(p.isolatedMargin) || num(p.initialMargin) || num(p.positionInitialMargin),
    notional: num(p.notional),
  };
}
const openPositions = (rows) => (rows ?? []).filter((p) => Number(p.positionAmt) !== 0).map(cleanPosition);

function cleanAlgo(o) {
  return {
    algoId: o.algoId,
    type: o.orderType ?? o.type,
    side: o.side,
    positionSide: o.positionSide,
    triggerPrice: num(o.triggerPrice ?? o.stopPrice),
    closePosition: o.closePosition === true || o.closePosition === 'true',
    status: o.algoStatus ?? o.status,
  };
}
const cleanOrder = (o) => ({
  orderId: o.orderId,
  type: o.type,
  side: o.side,
  price: num(o.price),
  stopPrice: num(o.stopPrice),
  qty: o.origQty,
});

/** Estado operativo de la cuenta para BTCUSDC (lo usa el bot en cada evaluación). */
export async function tradingState(client) {
  const [filters, account, balances, positions, orders, algo] = await Promise.all([
    client.filters(SYMBOL),
    client.accountConfig(),
    client.balances(),
    client.positions(SYMBOL),
    client.openOrders(SYMBOL),
    client.openAlgoOrders(SYMBOL),
  ]);
  const b = balances.find((x) => x.asset === filters.marginAsset);
  return {
    filters,
    canTrade: account.canTrade !== false,
    hedge: account.dualSidePosition === true,
    multiAssets: account.multiAssetsMargin === true,
    wallet: num(b?.balance) ?? 0,
    available: num(b?.availableBalance) ?? 0,
    positions: openPositions(positions),
    orders: orders.map(cleanOrder),
    algo: algo.map(cleanAlgo),
  };
}

/** Todo lo que muestra el panel. Lo público funciona sin API key. */
export async function getStatus(client, cfg) {
  const base = {
    env: cfg.env,
    host: new URL(cfg.baseUrl).host,
    symbol: SYMBOL,
    configured: cfg.configured,
    missing: cfg.missing,
    maxMarginUsd: cfg.maxMarginUsd,
    maxLeverage: cfg.maxLeverage,
  };
  const [filters, market] = (await Promise.allSettled([client.filters(SYMBOL), client.premiumIndex(SYMBOL)])).map(settled);
  base.filters = filters;
  base.market = market.ok
    ? {
        ok: true,
        value: {
          markPrice: num(market.value.markPrice),
          fundingRate: num(market.value.lastFundingRate),
          nextFundingTime: market.value.nextFundingTime,
        },
      }
    : market;
  if (!cfg.configured) return base;

  const [account, balances, positions, config, orders, algo] = (
    await Promise.allSettled([
      client.accountConfig(),
      client.balances(),
      client.positions(SYMBOL),
      client.symbolConfig(SYMBOL),
      client.openOrders(SYMBOL),
      client.openAlgoOrders(SYMBOL),
    ])
  ).map(settled);
  const asset = filters.ok ? filters.value.marginAsset : 'USDC';
  return {
    ...base,
    timeOffsetMs: client.timeOffsetMs,
    account: account.ok
      ? {
          ok: true,
          value: {
            canTrade: account.value.canTrade,
            hedgeMode: account.value.dualSidePosition === true,
            multiAssets: account.value.multiAssetsMargin === true,
          },
        }
      : account,
    balance: balances.ok
      ? (() => {
          const b = balances.value.find((x) => x.asset === asset);
          return {
            ok: true,
            value: {
              asset,
              wallet: num(b?.balance) ?? 0,
              available: num(b?.availableBalance) ?? 0,
              unrealizedPnl: num(b?.crossUnPnl) ?? 0,
            },
          };
        })()
      : balances,
    positions: positions.ok ? { ok: true, value: openPositions(positions.value) } : positions,
    config: config.ok
      ? (() => {
          const c = (Array.isArray(config.value) ? config.value : [config.value]).find((x) => x?.symbol === SYMBOL);
          return { ok: true, value: c ? { marginType: c.marginType, leverage: num(c.leverage) } : null };
        })()
      : config,
    orders: orders.ok ? { ok: true, value: orders.value.map(cleanOrder) } : orders,
    algoOrders: algo.ok ? { ok: true, value: algo.value.map(cleanAlgo) } : algo,
  };
}

function validateOpen(input, cfg) {
  const side = input.side;
  if (side !== 'long' && side !== 'short') throw new UserError('Lado inválido: long o short');
  const leverage = Number(input.leverage);
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > cfg.maxLeverage) {
    throw new UserError(`Apalancamiento inválido: entero de 1 a ${cfg.maxLeverage} (BINANCE_MAX_LEVERAGE)`);
  }
  const tpPct = Number(input.tpPct) || 0;
  const slPct = Number(input.slPct) || 0;
  if (tpPct < 0 || tpPct > 100 || slPct < 0 || slPct > 100) throw new UserError('TP y SL van de 0 a 100%');
  if (typeof input.qty !== 'string' || !/^\d+(\.\d+)?$/.test(input.qty)) throw new UserError('Cantidad inválida');
  return { side, leverage, tpPct, slPct, qty: input.qty };
}

async function ensureFlat(client) {
  const [account, positions, orders, algo] = await Promise.all([
    client.accountConfig(),
    client.positions(SYMBOL),
    client.openOrders(SYMBOL),
    client.openAlgoOrders(SYMBOL),
  ]);
  if (account.canTrade === false) throw new UserError('La cuenta o la API key no tiene permiso para operar futuros', 403);
  if (account.multiAssetsMargin === true) {
    throw new UserError(
      'Tu cuenta de futuros está en modo multi-activos, que solo permite margen cruzado. Desactívalo en Binance ' +
        '(Futuros → Preferencias) para operar con margen aislado.',
      409,
    );
  }
  if (openPositions(positions).length) throw new UserError(`Ya hay una posición abierta en ${SYMBOL}: ciérrala antes de abrir otra.`, 409);
  if (orders.length || algo.length) {
    throw new UserError(`Hay órdenes abiertas de ${SYMBOL} (p. ej. el TP/SL de una posición anterior): cancélalas antes.`, 409);
  }
  return { hedge: account.dualSidePosition === true };
}

/** Pone TP y SL de cierre total (órdenes algo). Devuelve el resultado de cada uno sin lanzar. */
async function placeProtection(client, { side, entryPrice, tpPct, slPct, hedge, tickSize }) {
  const s = orderSides(side);
  const prices = protectionPrices({ side, entryPrice, tpPct, slPct, tickSize });
  const out = {};
  for (const [key, type] of [
    ['tp', 'TAKE_PROFIT_MARKET'],
    ['sl', 'STOP_MARKET'],
  ]) {
    if (prices[key] == null) continue;
    try {
      const r = await client.newAlgoOrder({
        symbol: SYMBOL,
        side: s.close,
        positionSide: hedge ? s.positionSide : undefined,
        type,
        triggerPrice: prices[key],
        closePosition: 'true',
        workingType: 'CONTRACT_PRICE', // último precio negociado, como las velas del backtest
        clientAlgoId: `sma-${key}-${Date.now()}`,
      });
      out[key] = { ok: true, price: Number(prices[key]), algoId: r.algoId };
    } catch (e) {
      out[key] = { ok: false, price: Number(prices[key]), error: describeError(e) };
    }
  }
  return out;
}

export async function openPosition(client, cfg, input) {
  const { side, leverage, tpPct, slPct, qty } = validateOpen(input, cfg);
  const { hedge } = await ensureFlat(client);

  // Validación con el precio del momento: la cantidad es la que confirmó el usuario
  const [filters, market] = await Promise.all([client.filters(SYMBOL), client.premiumIndex(SYMBOL)]);
  const price = Number(market.markPrice);
  const qtyNum = Number(qty);
  if (!isMultiple(qtyNum, filters.stepSize) || stepDecimals(qty) > stepDecimals(filters.stepSize)) {
    throw new UserError(`La cantidad debe ser múltiplo de ${filters.stepSize} BTC`);
  }
  const minQty = minQuantity(filters, price);
  if (qtyNum < minQty) throw new UserError(`Al precio actual el mínimo es ${minQty} BTC`);
  if (qtyNum > filters.maxQty) throw new UserError(`El máximo a mercado es ${filters.maxQty} BTC`);
  const margin = (qtyNum * price) / leverage;
  if (margin > cfg.maxMarginUsd) {
    throw new UserError(`El margen ($${margin.toFixed(2)}) pasa el tope de $${cfg.maxMarginUsd} por operación (BINANCE_MAX_MARGIN_USD)`);
  }

  // Margen aislado y apalancamiento antes de la orden (Binance los guarda por símbolo)
  const marginType = await client.setIsolated(SYMBOL);
  await client.setLeverage(SYMBOL, leverage);

  const s = orderSides(side);
  let order;
  try {
    order = await client.newOrder({
      symbol: SYMBOL,
      side: s.open,
      positionSide: hedge ? s.positionSide : undefined,
      type: 'MARKET',
      quantity: qty,
      newClientOrderId: `sma-open-${Date.now()}`,
      newOrderRespType: 'RESULT',
    });
  } catch (e) {
    if (e instanceof BinanceError && e.status === 0) {
      throw new UserError(`${describeError(e)}. No se sabe si la orden se ejecutó: revisa la posición antes de reintentar.`, 504);
    }
    throw e;
  }

  let entryPrice = Number(order.avgPrice);
  if (!(entryPrice > 0)) {
    const pos = openPositions(await client.positions(SYMBOL)).find((p) => p.side === side);
    entryPrice = pos?.entryPrice ?? price;
  }
  const protection = await placeProtection(client, { side, entryPrice, tpPct, slPct, hedge, tickSize: filters.tickSize });
  return {
    side,
    qty: order.executedQty ?? qty,
    entryPrice,
    orderId: order.orderId,
    status: order.status,
    leverage,
    marginType,
    protection,
  };
}

async function cancelEverything(client) {
  const results = await Promise.allSettled([client.cancelAllAlgoOrders(SYMBOL), client.cancelAllOrders(SYMBOL)]);
  const errors = results.filter((r) => r.status === 'rejected').map((r) => describeError(r.reason));
  return { ok: errors.length === 0, errors };
}

export async function closePosition(client) {
  const [account, positions] = await Promise.all([client.accountConfig(), client.positions(SYMBOL)]);
  const hedge = account.dualSidePosition === true;
  const closed = [];
  for (const p of openPositions(positions)) {
    const s = orderSides(p.side);
    const qty = p.positionAmt.replace('-', '');
    const order = await client.newOrder({
      symbol: SYMBOL,
      side: s.close,
      type: 'MARKET',
      quantity: qty,
      ...(hedge ? { positionSide: s.positionSide } : { reduceOnly: 'true' }),
      newClientOrderId: `sma-close-${Date.now()}`,
      newOrderRespType: 'RESULT',
    });
    closed.push({ side: p.side, qty, exitPrice: num(order.avgPrice), entryPrice: p.entryPrice, orderId: order.orderId });
  }
  // Los TP/SL se cancelan después de cerrar: si el cierre falla, la posición sigue protegida
  const cancelled = await cancelEverything(client);
  return { closed, cancelled };
}

export const cancelOrders = (client) => cancelEverything(client);

export async function protectPosition(client, input) {
  const tpPct = Number(input.tpPct) || 0;
  const slPct = Number(input.slPct) || 0;
  if (!(tpPct > 0 || slPct > 0)) throw new UserError('Indica el TP y/o el SL');
  const [account, positions, filters] = await Promise.all([client.accountConfig(), client.positions(SYMBOL), client.filters(SYMBOL)]);
  const open = openPositions(positions);
  if (!open.length) throw new UserError(`No hay posición abierta en ${SYMBOL}`, 409);
  const p = open[0];
  await client.cancelAllAlgoOrders(SYMBOL);
  const protection = await placeProtection(client, {
    side: p.side,
    entryPrice: p.entryPrice,
    tpPct,
    slPct,
    hedge: account.dualSidePosition === true,
    tickSize: filters.tickSize,
  });
  return { side: p.side, entryPrice: p.entryPrice, protection };
}
