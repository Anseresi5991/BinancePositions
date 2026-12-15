// Llamadas del panel "Operar" a la API local (/api/futures/*), que firma y envía a Binance.
const HEADERS = { 'Content-Type': 'application/json', 'X-Trading-UI': '1' };

async function call(method, action, body) {
  let res;
  try {
    res = await fetch(`/api/futures/${action}`, { method, headers: HEADERS, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error('Sin conexión con el servidor local (¿está corriendo npm run dev?)');
  }
  const data = await res.json().catch(() => null);
  if (!data) throw new Error('La API local no respondió: abre la app con npm run dev (o npm run preview)');
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

export const getFuturesStatus = () => call('GET', 'status');
export const openFuturesPosition = (params) => call('POST', 'open', params);
export const closeFuturesPosition = (env) => call('POST', 'close', { env });
export const cancelFuturesOrders = (env) => call('POST', 'cancel', { env });
export const protectFuturesPosition = (params) => call('POST', 'protect', params);
// Bot en vivo: `strategy` es 'sma' o 'supertrend' (el estado es el del bot encendido, si hay uno)
export const getBotStatus = (strategy) => call('GET', `bot?strategy=${strategy}`);
export const getBotPreview = (strategy) => call('GET', `bot/preview?strategy=${strategy}`);
export const startBot = (env, strategy) => call('POST', 'bot/start', { env, strategy });
export const stopBot = () => call('POST', 'bot/stop', {});
