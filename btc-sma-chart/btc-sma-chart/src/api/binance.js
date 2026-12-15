import { TF_SECONDS } from '../lib/timeframes.js';

// Endpoints públicos de Binance (no requieren API key y permiten CORS).
// data-api.binance.vision es el espejo de solo datos de mercado, se usa como respaldo.
const HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];

/**
 * Descarga velas y las devuelve como
 * { time (segundos UTC, apertura), open, high, low, close, volume }
 * Sin rango trae las últimas `limit`; con startTime/endTime (ms) trae las de ese tramo.
 */
export async function fetchKlines(symbol, interval, limit = 1000, { startTime, endTime } = {}) {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  let lastError;

  for (const host of HOSTS) {
    try {
      let url = `${host}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${safeLimit}`;
      if (startTime != null) url += `&startTime=${startTime}`;
      if (endTime != null) url += `&endTime=${endTime}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Binance respondió ${res.status}`);
      const raw = await res.json();
      return raw.map((k) => ({
        time: Math.floor(k[0] / 1000),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      }));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/**
 * Descarga todas las velas entre startMs y endMs en tramos de 1000, con pocas peticiones
 * en paralelo y reintentos. onProgress recibe la fracción descargada (0–1).
 */
export async function fetchKlinesRange(symbol, interval, startMs, endMs, { onProgress, concurrency = 4 } = {}) {
  const chunkMs = TF_SECONDS[interval] * 1000 * 1000;
  const starts = [];
  for (let t = startMs; t < endMs; t += chunkMs) starts.push(t);

  const chunks = new Array(starts.length);
  let next = 0;
  let done = 0;

  const fetchChunk = async (start) => {
    const range = { startTime: start, endTime: Math.min(start + chunkMs - 1, endMs) };
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetchKlines(symbol, interval, 1000, range);
      } catch (err) {
        if (attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  };
  const worker = async () => {
    while (next < starts.length) {
      const k = next++;
      chunks[k] = await fetchChunk(starts[k]);
      onProgress?.(++done / starts.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, starts.length) }, worker));

  const out = [];
  for (const chunk of chunks) {
    for (const c of chunk) if (!out.length || c.time > out.at(-1).time) out.push(c);
  }
  return out;
}

/**
 * Mezcla velas nuevas en el arreglo existente: reemplaza la vela con el mismo
 * tiempo (la vela en formación) y agrega las nuevas al final.
 */
export function mergeCandles(current = [], incoming = []) {
  const result = current.slice();
  for (const c of incoming) {
    const last = result[result.length - 1];
    if (!last || c.time > last.time) {
      result.push(c);
    } else if (c.time === last.time) {
      result[result.length - 1] = c;
    } else {
      const idx = result.findIndex((x) => x.time === c.time);
      if (idx >= 0) result[idx] = c;
    }
  }
  // Limita el tamaño para no crecer indefinidamente
  return result.length > 1500 ? result.slice(result.length - 1500) : result;
}
