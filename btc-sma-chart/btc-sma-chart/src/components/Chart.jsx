import { useCallback, useEffect, useRef } from 'react';
import { createChart, CrosshairMode, LineStyle, LineType } from 'lightweight-charts';
import { fetchKlines, mergeCandles } from '../api/binance';
import { sma, rsi, projectToBase } from '../lib/indicators';
import { TF_SECONDS, TF_LABEL } from '../lib/timeframes';

// lightweight-charts muestra las horas en UTC; desplazamos a la hora local.
const TZ_SHIFT = -new Date().getTimezoneOffset() * 60;
const toChart = (p) => ({ ...p, time: p.time + TZ_SHIFT });
const volPoint = (c) => ({
  time: c.time + TZ_SHIFT,
  value: c.volume,
  color: c.close >= c.open ? 'rgba(14,203,129,0.35)' : 'rgba(246,70,93,0.35)',
});

const REFRESH_MS = 60_000;
const nextMinute = () => Date.now() + (60_000 - (Date.now() % 60_000)) + 1500;

// Cuántas velas pedir para cubrir el tiempo desde la última que tenemos
const limitSince = (lastTime, tf) =>
  Math.min(1000, Math.ceil((Date.now() / 1000 - lastTime) / TF_SECONDS[tf]) + 2);

// Apariencia común del gráfico de velas y del panel RSI
const BASE_OPTIONS = {
  autoSize: true,
  layout: { background: { color: '#0b0e11' }, textColor: '#b7bdc6', fontSize: 12 },
  grid: {
    vertLines: { color: 'rgba(43,49,57,0.5)' },
    horzLines: { color: 'rgba(43,49,57,0.5)' },
  },
  crosshair: { mode: CrosshairMode.Normal },
  rightPriceScale: { borderColor: '#2b3139' },
};

// El RSI se ve siempre en escala fija 0–100, con niveles de sobrecompra/sobreventa
const RSI_RANGE = () => ({ priceRange: { minValue: 0, maxValue: 100 } });
const RSI_LEVELS = [70, 30];

// Solo tiene sentido pintar indicadores de temporalidad igual o mayor a la del gráfico
const activeFor = (ovs, tf) => ovs.filter((o) => o.enabled && TF_SECONDS[o.tf] >= TF_SECONDS[tf]);

// Crea, actualiza o quita una línea por cada temporalidad activa
function syncLineSeries(chart, lines, active, optionsFor) {
  for (const [tf, series] of lines) {
    if (!active.some((o) => o.tf === tf)) {
      chart.removeSeries(series);
      lines.delete(tf);
    }
  }
  for (const o of active) {
    const opts = optionsFor(o);
    if (lines.has(o.tf)) lines.get(o.tf).applyOptions(opts);
    else lines.set(o.tf, chart.addLineSeries(opts));
  }
}

// setCrosshairPosition lanza una excepción si el gráfico destino aún no tiene datos
function mirrorCrosshair(target, price, time, series) {
  try {
    target.setCrosshairPosition(price, time, series);
  } catch {
    target.clearCrosshairPosition();
  }
}

