import { METRICS, evaluate, paramsAt, unpackCandles, writeMetrics } from './optimizer.js';

// Recibe las velas y la grilla una vez ('init') y luego tramos de combinaciones ('run').
let ctx = null;

self.onmessage = ({ data }) => {
  if (data.type === 'init') {
    ctx = { base: unpackCandles(data.packed), grid: data.grid, fixed: data.fixed, tradeFrom: data.tradeFrom };
    return;
  }
  try {
    const t = performance.now();
    const buf = new Float64Array(data.count * METRICS);
    for (let k = 0; k < data.count; k++) {
      const params = paramsAt(ctx.grid, data.start + k, ctx.fixed);
      writeMetrics(buf, k, evaluate(ctx.base, params, { tradeFrom: ctx.tradeFrom }));
    }
    // `ms`: tiempo de cálculo, para que el reparto ajuste el tamaño de los tramos
    self.postMessage({ start: data.start, buf, ms: performance.now() - t }, [buf.buffer]);
  } catch (e) {
    self.postMessage({ error: e.message || String(e) });
  }
};
