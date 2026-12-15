import { useState } from 'react';
import { SIDE_OPTIONS, describeSizing, marginGrows } from '../lib/backtest';
import { DAYS_FIELD, MONEY_FIELDS, formFrom, parseFields } from '../lib/form';
import { periodStats } from '../lib/periods';
import {
  EXIT_MODES,
  FILTER_OPTIONS,
  ST_TFS,
  SUPERTREND_DEFAULTS,
  runSuperTrend,
  summarizeSuperTrend,
  superTrendOverlay,
  superTrendWarmup,
  usesFilter,
} from '../lib/supertrend';
import { TF_SECONDS } from '../lib/timeframes';
import FormField from './FormField';
import PeriodTables from './PeriodTables';
import { LiquidationText, PositionSize, ResizeNote, StrategySummary, StrategyTrades } from './StrategyParts';

const BASE_SEC = TF_SECONDS['5m']; // las salidas se revisan en velas de 5m
const TF_NAME = { '1h': 'de 1h', '4h': 'de 4h', '1d': 'diario' };
const EXIT_NAME = { SL: 'Stop en la línea', FLIP: 'Giro del SuperTrend', TP: 'TP', LIQ: 'Liquidación' };

const FIELDS = [
  { key: 'sides', label: 'Operar', options: SIDE_OPTIONS },
  { key: 'stTf', label: 'Temporalidad del SuperTrend', options: ST_TFS.map((tf) => ({ value: tf, label: tf })) },
  {
    key: 'stPeriod',
    label: 'Periodo del ATR',
    title: 'Velas del rango medio (ATR, promediado como RMA, igual que TradingView)',
    min: 2,
    max: 200,
    integer: true,
  },
  {
    key: 'stMult',
    label: 'Multiplicador del ATR',
    title: 'Distancia de la línea al precio medio de la vela, en ATRs',
    min: 0.5,
    max: 10,
    step: 0.5,
  },
  {
    key: 'filterTf',
    label: 'Filtro de tendencia',
    title:
      'Solo abre a favor del SuperTrend de una temporalidad mayor, mirando su última vela ya cerrada. Tiene que ser mayor que la del SuperTrend.',
    options: FILTER_OPTIONS,
  },
  { key: 'filterPeriod', label: 'Periodo ATR del filtro', min: 2, max: 200, integer: true, enabledIf: usesFilter },
  { key: 'filterMult', label: 'Multiplicador del filtro', min: 0.5, max: 10, step: 0.5, enabledIf: usesFilter },
  {
    key: 'exitMode',
    label: 'Salida',
    title:
      'Stop en la línea: sale cuando el precio toca la línea del SuperTrend, que se acerca al precio al cierre de cada vela. Al darse vuelta: sale al cierre de la vela en que cambia la tendencia, sin stop en el medio (solo la liquidación).',
    options: EXIT_MODES,
  },
  { key: 'tpPct', label: 'TP (% del precio; 0 = sin TP)', min: 0, max: 100, step: 0.5 },
  ...MONEY_FIELDS,
  DAYS_FIELD,
];
const DEFAULTS = { ...SUPERTREND_DEFAULTS, days: 1095 };
const DEFAULT_FORM = formFrom(FIELDS, DEFAULTS);
const parseForm = (form) => parseFields(form, FIELDS, DEFAULTS);

// Con un stop que se mueve no hay "TP": acierto = operación con ganancia neta
const isWin = (t) => t.pnlUsd > 0;
const winLossTitle = (p) => `${p.tp} con ganancia · ${p.stops} con pérdida`;

// Las reglas en palabras, con los valores del formulario
function RuleText({ f }) {
  const st = `SuperTrend(${f.stPeriod}, ${f.stMult}) ${TF_NAME[f.stTf]}`;
  const bar = `la vela de ${f.stTf}`;
  const entry =
    f.sides === 'long'
      ? `Long al cierre de ${bar} en que el ${st} pasa a alcista.`
      : f.sides === 'short'
        ? `Short al cierre de ${bar} en que el ${st} pasa a bajista.`
        : `Long al cierre de ${bar} en que el ${st} pasa a alcista; short cuando pasa a bajista.`;
  const filter = usesFilter(f)
    ? ` Solo si el SuperTrend(${f.filterPeriod}, ${f.filterMult}) ${TF_NAME[f.filterTf]}, en su última vela cerrada, apunta al mismo lado.`
    : f.filterTf !== 'none'
      ? ` (El filtro ${TF_NAME[f.filterTf]} no se usa: tiene que ser de una temporalidad mayor que ${f.stTf}.)`
      : ' Sin filtro de tendencia.';
  const exit =
    f.exitMode === 'line'
      ? ' Sale cuando el precio toca la línea del SuperTrend (al cierre de cada vela se acerca al precio, nunca se aleja) o al cierre de la vela en que se da vuelta.'
      : ' Sale al cierre de la vela en que el SuperTrend se da vuelta, sin stop en el medio (solo la liquidación).';
  const tp = Number(f.tpPct) > 0 ? ` TP a ${f.tpPct}% del precio.` : ' Sin TP: la ganancia corre.';
  return (
    <p className="muted bt-rule">
      {entry}
      {filter}
      {exit}
      {tp} Una operación a la vez.
    </p>
  );
}