// Marcas del backtest sobre las velas cargadas. Cada operación se pinta en la vela del gráfico
// que contiene su vela de 5m (las de Binance empiezan en múltiplos de su duración desde 1970).
function tradeMarkers(trades, base, tf) {
  if (!trades?.length || !base.length) return [];
  const step = TF_SECONDS[tf];
  const times = new Set(base.map((c) => c.time));
  const at = (t) => Math.floor(t / step) * step;
  const markers = [];
  for (const t of trades) {
    const short = t.side !== 'long';
    // Entrada del lado de donde vino el toque; TP del lado de la ganancia; stop del de la pérdida
    const up = short ? 'aboveBar' : 'belowBar';
    const down = short ? 'belowBar' : 'aboveBar';
    // La entrada es al cierre de la vela de la estrategia (puede ser más larga que la del gráfico)
    const entry = at(t.entryTime + (t.barSec ?? step) - 1);
    if (times.has(entry)) {
      // Con el combo que abrió, si la estrategia tiene varios (p. ej. "Long C3")
      const text = `${short ? 'Short' : 'Long'}${t.entryLabel ? ` ${t.entryLabel}` : ''}`;
      markers.push(
        short
          ? { time: entry + TZ_SHIFT, position: up, color: '#f0b90b', shape: 'arrowDown', text }
          : { time: entry + TZ_SHIFT, position: up, color: '#4c8dff', shape: 'arrowUp', text }
      );
    }
    if (t.exitTime == null) continue;
    const exit = at(t.exitTime);
    if (!times.has(exit)) continue;
    // Verde si ganó (TP, o un stop móvil o un giro con ganancia); el texto, cómo salió
    const text = t.exitLabel ?? t.result;
    markers.push(
      t.result === 'TP' || t.pnlUsd > 0
        ? { time: exit + TZ_SHIFT, position: down, color: '#0ecb81', shape: short ? 'arrowUp' : 'arrowDown', text }
        : { time: exit + TZ_SHIFT, position: up, color: '#f6465d', shape: 'square', text }
    );
  }
  return markers.sort((a, b) => a.time - b.time);
}

// Líneas del backtest de SuperTrend. Cada vela del gráfico toma el stop vigente al abrir: el del
// último cierre de una vela del SuperTrend, que vale hasta el cierre de la siguiente. Hueco donde la
// tendencia se da vuelta. Solo con tiempos de velas del gráfico: el panel RSI se alinea por índice.
const ST_COLORS = { 1: '#0ecb81', [-1]: '#f6465d' };
function superTrendPoints(layer, base) {
  if (!layer) return [];
  const { points, sec } = layer;
  const out = [];
  let j = -1;
  let prevDir = 0;
  for (const c of base) {
    while (j + 1 < points.length && points[j + 1].time <= c.time) j++;
    const p = points[j];
    const time = c.time + TZ_SHIFT;
    if (!p || c.time >= p.time + sec || (prevDir && p.dir !== prevDir)) {
      if (out.length) out.push({ time });
      prevDir = p && c.time < p.time + sec ? p.dir : 0;
      continue;
    }
    prevDir = p.dir;
    out.push({ time, value: p.value, color: ST_COLORS[p.dir] });
  }
  return out;
}
const ST_LINE = {
  lineType: LineType.WithSteps,
  priceLineVisible: false,
  lastValueVisible: false,
  crosshairMarkerVisible: false,
};

