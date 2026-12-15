/**
 * Candado único del proceso para enviar órdenes: el panel manual y el bot nunca envían a la vez.
 * Vive en globalThis porque Vite vuelve a cargar los módulos al reiniciarse el servidor.
 */
const KEY = Symbol.for('btc-sma-chart.tradingLock');
const state = (globalThis[KEY] ??= { holder: null });

/** Ejecuta `fn` con el candado, o devuelve { busy } sin ejecutarla si lo tiene otro. */
export async function withTradingLock(holder, fn) {
  if (state.holder) return { busy: state.holder };
  state.holder = holder;
  try {
    return { value: await fn() };
  } finally {
    state.holder = null;
  }
}
