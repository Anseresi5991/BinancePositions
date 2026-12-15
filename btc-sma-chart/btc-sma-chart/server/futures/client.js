import { createHmac } from 'node:crypto';
import { parseFilters } from '../../src/lib/futures.js';

/**
 * Cliente REST de Binance Futuros USDⓈ-M. Corre solo en el servidor local: el API secret nunca
 * llega al navegador.
 * - Las peticiones firmadas llevan timestamp, recvWindow y la firma HMAC-SHA256 del query string.
 * - Ajusta el reloj con /fapi/v1/time y, si Binance responde -1021 (hora fuera de recvWindow),
 *   lo vuelve a ajustar y repite una vez: con -1021 la orden no se procesó, repetirla es seguro.
 *   Ningún otro error se reintenta, para no duplicar órdenes.
 */
export const HOSTS = {
  live: 'https://fapi.binance.com',
  demo: 'https://demo-fapi.binance.com',
};

export class BinanceError extends Error {
  constructor(status, code, msg, path) {
    super(msg);
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

export const sign = (query, secret) => createHmac('sha256', secret).update(query).digest('hex');

export function createFuturesClient({ baseUrl, apiKey, apiSecret, fetchImpl = fetch, now = Date.now, recvWindow = 5000 }) {
  let offset = 0;
  let synced = false;
  let filtersCache = null; // { at, bySymbol }

  async function request(method, path, params = {}, isSigned = false) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) qs.append(k, String(v));
    if (isSigned) {
      qs.append('recvWindow', String(recvWindow));
      qs.append('timestamp', String(Math.round(now() + offset)));
      qs.append('signature', sign(qs.toString(), apiSecret));
    }
    const query = qs.toString();
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${path}${query ? `?${query}` : ''}`, {
        method,
        headers: isSigned ? { 'X-MBX-APIKEY': apiKey } : {},
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw new BinanceError(0, null, `Sin respuesta de Binance (${e.name === 'TimeoutError' ? 'tiempo agotado' : e.message})`, path);
    }
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Binance a veces responde HTML (p. ej. un 403 de su firewall)
    }
    if (!res.ok || (body && typeof body.code === 'number' && body.code < 0)) {
      throw new BinanceError(res.status, body?.code ?? null, body?.msg ?? (text.slice(0, 160) || `HTTP ${res.status}`), path);
    }
    return body;
  }

  async function syncTime() {
    const t0 = now();
    const { serverTime } = await request('GET', '/fapi/v1/time');
    offset = serverTime - (t0 + now()) / 2;
    synced = true;
  }

  async function signed(method, path, params) {
    if (!apiKey || !apiSecret) throw new BinanceError(0, null, 'Faltan el API key o el API secret', path);
    if (!synced) await syncTime();
    try {
      return await request(method, path, params, true);
    } catch (e) {
      if (e.code !== -1021) throw e;
      await syncTime();
      return request(method, path, params, true);
    }
  }

  return {
    get timeOffsetMs() {
      return Math.round(offset);
    },
    /** Hora de Binance (ms) según el último ajuste de reloj. */
    serverNow: () => now() + offset,
    syncTime,
    // Públicos
    /** Velas { time (s), open, high, low, close, closeTime (ms) }, la última puede estar en formación. */
    async klines(symbol, interval, limit) {
      const raw = await request('GET', '/fapi/v1/klines', { symbol, interval, limit });
      return raw.map((k) => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], closeTime: k[6] }));
    },
    async filters(symbol) {
      if (!filtersCache || now() - filtersCache.at > 3_600_000) {
        const info = await request('GET', '/fapi/v1/exchangeInfo');
        filtersCache = { at: now(), bySymbol: new Map(info.symbols.map((s) => [s.symbol, s])) };
      }
      const s = filtersCache.bySymbol.get(symbol);
      if (!s) throw new BinanceError(0, null, `${symbol} no está en futuros de este entorno`, '/fapi/v1/exchangeInfo');
      return { ...parseFilters(s), status: s.status };
    },
    premiumIndex: (symbol) => request('GET', '/fapi/v1/premiumIndex', { symbol }),
    // Cuenta
    accountConfig: () => signed('GET', '/fapi/v1/accountConfig'),
    balances: () => signed('GET', '/fapi/v3/balance'),
    positions: (symbol) => signed('GET', '/fapi/v3/positionRisk', { symbol }),
    symbolConfig: (symbol) => signed('GET', '/fapi/v1/symbolConfig', { symbol }),
    openOrders: (symbol) => signed('GET', '/fapi/v1/openOrders', { symbol }),
    async openAlgoOrders(symbol) {
      const r = await signed('GET', '/fapi/v1/openAlgoOrders', { symbol });
      return Array.isArray(r) ? r : (r?.orders ?? r?.rows ?? []);
    },
    // Configuración del símbolo
    setLeverage: (symbol, leverage) => signed('POST', '/fapi/v1/leverage', { symbol, leverage }),
    async setIsolated(symbol) {
      try {
        await signed('POST', '/fapi/v1/marginType', { symbol, marginType: 'ISOLATED' });
        return 'cambiado';
      } catch (e) {
        if (e.code === -4046) return 'ya estaba'; // "No need to change margin type."
        throw e;
      }
    },
    // Órdenes
    newOrder: (params) => signed('POST', '/fapi/v1/order', params),
    // TP / SL: desde dic-2025 Binance solo los acepta como órdenes "algo" (/fapi/v1/algoOrder)
    newAlgoOrder: (params) => signed('POST', '/fapi/v1/algoOrder', { algoType: 'CONDITIONAL', ...params }),
    cancelAllOrders: (symbol) => signed('DELETE', '/fapi/v1/allOpenOrders', { symbol }),
    cancelAllAlgoOrders: (symbol) => signed('DELETE', '/fapi/v1/algoOpenOrders', { symbol }),
  };
}