export default function Chart({ symbol, interval, overlays, period, rsiOverlays, rsiPeriod, trades, stOverlay, onStatus }) {
  const containerRef = useRef(null);
  const rsiContainerRef = useRef(null);
  const chartRef = useRef(null);
  const rsiChartRef = useRef(null);
  const candleSeriesRef = useRef(null);
  const volumeSeriesRef = useRef(null);
  const linesRef = useRef(new Map()); // tf -> línea SMA (gráfico de velas)
  const rsiLinesRef = useRef(new Map()); // tf -> línea RSI (panel inferior)
  const rsiLevelsRef = useRef([]); // líneas 70/30 del panel RSI
  const stSeriesRef = useRef(null); // { main, filter }: líneas del backtest de SuperTrend
  const dataRef = useRef({ base: [], htf: {} }); // velas del gráfico y de cada temporalidad
  const cfgRef = useRef({});
  cfgRef.current = { interval, overlays, period, rsiOverlays, rsiPeriod, trades, stOverlay, onStatus };

  const showRsi = activeFor(rsiOverlays, interval).length > 0;

  const renderLines = useCallback(() => {
    const { interval: tf, overlays: smaOvs, period: p, rsiOverlays: rsiOvs, rsiPeriod: rp } =
      cfgRef.current;
    const { base, htf } = dataRef.current;
    if (!base.length) return;

    const draw = (lines, ovs, calc) => {
      for (const o of activeFor(ovs, tf)) {
        const series = lines.get(o.tf);
        if (!series) continue;
        const src = o.tf === tf ? base : htf[o.tf];
        // Mientras esa temporalidad se descarga, la línea queda vacía en lugar de conservar
        // puntos de otra temporalidad del gráfico, que desalinearían los dos paneles.
        series.setData(src ? projectToBase(calc(src), base).map(toChart) : []);
      }
    };
    draw(linesRef.current, smaOvs, (src) => sma(src, p));
    draw(rsiLinesRef.current, rsiOvs, (src) => rsi(src, rp));

    // Los niveles cubren todas las velas: así el panel RSI tiene exactamente los mismos
    // tiempos que el de velas y el rango visible se puede copiar por índice lógico.
    for (const { series, value } of rsiLevelsRef.current) {
      series.setData(base.map((c) => ({ time: c.time + TZ_SHIFT, value })));
    }
  }, []);

  const renderMarkers = useCallback(() => {
    const { interval: tf, trades: list } = cfgRef.current;
    candleSeriesRef.current?.setMarkers(tradeMarkers(list, dataRef.current.base, tf));
  }, []);

  const renderSuperTrend = useCallback(() => {
    const series = stSeriesRef.current;
    if (!series) return;
    const { stOverlay: ov } = cfgRef.current;
    const { base } = dataRef.current;
    for (const key of ['main', 'filter']) {
      series[key].applyOptions({ title: ov?.[key]?.label ?? '' });
      series[key].setData(superTrendPoints(ov?.[key], base));
    }
  }, []);

  // 1) Crear los gráficos una sola vez
  useEffect(() => {
    const chart = createChart(containerRef.current, {
      ...BASE_OPTIONS,
      timeScale: { borderColor: '#2b3139', timeVisible: true, secondsVisible: false },
    });

    const candles = chart.addCandlestickSeries({
      upColor: '#0ecb81',
      downColor: '#f6465d',
      borderVisible: false,
      wickUpColor: '#0ecb81',
      wickDownColor: '#f6465d',
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });

    const volume = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      lastValueVisible: false,
      priceLineVisible: false,
    });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    stSeriesRef.current = {
      main: chart.addLineSeries({ ...ST_LINE, color: ST_COLORS[1], lineWidth: 2, lastValueVisible: true }),
      // El filtro no cambia la escala: el diario puede estar lejos del precio
      filter: chart.addLineSeries({
        ...ST_LINE,
        color: ST_COLORS[1],
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        autoscaleInfoProvider: () => null,
      }),
    };

    // Panel RSI: lightweight-charts v4 no tiene paneles, así que es un segundo gráfico
    // debajo que sigue al de velas. No hace scroll ni zoom propio: manda el de velas.
    const rsiChart = createChart(rsiContainerRef.current, {
      ...BASE_OPTIONS,
      rightPriceScale: { borderColor: '#2b3139', scaleMargins: { top: 0.1, bottom: 0.1 } },
      timeScale: { visible: false },
      handleScroll: false,
      handleScale: false,
    });
    rsiLevelsRef.current = RSI_LEVELS.map((value) => ({
      value,
      series: rsiChart.addLineSeries({
        color: 'rgba(132,142,156,0.6)',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        autoscaleInfoProvider: RSI_RANGE,
      }),
    }));

    const mainTime = chart.timeScale();
    const rsiTime = rsiChart.timeScale();

    // Mismo ancho de eje de precios en los dos gráficos, para que cada valor del RSI quede
    // justo debajo de su vela. Solo crece, así no oscila entre dos anchos.
    let axisWidth = 0;
    const alignPriceAxes = () => {
      const w = Math.max(chart.priceScale('right').width(), rsiChart.priceScale('right').width());
      if (w <= axisWidth) return;
      axisWidth = w;
      chart.priceScale('right').applyOptions({ minimumWidth: w });
      rsiChart.priceScale('right').applyOptions({ minimumWidth: w });
    };

    // El panel RSI copia el rango visible del de velas. También se llama cuando cambia el rango
    // del propio RSI (p. ej. al volver a mostrarse) para devolverlo al del gráfico de velas.
    const followMain = () => {
      const r = mainTime.getVisibleLogicalRange();
      if (!r) return;
      const cur = rsiTime.getVisibleLogicalRange();
      if (!cur || Math.abs(cur.from - r.from) > 0.01 || Math.abs(cur.to - r.to) > 0.01) {
        rsiTime.setVisibleLogicalRange(r);
      }
      alignPriceAxes();
    };
    mainTime.subscribeVisibleLogicalRangeChange(followMain);
    rsiTime.subscribeVisibleLogicalRangeChange(followMain);
    mainTime.subscribeSizeChange(alignPriceAxes);

    // Crosshair en los dos sentidos. Una posición puesta por código no dispara
    // subscribeCrosshairMove en el gráfico destino, así que no hay ciclo.
    chart.subscribeCrosshairMove((param) => {
      const lines = rsiLinesRef.current;
      const series = lines.get(cfgRef.current.interval) ?? lines.values().next().value;
      const point =
        series && param.time !== undefined && param.logical !== undefined
          ? series.dataByIndex(param.logical)
          : null;
      if (point?.value === undefined) rsiChart.clearCrosshairPosition();
      else mirrorCrosshair(rsiChart, point.value, param.time, series);
    });
    rsiChart.subscribeCrosshairMove((param) => {
      const bar =
        param.time !== undefined && param.logical !== undefined
          ? candles.dataByIndex(param.logical)
          : null;
      if (bar?.close === undefined) chart.clearCrosshairPosition();
      else mirrorCrosshair(chart, bar.close, param.time, candles);
    });

    chartRef.current = chart;
    rsiChartRef.current = rsiChart;
    candleSeriesRef.current = candles;
    volumeSeriesRef.current = volume;
    const lines = linesRef.current;
    const rsiLines = rsiLinesRef.current;

    return () => {
      chart.remove();
      rsiChart.remove();
      lines.clear();
      rsiLines.clear();
      rsiLevelsRef.current = [];
      stSeriesRef.current = null;
    };
  }, []);

  // 2) Velas del gráfico: carga inicial + actualización cada minuto
  useEffect(() => {
    let cancelled = false;
    let timeoutId;
    let intervalId;
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const status = (s) => cfgRef.current.onStatus?.(s);

    dataRef.current.base = [];
    candleSeries.setMarkers([]);
    candleSeries.setData([]);
    volumeSeries.setData([]);
    renderSuperTrend(); // sin velas queda vacía; los tiempos deben ser los de las velas nuevas

    const load = async () => {
      status({ loading: true, error: null });
      try {
        const base = await fetchKlines(symbol, interval, 1000);
        if (cancelled) return;
        dataRef.current.base = base;
        candleSeries.setData(base.map(toChart));
        volumeSeries.setData(base.map(volPoint));
        chart.timeScale().setVisibleLogicalRange({ from: base.length - 150, to: base.length + 5 });
        renderLines();
        renderMarkers();
        renderSuperTrend();
        status({ loading: false, lastUpdate: new Date(), lastPrice: base.at(-1)?.close, error: null });
      } catch (e) {
        if (!cancelled) status({ loading: false, error: e.message });
      }
    };

    const refresh = async () => {
      const base = dataRef.current.base;
      if (!base.length) return; // aún cargando
      try {
        const htfTfs = Object.keys(dataRef.current.htf).filter((tf) => tf !== interval);
        const [latest, ...htfLatest] = await Promise.all([
          fetchKlines(symbol, interval, limitSince(base.at(-1).time, interval)),
          ...htfTfs.map((tf) =>
            fetchKlines(symbol, tf, limitSince(dataRef.current.htf[tf].at(-1).time, tf))
          ),
        ]);
        if (cancelled) return;

        const prev = dataRef.current.base;
        const lastTime = prev.at(-1).time;
        const merged = mergeCandles(prev, latest);
        dataRef.current.base = merged;
        if (merged[0].time !== prev[0].time) {
          // mergeCandles recortó velas viejas: se repinta todo para que el gráfico tenga
          // exactamente las velas de dataRef (el panel RSI se alinea por índice lógico).
          candleSeries.setData(merged.map(toChart));
          volumeSeries.setData(merged.map(volPoint));
        } else {
          for (const c of latest) {
            if (c.time >= lastTime) {
              candleSeries.update(toChart(c));
              volumeSeries.update(volPoint(c));
            }
          }
        }
        htfTfs.forEach((tf, i) => {
          dataRef.current.htf[tf] = mergeCandles(dataRef.current.htf[tf], htfLatest[i]);
        });
        renderLines();
        renderMarkers();
        renderSuperTrend();
        status({
          lastUpdate: new Date(),
          lastPrice: dataRef.current.base.at(-1).close,
          nextUpdate: nextMinute(),
          error: null,
        });
      } catch (e) {
        if (!cancelled) status({ error: e.message, nextUpdate: nextMinute() });
      }
    };

    load();
    // Alinea la actualización al cambio de minuto (+1.5s para que Binance ya tenga la vela)
    const first = nextMinute();
    status({ nextUpdate: first });
    timeoutId = setTimeout(() => {
      refresh();
      intervalId = setInterval(refresh, REFRESH_MS);
    }, first - Date.now());

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      clearInterval(intervalId);
    };
  }, [symbol, interval, renderLines, renderMarkers, renderSuperTrend]);

  // 4) Marcas y líneas del backtest
  useEffect(() => {
    renderMarkers();
  }, [trades, renderMarkers]);
  useEffect(() => {
    renderSuperTrend();
  }, [stOverlay, renderSuperTrend]);

  // 3) Líneas SMA y RSI: crear/quitar series y descargar temporalidades que falten
  const overlaysKey = JSON.stringify(overlays);
  const rsiOverlaysKey = JSON.stringify(rsiOverlays);
  useEffect(() => {
    let cancelled = false;
    const { overlays: smaOvs, rsiOverlays: rsiOvs } = cfgRef.current;
    const smaActive = activeFor(smaOvs, interval);
    const rsiActive = activeFor(rsiOvs, interval);
    const lineType = (tf) => (tf === interval ? LineType.Simple : LineType.WithSteps);
    const lineOptions = (o, title) => ({
      color: o.color,
      lineWidth: 2,
      lineType: lineType(o.tf),
      title,
      priceLineVisible: false,
      lastValueVisible: true,
      crosshairMarkerVisible: false,
    });

    syncLineSeries(chartRef.current, linesRef.current, smaActive, (o) =>
      lineOptions(o, `SMA${period} ${TF_LABEL[o.tf]}`)
    );
    syncLineSeries(rsiChartRef.current, rsiLinesRef.current, rsiActive, (o) => ({
      ...lineOptions(o, `RSI${rsiPeriod} ${TF_LABEL[o.tf]}`),
      autoscaleInfoProvider: RSI_RANGE,
    }));

    renderLines();

    const missing = [...new Set([...smaActive, ...rsiActive].map((o) => o.tf))].filter(
      (tf) => tf !== interval && !dataRef.current.htf[tf]
    );

    if (missing.length) {
      Promise.all(missing.map((tf) => fetchKlines(symbol, tf, 1000)))
        .then((res) => {
          if (cancelled) return;
          missing.forEach((tf, i) => (dataRef.current.htf[tf] = res[i]));
          renderLines();
        })
        .catch((e) => !cancelled && cfgRef.current.onStatus?.({ error: e.message }));
    }

    return () => {
      cancelled = true;
    };
  }, [symbol, interval, period, rsiPeriod, overlaysKey, rsiOverlaysKey, renderLines]);

  return (
    <div className="charts">
      <div ref={containerRef} className="chart" />
      <div ref={rsiContainerRef} className="rsi-pane" hidden={!showRsi} />
    </div>
  );
}
