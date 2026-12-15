/**
 * Media móvil simple sobre el cierre.
 * Devuelve [{ time, value }] desde la vela número `period`.
 * La última vela (en formación) se incluye con su cierre actual,
 * así la SMA se mueve en vivo igual que en TradingView.
 */
export function sma(candles, period) {
  const out = [];
  if (!candles || candles.length < period) return out;
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].close;
    if (i >= period) sum -= candles[i - period].close;
    if (i >= period - 1) out.push({ time: candles[i].time, value: sum / period });
  }
  return out;
}

/**
 * RSI de Wilder sobre el cierre, igual que ta.rsi de TradingView: subidas y
 * bajadas promediadas con RMA (suavizado de Wilder), sembrado con la media
 * simple de los primeros `period` cambios.
 * Devuelve [{ time, value }] desde la vela índice `period` (hacen falta
 * `period` cambios, o sea period + 1 velas). Igual que la SMA, la vela en
 * formación entra con su cierre actual.
 *
 * Como el RMA arrastra toda la historia, los primeros valores pueden diferir
 * un poco de TradingView (que tiene más velas atrás); con periodo 14 la
 * diferencia es despreciable a partir de ~100 velas.
 */
export function rsi(candles, period) {
  const out = [];
  if (!candles || candles.length <= period) return out;
  let gainSum = 0;
  let lossSum = 0;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < candles.length; i++) {
    const change = candles[i].close - candles[i - 1].close;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (i < period) {
      gainSum += gain;
      lossSum += loss;
      continue;
    }
    if (i === period) {
      avgGain = (gainSum + gain) / period;
      avgLoss = (lossSum + loss) / period;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    const value =
      avgLoss === 0 ? 100 : avgGain === 0 ? 0 : 100 - 100 / (1 + avgGain / avgLoss);
    out.push({ time: candles[i].time, value });
  }
  return out;
}

/**
 * Proyecta una serie de una temporalidad mayor (ej. SMA de 1H) sobre las velas
 * del gráfico (ej. 5m). Cada vela de 5m toma el valor de la vela de 1H que la
 * contiene, por eso la línea se ve "en escalones".
 */
export function projectToBase(htfSeries, baseCandles) {
  const out = [];
  let j = -1;
  for (const c of baseCandles) {
    while (j + 1 < htfSeries.length && htfSeries[j + 1].time <= c.time) j++;
    if (j >= 0) out.push({ time: c.time, value: htfSeries[j].value });
  }
  return out;
}
