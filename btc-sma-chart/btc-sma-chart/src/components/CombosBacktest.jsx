import { useState } from 'react';
import { SIDE_OPTIONS, describeSizing, enabledSides, liquidationPct, marginGrows } from '../lib/backtest';
import {
  COMBO_FIELDS,
  COMBO_TFS,
  COMBOS_DEFAULTS,
  PINE_COMBOS,
  activeCombos,
  breakEvenWinRate,
  combosWarmup,
  parseCombos,
  runCombos,
  summarizeCombos,
} from '../lib/combos';
import { DAYS_FIELD, MONEY_FIELDS, formFrom, parseFields } from '../lib/form';
import { fmtUsd, tone } from '../lib/format';
import { periodStats } from '../lib/periods';
import { TF_SECONDS } from '../lib/timeframes';
import FormField from './FormField';
import PeriodTables from './PeriodTables';
import { LiquidationText, PositionSize, ResizeNote, StrategySummary, StrategyTrades } from './StrategyParts';

const BASE_SEC = TF_SECONDS['5m']; // las salidas se revisan en velas de 5m
const EXIT_NAME = { TP: 'TP', SL: 'SL', LIQ: 'Liquidación' };

const FIELDS = [
  { key: 'sides', label: 'Operar', options: SIDE_OPTIONS },
  {
    key: 'tf',
    label: 'Temporalidad',
    title: 'Velas de los SuperTrend, el ATR, el RSI y el cuerpo. El script se usaba en 15m.',
    options: COMBO_TFS.map((tf) => ({ value: tf, label: tf })),
  },
  {
    key: 'atrSmaPeriod',
    label: 'Promedio del ATR (velas)',
    title: 'Velas del promedio simple del ATR con que compara el filtro de volatilidad (Vol.)',
    min: 1,
    max: 500,
    integer: true,
  },
  { key: 'rsiPeriod', label: 'Periodo del RSI', min: 2, max: 200, integer: true },
  {
    key: 'skipSunday',
    label: 'Sin señales en domingo (UTC)',
    title: 'Ignora las señales de las velas que abren en domingo, hora UTC',
    check: true,
  },
  ...MONEY_FIELDS,
  DAYS_FIELD,
];
const DEFAULTS = { ...COMBOS_DEFAULTS, days: 1095 };
const comboRows = (combos) =>
  combos.map((c) => ({ on: c.on, ...Object.fromEntries(COMBO_FIELDS.map((f) => [f.key, String(c[f.key])])) }));
const DEFAULT_FORM = { ...formFrom(FIELDS, DEFAULTS), combos: comboRows(PINE_COMBOS) };

function parseForm(form) {
  const { params, error } = parseFields(form, FIELDS, DEFAULTS);
  if (error) return { error };
  const c = parseCombos(form.combos);
  return c.error ? { error: c.error } : { params: { ...params, combos: c.combos } };
}

// Acierto = operación con ganancia neta (igual que el resumen)
const isWin = (t) => t.pnlUsd > 0;
const winLossTitle = (p) => `${p.tp} con ganancia · ${p.stops} con pérdida`;

// Las reglas en palabras, con los valores del formulario
function RuleText({ f }) {
  const opens =
    f.sides === 'long'
      ? 'abre long si pasa a alcista'
      : f.sides === 'short'
        ? 'abre short si pasa a bajista'
        : 'abre long si pasa a alcista o short si pasa a bajista';
  return (
    <>
      <p className="muted bt-rule">
        Al cierre de cada vela de {f.tf}, el primer combo activo cuyo SuperTrend(Per., Mult.) se da vuelta y pasa sus
        filtros {opens}, con el TP y el SL de ese combo. Filtros de cada combo (0 = sin filtro): Vol. (ATR ≤ Vol. × su
        promedio de {f.atrSmaPeriod} velas), RSI({f.rsiPeriod}) (long con RSI ≤ valor; short con RSI ≥ 100 − valor) y
        Cuerpo (cuerpo de la vela ≥ Cuerpo × su rango).
        {f.skipSunday && ' Sin señales en las velas que abren en domingo (UTC).'} Una operación a la vez: mientras está
        abierta no se miran las señales.
      </p>
      <p className="muted bt-rule">
        Basado en el indicador de TradingView «15 Combos Supertrend Multi-Estrategia». A diferencia del script, el TP y
        el SL se revisan en velas de 5m (si una toca los dos, cuenta el SL), la comisión se cobra por lado y el dinero
        es el de una cuenta, como en los otros backtests.
      </p>
    </>
  );
}

