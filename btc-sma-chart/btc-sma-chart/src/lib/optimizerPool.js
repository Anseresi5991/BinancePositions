import { METRICS, packCandles } from './optimizer.js';

// Combinaciones por mensaje: se ajusta para que cada mensaje lleve ~0,2 s de cálculo (progreso
// fluido sin saturar de mensajes), sea rápida o lenta la combinación
const MIN_CHUNK = 25;
const MAX_CHUNK = 50_000;
const TARGET_MS = 200;
const PROGRESS_EVERY_MS = 100; // avisos de avance a la pantalla, como máximo
// Tramos encargados a la vez por worker: mientras calcula uno ya tiene el siguiente, así no espera
// a que la página (que también dibuja el avance) le mande más trabajo
const IN_FLIGHT = 2;

const defaultWorkers = () => Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1));

/**
 * Calcula todas las combinaciones de `grid` en varios Web Workers (para no congelar la página) y
 * va guardando las métricas en `store` (un ResultStore). Cada worker arma los parámetros de su
 * tramo de combinaciones a partir de la grilla, así nunca hay una lista con millones de objetos.
 * Con `signal` se cancela (rechaza con AbortError); lo ya calculado queda en `store`.
 */
export function runOptimization(base, grid, fixed, store, { tradeFrom, onProgress, signal, workers = defaultWorkers() } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Cancelado', 'AbortError'));
      return;
    }
    const total = grid.count;
    if (!total) {
      resolve(store);
      return;
    }
    const packed = packCandles(base);
    const pool = [];
    let next = 0;
    let done = 0;
    let finished = false;
    let lastProgress = 0;

    const finish = (err) => {
      if (finished) return;
      finished = true;
      pool.forEach((w) => w.terminate());
      signal?.removeEventListener('abort', onAbort);
      err ? reject(err) : resolve(store);
    };
    const onAbort = () => finish(new DOMException('Cancelado', 'AbortError'));
    signal?.addEventListener('abort', onAbort);

    const count = Math.min(workers, Math.ceil(total / MIN_CHUNK));
    const feed = (w) => {
      if (next >= total) return;
      // Al final, tramos más chicos para que ningún worker quede solo con mucho por hacer
      const size = Math.max(MIN_CHUNK, Math.min(w.chunk, Math.ceil((total - next) / (count * IN_FLIGHT))));
      const start = next;
      next = Math.min(total, next + size);
      w.postMessage({ type: 'run', start, count: next - start });
    };

    for (let k = 0; k < count; k++) {
      const w = new Worker(new URL('./optimizer.worker.js', import.meta.url), { type: 'module' });
      w.chunk = MIN_CHUNK;
      w.onmessage = ({ data }) => {
        if (finished) return;
        if (data.error) {
          finish(new Error(data.error));
          return;
        }
        const n = data.buf.length / METRICS;
        w.chunk = Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, Math.round((n * TARGET_MS) / Math.max(1, data.ms))));
        feed(w); // primero el trabajo nuevo, después lo demás
        store.put(data.start, data.buf);
        done += n;
        const now = performance.now();
        if (done === total || now - lastProgress >= PROGRESS_EVERY_MS) {
          lastProgress = now;
          onProgress?.(done, total);
        }
        if (done === total) finish();
      };
      w.onerror = (e) => {
        e.preventDefault();
        finish(new Error(e.message || 'Falló el cálculo en segundo plano'));
      };
      w.postMessage({ type: 'init', packed, grid, fixed, tradeFrom });
      pool.push(w);
      for (let q = 0; q < IN_FLIGHT; q++) feed(w);
    }
  });
}