// Qué significa la configuración actual en dinero, antes de ejecutar
function PositionInfo({ form }) {
  const { params } = parseForm(form);
  if (!params) return null;
  const { leverage, tpPct, exitMode } = params;
  return (
    <p className="bt-position">
      <PositionSize params={params} />{' '}
      {tpPct > 0 && (
        <>
          TP {tpPct}% del precio = <span className="pos">+{(tpPct * leverage).toFixed(1)}% del margen</span>.{' '}
        </>
      )}
      <LiquidationText params={params} />
      {exitMode === 'line' ? (
        <>
          : si la línea del SuperTrend queda más lejos, manda la liquidación y{' '}
          <span className="neg">se pierde el margen completo</span> (más la comisión de entrada).
        </>
      ) : (
        <>
          : sin stop en el medio, un movimiento así en contra antes del giro{' '}
          <span className="neg">se lleva el margen completo</span>.
        </>
      )}
      <ResizeNote params={params} />
    </p>
  );
}

/**
 * Backtest de SuperTrend con filtro de una temporalidad mayor (ver lib/supertrend.js). Usa las
 * mismas velas de 5m que el backtest de la SMA (`loadCandles`). `onResult(trades, overlay)`: las
 * operaciones y las líneas para el gráfico.
 */
export default function SuperTrendBacktest({ hidden, loadCandles, onResult }) {
  const [form, setForm] = useState(DEFAULT_FORM);
  const [state, setState] = useState({ phase: 'idle' });
  const running = state.phase === 'running';

  const run = async (forceDownload = false) => {
    const { params, error } = parseForm(form);
    if (error) {
      setState((s) => ({ ...s, error }));
      return;
    }
    setState((s) => ({ ...s, phase: 'running', progress: null, error: null }));
    let data;
    try {
      data = await loadCandles(
        params.days,
        superTrendWarmup(params),
        (progress) => setState((s) => ({ ...s, progress })),
        forceDownload,
      );
    } catch (e) {
      setState((s) => ({ ...s, phase: 'idle', error: e.message }));
      return;
    }
    const r = runSuperTrend(data.candles, params, { tradeFrom: data.tradeFrom });
    const inWindow = r.bars.filter((b) => b.time >= data.tradeFrom);
    if (inWindow.length < 2) {
      setState((s) => ({ ...s, phase: 'idle', error: `No hay suficientes velas de ${params.stTf}` }));
      return;
    }
    const from = inWindow[0].time;
    const to = data.candles.at(-1).time + BASE_SEC; // las salidas llegan hasta la última vela de 5m
    setState({
      phase: 'idle',
      error: null,
      result: {
        params,
        trades: r.trades,
        summary: summarizeSuperTrend(r.trades, params),
        periods: periodStats(r.trades, params, { from, to, isWin }),
        from,
        to,
        count: inWindow.length,
        startsLate: data.startsLate,
        dataStart: data.dataStart,
      },
    });
    // El gráfico necesita la duración de la vela del SuperTrend para ubicar las entradas
    onResult(
      r.trades.map((t) => ({ ...t, barSec: r.barSec })),
      superTrendOverlay(r),
    );
  };

  const result = state.result;
  return (
    <div hidden={hidden}>
      <RuleText f={form} />

      <div className="bt-form">
        {FIELDS.map((field) => (
          <FormField
            key={field.key}
            field={field}
            value={form[field.key]}
            disabled={field.enabledIf ? !field.enabledIf(form) : false}
            onChange={(value) => setForm((v) => ({ ...v, [field.key]: value }))}
          />
        ))}
      </div>

      <PositionInfo form={form} />

      <div className="bt-actions">
        <button className="bt-run" onClick={() => run()} disabled={running}>
          {running ? (state.progress == null ? 'Calculando…' : 'Descargando…') : 'Ejecutar'}
        </button>
        {result && !running && (
          <button className="bt-link" onClick={() => run(true)}>
            Volver a descargar datos
          </button>
        )}
      </div>

      {running && state.progress != null && (
        <div className="bt-progress">
          <div style={{ width: `${Math.round(state.progress * 100)}%` }} />
          <span>
            Velas de 5m de {form.days} días… {Math.round(state.progress * 100)}%
          </span>
        </div>
      )}
      {state.error && <p className="error">Error: {state.error}</p>}

      {result && (
        <>
          <StrategySummary
            result={result}
            barLabel={`velas de ${result.params.stTf}`}
            barSec={TF_SECONDS[result.params.stTf]}
            exitNames={EXIT_NAME}
            lateNote="al principio el ATR del SuperTrend se calcula con pocas velas."
            winTitle="Operaciones con ganancia neta. Con un stop que sigue al precio se gana pocas veces pero más de lo que se pierde"
            stopTitle="Distancia de la línea del SuperTrend al precio de entrada, al abrir"
          />
          <PeriodTables
            periods={result.periods}
            params={result.params}
            countTitle={winLossTitle}
            countHint="cuántas ganaron y perdieron"
          />
          <h3 className="bt-subhead">Operaciones</h3>
          <p className="muted bt-note">
            Margen: {describeSizing(result.params)}. En el gráfico: la línea del SuperTrend (continua) y la del filtro
            (punteada), verdes si la tendencia es alcista y rojas si es bajista, con las operaciones que caen dentro de
            las velas cargadas. El bot en vivo no opera esta estrategia: solo la de la SMA.
          </p>
          <StrategyTrades
            trades={result.trades}
            showMargin={marginGrows(result.params)}
            entryTitle="Hora de apertura de la vela en que el SuperTrend se dio vuelta; la entrada es a su cierre"
          />
        </>
      )}
    </div>
  );
}