// Editor de los combos: una fila por combo; el orden es la prioridad
function ComboEditor({ rows, onChange, onReset }) {
  return (
    <div className="bt-combos">
      <div className="bt-combos-head">
        <span title="Si varios combos dan señal en la misma vela, abre el primero de la lista">
          Combos (el orden es la prioridad)
        </span>
        <button type="button" className="bt-shortcut" onClick={onReset}>
          valores del script
        </button>
      </div>
      <table className="bt-combo-table">
        <thead>
          <tr>
            <th />
            {COMBO_FIELDS.map((f) => (
              <th key={f.key} title={f.title}>
                {f.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className={r.on ? undefined : 'off'}>
              <td>
                <label>
                  <input type="checkbox" checked={r.on} onChange={(e) => onChange(i, 'on', e.target.checked)} />C{i + 1}
                </label>
              </td>
              {COMBO_FIELDS.map((f) => (
                <td key={f.key}>
                  <input
                    type="number"
                    min={f.min}
                    max={f.max}
                    step={f.integer ? 1 : f.step}
                    value={r[f.key]}
                    disabled={!r.on}
                    aria-label={`C${i + 1} ${f.label}`}
                    title={f.title}
                    onChange={(e) => onChange(i, f.key, e.target.value)}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Qué significa la configuración actual en dinero, antes de ejecutar
function PositionInfo({ form }) {
  const { params } = parseForm(form);
  if (!params) return null;
  const { leverage } = params;
  const combos = activeCombos(params.combos);
  const tps = combos.map((c) => c.tpPct);
  const sls = combos.map((c) => c.slPct);
  const range = (list, sign) => {
    const lo = Math.min(...list);
    const hi = Math.max(...list);
    const pct = (v) => `${v}%`;
    const margin = (v) => `${sign}${(v * leverage).toFixed(1)}%`;
    return lo === hi
      ? `${pct(lo)} del precio = ${margin(lo)} del margen`
      : `de ${pct(lo)} a ${pct(hi)} del precio = ${margin(lo)} a ${margin(hi)} del margen`;
  };
  // Un SL queda más lejos que la liquidación desde la menor de las de los lados que opera
  const liq = Math.min(...enabledSides(params.sides).map((side) => liquidationPct(leverage, side)));
  const beyond = combos.filter((c) => c.slPct >= liq);
  return (
    <p className="bt-position">
      <PositionSize params={params} /> TP <span className="pos">{range(tps, '+')}</span>; SL{' '}
      <span className="neg">{range(sls, '−')}</span>. <LiquidationText params={params} />
      {beyond.length > 0 ? (
        <>
          : el SL de {beyond.map((c) => `C${c.n}`).join(', ')} queda más lejos, así que manda la liquidación y{' '}
          <span className="neg">se pierde el margen completo</span>.
        </>
      ) : (
        '.'
      )}
      <ResizeNote params={params} />
    </p>
  );
}

// Resultado de cada combo: cuántas abrió, cuántas ganó y cuánto necesitaba ganar para no perder
function ComboTable({ result }) {
  const { summary, params } = result;
  const combos = activeCombos(params.combos);
  return (
    <div className="bt-table-wrap">
      <table className="bt-trades bt-period-table">
        <thead>
          <tr>
            <th>Combo</th>
            <th>TP / SL</th>
            <th title="Operaciones cerradas que abrió este combo">Ops</th>
            <th title="Operaciones con ganancia neta">Acierto</th>
            <th title="Acierto mínimo para no perder con ese TP y SL, con la comisión de entrada y de salida">Necesita</th>
            <th>Neto</th>
          </tr>
        </thead>
        <tbody>
          {combos.map((c) => {
            const r = summary.byCombo[c.n];
            const winRate = r ? (r.wins / r.trades) * 100 : null;
            const needed = breakEvenWinRate(c.tpPct, c.slPct, params.feePct);
            return (
              <tr key={c.n}>
                <td>C{c.n}</td>
                <td>
                  {c.tpPct}% / {c.slPct}%
                </td>
                <td>{r ? r.trades : 0}</td>
                <td className={winRate != null && needed != null && winRate < needed ? 'neg' : ''}>
                  {winRate == null ? '—' : `${winRate.toFixed(0)}%`}
                </td>
                <td>{needed == null ? 'nunca' : `${needed.toFixed(0)}%`}</td>
                <td className={r ? tone(r.netUsd) : ''}>{r ? fmtUsd(r.netUsd) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Backtest de los 15 combos de SuperTrend del indicador de TradingView (ver lib/combos.js). Usa las
 * mismas velas de 5m que el backtest de la SMA (`loadCandles`). `onResult(trades)`: las operaciones
 * para el gráfico.
 */
export default function CombosBacktest({ hidden, loadCandles, onResult }) {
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
        combosWarmup(params),
        (progress) => setState((s) => ({ ...s, progress })),
        forceDownload,
      );
    } catch (e) {
      setState((s) => ({ ...s, phase: 'idle', error: e.message }));
      return;
    }
    const r = runCombos(data.candles, params, { tradeFrom: data.tradeFrom });
    const inWindow = r.bars.filter((b) => b.time >= data.tradeFrom);
    if (inWindow.length < 2) {
      setState((s) => ({ ...s, phase: 'idle', error: `No hay suficientes velas de ${params.tf}` }));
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
        summary: summarizeCombos(r.trades, params),
        periods: periodStats(r.trades, params, { from, to, isWin }),
        from,
        to,
        count: inWindow.length,
        startsLate: data.startsLate,
        dataStart: data.dataStart,
      },
    });
    // El gráfico necesita la duración de la vela de la señal para ubicar las entradas
    onResult(r.trades.map((t) => ({ ...t, barSec: r.barSec })));
  };

  const setCombo = (i, key, value) =>
    setForm((v) => ({ ...v, combos: v.combos.map((r, j) => (j === i ? { ...r, [key]: value } : r)) }));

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

      <ComboEditor
        rows={form.combos}
        onChange={setCombo}
        onReset={() => setForm((v) => ({ ...v, combos: comboRows(PINE_COMBOS) }))}
      />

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
            barLabel={`velas de ${result.params.tf}`}
            barSec={TF_SECONDS[result.params.tf]}
            exitNames={EXIT_NAME}
            lateNote="al principio los ATR y el RSI se calculan con pocas velas."
            winTitle="Operaciones con ganancia neta (las que llegaron al TP)"
            stopTitle="SL de los combos que abrieron, en % del precio de entrada"
          />
          <h3 className="bt-subhead">Por combo</h3>
          <ComboTable result={result} />
          <PeriodTables
            periods={result.periods}
            params={result.params}
            countTitle={winLossTitle}
            countHint="cuántas ganaron y perdieron"
          />
          <h3 className="bt-subhead">Operaciones</h3>
          <p className="muted bt-note">
            Margen: {describeSizing(result.params)}. En el gráfico se marcan las entradas, con el combo que abrió, y las
            salidas de las operaciones que caen dentro de las velas cargadas. El bot en vivo no opera esta estrategia:
            solo la de la SMA.
          </p>
          <StrategyTrades
            trades={result.trades}
            showMargin={marginGrows(result.params)}
            entryTitle="Hora de apertura de la vela de la señal; la entrada es a su cierre"
          />
        </>
      )}
    </div>
  );
}
