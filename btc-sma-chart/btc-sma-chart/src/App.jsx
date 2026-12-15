import { useCallback, useEffect, useState } from 'react';
import Chart from './components/Chart';
import BacktestPanel from './components/BacktestPanel';
import TradingPanel from './components/TradingPanel';
import { TIMEFRAMES, TF_SECONDS, TF_LABEL } from './lib/timeframes';

const SYMBOL = 'BTCUSDC';
const NO_TRADES = [];

const DEFAULT_OVERLAYS = [
  { tf: '1m', color: '#9e9e9e', enabled: false },
  { tf: '5m', color: '#f0b90b', enabled: true },
  { tf: '15m', color: '#00bcd4', enabled: false },
  { tf: '1h', color: '#e040fb', enabled: true },
  { tf: '4h', color: '#ff7043', enabled: false },
  { tf: '1d', color: '#ffffff', enabled: false },
];

// Mismos colores por temporalidad que las SMAs; se ven en el panel inferior
const DEFAULT_RSI_OVERLAYS = DEFAULT_OVERLAYS.map((o) => ({ ...o }));

// Controles de un indicador: periodo + casilla y color por temporalidad
function IndicatorGroup({ name, period, min, max, onPeriod, overlays, setOverlays, interval }) {
  const [periodInput, setPeriodInput] = useState(String(period));

  const onPeriodChange = (v) => {
    setPeriodInput(v);
    const n = parseInt(v, 10);
    if (n >= min && n <= max) onPeriod(n);
  };
  const update = (tf, patch) =>
    setOverlays((ovs) => ovs.map((o) => (o.tf === tf ? { ...o, ...patch } : o)));

  return (
    <div className="group">
      <span className="label">{name}</span>
      <input
        className="period"
        type="number"
        min={min}
        max={max}
        value={periodInput}
        onChange={(e) => onPeriodChange(e.target.value)}
      />
      {overlays.map((o) => {
        const disabled = TF_SECONDS[o.tf] < TF_SECONDS[interval];
        return (
          <label
            key={o.tf}
            className={`overlay ${o.enabled && !disabled ? 'on' : ''} ${disabled ? 'disabled' : ''}`}
            title={disabled ? 'Temporalidad menor que la del gráfico' : `${name} ${period} de ${TF_LABEL[o.tf]}`}
          >
            <input
              type="checkbox"
              checked={o.enabled}
              disabled={disabled}
              onChange={() => update(o.tf, { enabled: !o.enabled })}
            />
            <input
              type="color"
              value={o.color}
              disabled={disabled}
              onChange={(e) => update(o.tf, { color: e.target.value })}
            />
            {TF_LABEL[o.tf]}
          </label>
        );
      })}
    </div>
  );
}

export default function App() {
  const [interval, setInterval_] = useState('5m');
  const [period, setPeriod] = useState(100);
  const [overlays, setOverlays] = useState(DEFAULT_OVERLAYS);
  const [rsiPeriod, setRsiPeriod] = useState(14);
  const [rsiOverlays, setRsiOverlays] = useState(DEFAULT_RSI_OVERLAYS);
  const [showBacktest, setShowBacktest] = useState(false);
  const [showTrading, setShowTrading] = useState(false);
  const [trades, setTrades] = useState(NO_TRADES);
  const [stOverlay, setStOverlay] = useState(null); // líneas del backtest de SuperTrend
  const [status, setStatus] = useState({});
  const [now, setNow] = useState(Date.now());

  const onStatus = useCallback((patch) => setStatus((s) => ({ ...s, ...patch })), []);

  // Reloj para la cuenta regresiva
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const secsLeft = status.nextUpdate ? Math.max(0, Math.round((status.nextUpdate - now) / 1000)) : null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="symbol">
          <span className="pair">BTC/USDC</span>
          <span className="exchange">Binance Spot</span>
        </div>
        <div className="price">
          {status.lastPrice
            ? status.lastPrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
            : '—'}
        </div>
        <div className="status">
          {status.loading && <span>Cargando…</span>}
          {status.error && <span className="error">Error: {status.error}</span>}
          {status.lastUpdate && !status.loading && (
            <span>Actualizado {status.lastUpdate.toLocaleTimeString()}</span>
          )}
          {secsLeft !== null && <span className="muted">· próxima en {secsLeft}s</span>}
        </div>
      </header>

      <div className="toolbar">
        <div className="group">
          <span className="label">Gráfico</span>
          {TIMEFRAMES.map((tf) => (
            <button
              key={tf}
              className={tf === interval ? 'tf active' : 'tf'}
              onClick={() => setInterval_(tf)}
            >
              {TF_LABEL[tf]}
            </button>
          ))}
        </div>

        <IndicatorGroup
          name="SMA"
          period={period}
          min={2}
          max={500}
          onPeriod={setPeriod}
          overlays={overlays}
          setOverlays={setOverlays}
          interval={interval}
        />

        <IndicatorGroup
          name="RSI"
          period={rsiPeriod}
          min={2}
          max={100}
          onPeriod={setRsiPeriod}
          overlays={rsiOverlays}
          setOverlays={setRsiOverlays}
          interval={interval}
        />

        <button
          className={showBacktest ? 'tf active bt-toggle' : 'tf bt-toggle'}
          onClick={() => setShowBacktest((v) => !v)}
        >
          Backtest
        </button>
        <button
          className={showTrading ? 'tf active tr-toggle' : 'tf tr-toggle'}
          onClick={() => setShowTrading((v) => !v)}
        >
          Operar
        </button>
      </div>

      <div className="main">
        <Chart
          symbol={SYMBOL}
          interval={interval}
          overlays={overlays}
          period={period}
          rsiOverlays={rsiOverlays}
          rsiPeriod={rsiPeriod}
          trades={showBacktest ? trades : NO_TRADES}
          stOverlay={showBacktest ? stOverlay : null}
          onStatus={onStatus}
        />
        {/* Se oculta en lugar de desmontarse para conservar los datos descargados y el resultado */}
        <BacktestPanel symbol={SYMBOL} hidden={!showBacktest} onResult={setTrades} onOverlay={setStOverlay} />
        <TradingPanel hidden={!showTrading} />
      </div>
    </div>
  );
}
