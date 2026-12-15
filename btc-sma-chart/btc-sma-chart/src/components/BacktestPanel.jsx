import { Fragment, useCallback, useMemo, useRef, useState } from 'react';
import { fetchKlinesRange } from '../api/binance';
import {
  COOLDOWN_SCOPES,
  MAINTENANCE_MARGIN_PCT,
  POSITION_MODES,
  SIDE_OPTIONS,
  describeSizing,
  effectiveStop,
  enabledSides,
  hasAccount,
  marginGrows,
  summarize,
} from '../lib/backtest';
import { DAYS_FIELD, HISTORY_START, MONEY_FIELDS, formFrom, parseFields } from '../lib/form';
import { fmtBars, fmtDate, fmtDay, fmtPct, fmtPrice, fmtUsd, fmtUsdShort, monthLabel, SIDE_NAME, tone } from '../lib/format';
import { RULE_FIELDS as OPT_RULES, SETUP_FIELDS as OPT_SETUP, relevantSetupKeys } from '../lib/optimizer';
import { periodStats } from '../lib/periods';
import { BASE_TF, DEFAULT_STRATEGY, MAIN_TFS, TREND_FILTERS, activeFilters, runStrategy, warmupSeconds } from '../lib/strategy';
import { TF_SECONDS } from '../lib/timeframes';
import FormField from './FormField';
import OptimizerDialog from './OptimizerDialog';
import PeriodTables from './PeriodTables';
import CombosBacktest from './CombosBacktest';
import SuperTrendBacktest from './SuperTrendBacktest';

// Se descargan siempre velas de 5m (sea cual sea la temporalidad del gráfico) y se agrupan en la
// temporalidad principal de la estrategia
const BASE_SEC = TF_SECONDS[BASE_TF];
const anyFilter = (form) => activeFilters(form).length > 0;

// `enabledIf`: el campo solo aplica (y se valida) con esa configuración; si no, vale lo de fábrica
const FIELDS = [
  { key: 'sides', label: 'Operar', options: SIDE_OPTIONS },
  { key: 'positionMode', label: 'Posiciones abiertas', options: POSITION_MODES },
  {
    key: 'maxOpen',
    label: 'Máx. abiertas a la vez',
    min: 1,
    max: 100,
    integer: true,
    enabledIf: (form) => form.positionMode === 'multi',
  },
  {
    key: 'cooldownScope',
    label: 'La espera tras un SL bloquea',
    options: COOLDOWN_SCOPES,
    enabledIf: (form) => form.sides === 'both',
  },
  { key: 'mainTf', label: 'Temporalidad principal', options: MAIN_TFS.map((tf) => ({ value: tf, label: tf })) },
  { key: 'trendSmaPeriod', label: 'SMA de los filtros', min: 2, max: 500, integer: true, enabledIf: anyFilter },
  ...TREND_FILTERS.map((f) => ({
    key: f.key,
    label: f.tf,
    check: true,
    enabledIf: (form) => TF_SECONDS[f.tf] > TF_SECONDS[form.mainTf],
  })),
  { key: 'smaPeriod', label: 'Periodo SMA', min: 2, max: 1000, integer: true },
  { key: 'minDepthPct', label: 'Recorrido mínimo desde la SMA (%)', min: 0, max: 50, step: 0.1 },
  { key: 'noTouchBars', label: 'Velas previas sin tocar la SMA', min: 0, max: 5000, integer: true },
  { key: 'cooldownDays', label: 'Espera tras un SL (días)', min: 0, max: 365, step: 0.5 },
  { key: 'tpPct', label: 'TP (% del precio)', min: 0.01, max: 100, step: 0.1 },
  { key: 'slPct', label: 'SL (% del precio)', min: 0.01, max: 100, step: 0.1 },
  ...MONEY_FIELDS,
  DAYS_FIELD,
];
const DEFAULTS = { ...DEFAULT_STRATEGY, days: 1095 };
const DEFAULT_FORM = formFrom(FIELDS, DEFAULTS);
// Lo que el optimizador no combina: lo toma tal cual del formulario
const OPTIMIZED = new Set([...OPT_RULES, ...OPT_SETUP].map((f) => f.key));
const FIXED_FIELDS = FIELDS.filter((f) => !OPTIMIZED.has(f.key));

const parseForm = (form, fields = FIELDS) => parseFields(form, fields, DEFAULTS);

// Las reglas en palabras, con los valores del formulario
function RuleText({ f }) {
  const sma = `SMA${f.smaPeriod} de ${f.mainTf}`;
  const entry =
    f.sides === 'short'
      ? `Short al cierre de la vela que toca la ${sma} desde abajo, si desde su último toque el precio llegó a estar al menos ${f.minDepthPct}% por debajo y lleva ${f.noTouchBars} velas sin tocarla.`
      : f.sides === 'long'
        ? `Long al cierre de la vela que toca la ${sma} desde arriba, si desde su último toque el precio llegó a estar al menos ${f.minDepthPct}% por encima y lleva ${f.noTouchBars} velas sin tocarla.`
        : `Short al cierre de la vela que toca la ${sma} desde abajo y long al cierre de la que la toca desde arriba, si desde su último toque el precio llegó a alejarse al menos ${f.minDepthPct}% (por debajo para el short, por encima para el long) y lleva ${f.noTouchBars} velas sin tocarla.`;
  const positions =
    f.positionMode === 'total'
      ? 'Una operación abierta a la vez'
      : f.positionMode === 'perSide'
        ? 'Una operación abierta por lado'
        : `Hasta ${f.maxOpen} operaciones abiertas a la vez`;
  const scope =
    f.sides !== 'both' ? '' : f.cooldownScope === 'side' ? ' para volver a abrir en ese lado' : ' sin abrir en ningún lado';
  const filters = activeFilters(f).map((x) => x.tf);
  const list = filters.length > 1 ? `${filters.slice(0, -1).join(', ')} y ${filters.at(-1)}` : filters[0];
  const trend = !filters.length
    ? ''
    : f.sides === 'short'
      ? ` Solo si el precio está por debajo de la SMA${f.trendSmaPeriod} de ${list}.`
      : f.sides === 'long'
        ? ` Solo si el precio está por encima de la SMA${f.trendSmaPeriod} de ${list}.`
        : ` Short solo bajo la SMA${f.trendSmaPeriod} de ${list}; long solo sobre ella.`;
  return (
    <p className="muted bt-rule">
      {entry}
      {trend} {positions}; tras un SL se esperan {f.cooldownDays} días{scope}.
    </p>
  );
}

// Qué significa la configuración actual en dinero, antes de ejecutar
function PositionInfo({ form }) {
  const { params } = parseForm(form);
  if (!params) return null;
  const { marginUsd, marginPct, capitalUsd, depositUsd, resizeEvery, leverage, tpPct, slPct } = params;
  const growing = marginGrows(params);
  const perTrade = resizeEvery !== 'month';
  const firstMargin = growing ? Math.max(marginUsd, (marginPct / 100) * capitalUsd) : marginUsd;
  const sides = enabledSides(params.sides);
  const stops = sides.map((side) => ({ side, ...effectiveStop(params, side) }));
  const liq = stops.filter((s) => s.label === 'LIQ');
  const sign = (side) => (side === 'short' ? '+' : '−');
  const slText = (
    <>
      SL {slPct}% del precio = <span className="neg">−{Math.min(100, slPct * leverage).toFixed(1)}% del margen</span>
    </>
  );
  return (
    <p className="bt-position">
      Posición de {fmtUsd(firstMargin * leverage, false)} ({fmtUsd(firstMargin, false)} × {leverage}x)
      {growing && (perTrade ? ' en la primera operación' : ' el primer mes')}. TP{' '}
      {tpPct}% del precio = <span className="pos">+{(tpPct * leverage).toFixed(1)}% del margen</span>.{' '}
      {liq.length ? (
        <>
          {liq.length < stops.length && <>{slText} en {stops.find((s) => s.label === 'SL').side}; </>}
          Se liquida cerca de{' '}
          {liq.map((s, k) => (
            <span key={s.side}>
              {k > 0 && ' y '}
              <b>
                {sign(s.side)}
                {s.pct.toFixed(2)}%
              </b>
              {sides.length > 1 && ` (${s.side})`}
            </span>
          ))}{' '}
          (margen aislado, mantenimiento {MAINTENANCE_MARGIN_PCT}%), antes que el SL de {slPct}%:{' '}
          <span className="neg">se pierde el margen completo</span> (más la comisión de entrada).
        </>
      ) : (
        <>{slText}.</>
      )}
      {growing && (
        <>
          {' '}
          {perTrade ? 'Antes de cada operación' : 'Al empezar cada mes'} el margen se recalcula: {marginPct}% del saldo
          (capital {fmtUsd(capitalUsd, false)}
          {depositUsd > 0 && <> + {fmtUsd(depositUsd, false)} de depósito cada mes</>} + ganancias − pérdidas
          {perTrade && ' de las operaciones ya cerradas'}), nunca menos de {fmtUsd(marginUsd, false)}.
        </>
      )}
    </p>
  );
}

function Summary({ result }) {
  const { summary: s, params, from, to, count, barSec, startsLate, dataStart, periods } = result;
  const sides = Object.values(s.bySide);
  const both = sides.length > 1;
  const stopName = s.stop.label === 'LIQ' ? 'liquidación' : 'SL';
  const growing = marginGrows(params);
  const account = hasAccount(params);
  const { months, minBalance } = periods;
  // Margen de la primera y la última operación, y el mayor (las operaciones vienen en orden de cierre)
  const byEntry = result.trades.slice().sort((a, b) => a.entryTime - b.entryTime);
  const maxMargin = byEntry.reduce((a, t) => (t.marginUsd > a.marginUsd ? t : a), byEntry[0]);
  const positiveMonths = months.filter((m) => m.netUsd > 0).length;
  const best = months.reduce((a, m) => (m.netUsd > a.netUsd ? m : a), months[0]);
  const worst = months.reduce((a, m) => (m.netUsd < a.netUsd ? m : a), months[0]);
  return (
    <div className="bt-summary">
      <div className="muted">
        {fmtDate(from)} → {fmtDate(to)} · {count.toLocaleString()} velas de {params.mainTf}
      </div>
      {startsLate && (
        <p className="muted">
          El historial de BTCUSDC en Binance empieza el {fmtDay(dataStart)}: las primeras operaciones llegan cuando
          las SMAs y los filtros ya tienen sus velas.
        </p>
      )}
      <dl>
        <dt>Operaciones cerradas</dt>
        <dd>
          {s.trades}{' '}
          <span className="muted">
            ({s.tp} TP · {s.stops} {s.liq === s.stops && s.stops ? 'LIQ' : 'SL'})
          </span>
        </dd>
        {both &&
          sides.map((b) => (
            <Fragment key={b.side}>
              <dt>{SIDE_NAME[b.side]}</dt>
              <dd>
                {b.trades}{' '}
                <span className="muted">
                  ({b.tp} TP · {b.stops} {b.stop.label})
                </span>{' '}
                · <span className={tone(b.netUsd)}>{fmtUsd(b.netUsd)}</span>
              </dd>
            </Fragment>
          ))}
        <dt>Acierto</dt>
        <dd>
          {s.winRate == null ? '—' : `${s.winRate.toFixed(1)}%`}{' '}
          <span className="muted">(mín. para no perder: {s.breakEven.toFixed(1)}%)</span>
        </dd>
        {account && (
          <>
            <dt title="Capital inicial + depósitos + ganancia neta de las operaciones cerradas">Saldo final</dt>
            <dd className={periods.finalBalanceUsd < 0 ? 'neg' : ''}>
              <b>{fmtUsd(periods.finalBalanceUsd, false)}</b>{' '}
              <span className="muted">
                (depositado {fmtUsdShort(periods.depositedUsd, false)}: {fmtUsdShort(params.capitalUsd, false)}
                {params.depositUsd > 0 && ` + ${months.length - 1} × ${fmtUsdShort(params.depositUsd, false)}`})
              </span>
            </dd>
            <dt title="El saldo más bajo después de cada operación cerrada">Saldo más bajo</dt>
            <dd className={minBalance.usd < params.marginUsd ? 'neg' : ''}>
              {fmtUsd(minBalance.usd, false)} <span className="muted">({fmtDate(minBalance.time)})</span>
            </dd>
          </>
        )}
        {growing && byEntry.length > 0 && (
          <>
            <dt title={`Margen de la primera y de la última operación: ${describeSizing(params)}`}>Margen por operación</dt>
            <dd>
              {fmtUsdShort(byEntry[0].marginUsd, false)} → {fmtUsdShort(byEntry.at(-1).marginUsd, false)}{' '}
              <span className="muted">
                (máx. {fmtUsdShort(maxMargin.marginUsd, false)} el {fmtDay(maxMargin.entryTime)})
              </span>
            </dd>
          </>
        )}
        {sides.map((b) => (
          <Fragment key={b.side}>
            <dt>
              Cada TP / cada {b.stop.label === 'LIQ' ? 'liquidación' : 'SL'}
              {both && ` (${b.side})`}
              {growing && ` con ${fmtUsd(params.marginUsd, false)}`}
            </dt>
            <dd>
              <span className="pos">{fmtUsd(b.winUsd)}</span> / <span className="neg">{fmtUsd(-b.lossUsd)}</span>
            </dd>
          </Fragment>
        ))}
        <dt>Desglose neto</dt>
        <dd>
          <span className="pos">{fmtUsd(s.tpUsd)}</span> {s.tp} TP ·{' '}
          <span className={tone(s.stopUsd)}>{fmtUsd(s.stopUsd)}</span> {s.stops}{' '}
          {s.liq === s.stops && s.stops ? 'LIQ' : 'SL'}
        </dd>
        <dt>Ganancia sin comisiones</dt>
        <dd className={tone(s.grossUsd)}>{fmtUsd(s.grossUsd)}</dd>
        <dt>Ganancia neta ({params.feePct}% por lado)</dt>
        <dd className={tone(s.netUsd)}>
          <b>{fmtUsd(s.netUsd)}</b>
        </dd>
        <dt>Promedio por operación</dt>
        <dd className={tone(s.expectancyUsd)}>{fmtUsd(s.expectancyUsd)}</dd>
        <dt>Profit factor</dt>
        <dd>{s.profitFactor == null ? (s.trades ? 'sin pérdidas' : '—') : s.profitFactor.toFixed(2)}</dd>
        <dt>Peor caída acumulada</dt>
        <dd className={s.maxDrawdownUsd > 0 ? 'neg' : ''}>{fmtUsd(-s.maxDrawdownUsd)}</dd>
        <dt title="Meses calendario con ganancia neta; cada operación cuenta en el mes en que se cerró">
          Meses con ganancia
        </dt>
        <dd>
          {positiveMonths} de {months.length}{' '}
          {s.trades > 0 && (
            <span className="muted">
              (mejor <span className={tone(best.netUsd)}>{fmtUsd(best.netUsd)}</span> en {monthLabel(best)} · peor{' '}
              <span className={tone(worst.netUsd)}>{fmtUsd(worst.netUsd)}</span> en {monthLabel(worst)})
            </span>
          )}
        </dd>
        {params.positionMode !== 'total' && (
          <>
            <dt>Máx. abiertas a la vez</dt>
            <dd>{s.maxConcurrent}</dd>
          </>
        )}
        <dt title="Margen de las operaciones que llegaron a estar abiertas a la vez + la peor caída acumulada: lo mínimo para no quedarse sin dinero">
          Capital necesario
        </dt>
        <dd>
          {fmtUsd(s.capitalUsd, false)}{' '}
          <span className={tone(s.returnOnCapitalPct)}>({fmtPct(s.returnOnCapitalPct, 1)})</span>
        </dd>
        <dt>Racha máx. de {stopName}</dt>
        <dd>{s.maxStopStreak}</dd>
        <dt>Duración media / máx.</dt>
        <dd>{s.avgBars == null ? '—' : `${fmtBars(s.avgBars, barSec)} / ${fmtBars(s.maxBars, barSec)}`}</dd>
      </dl>
      {account && minBalance.usd < params.marginUsd && (
        <p className="error">
          El saldo llegó a {fmtUsd(minBalance.usd, false)} el {fmtDate(minBalance.time)}, menos que el margen mínimo de{' '}
          {fmtUsd(params.marginUsd, false)}: en la realidad no se habría podido seguir operando sin depositar más. El
          backtest siguió como si sí.
        </p>
      )}
      {s.ambiguous > 0 && (
        <p className="muted">
          {s.ambiguous} {s.ambiguous === 1 ? 'vela tocó' : 'velas tocaron'} TP y stop a la vez; se
          contaron como stop.
        </p>
      )}
      {s.openPositions.map((t) => (
        <p className="bt-open" key={`${t.side}-${t.entryTime}`}>
          {SIDE_NAME[t.side]} abierto desde {fmtDate(t.entryTime)} en {fmtPrice(t.entryPrice)} · va{' '}
          <span className={tone(t.pnlUsd)}>{fmtUsd(t.pnlUsd)}</span>
        </p>
      ))}
    </div>
  );
}

// `showMargin`: debajo del neto, el margen con que abrió cada operación (cuando no es fijo)
function TradesTable({ trades, barSec, showMargin }) {
  const rows = trades.slice().reverse(); // más recientes primero
  return (
    <div className="bt-table-wrap">
      <table className="bt-trades">
        <thead>
          <tr>
            <th title="Hora de la vela que tocó la SMA; la entrada es a su cierre">Vela</th>
            <th title="Lado y precio de cierre de esa vela">Entrada</th>
            <th>Salida</th>
            <th title={showMargin ? 'Ganancia o pérdida neta; debajo, el margen con que abrió' : undefined}>Neto</th>
            <th title="Cuánto se movió el precio en contra de la entrada antes de cerrar">Contra</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={`${t.side}-${t.entryTime}`}>
              <td>{fmtDate(t.entryTime)}</td>
              <td>
                {fmtPrice(t.entryPrice)}
                <span className={`bt-side ${t.side}`}>{SIDE_NAME[t.side]}</span>
              </td>
              <td>
                <span className={`bt-result ${t.result}`}>{t.result === 'open' ? 'abierta' : t.result}</span>
                <span className="muted bt-dur">{fmtBars(t.bars, barSec)}</span>
              </td>
              <td className={tone(t.pnlUsd)}>
                {fmtUsd(t.pnlUsd)}
                {showMargin && <span className="muted bt-dur">margen {fmtUsdShort(t.marginUsd, false)}</span>}
              </td>
              <td>{t.maePct.toFixed(2)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TABS = [
  { key: 'sma', label: 'Entradas en la SMA' },
  { key: 'supertrend', label: 'SuperTrend' },
  { key: 'combos', label: '15 combos' },
];
const EMPTY_RESULT = { trades: [], overlay: null };

export default function BacktestPanel({ symbol, hidden, onResult, onOverlay }) {
  const [tab, setTab] = useState('sma');
  // Lo último que ejecutó cada pestaña: el gráfico muestra solo lo de la pestaña visible
  const shownRef = useRef({ tab: 'sma', sma: EMPTY_RESULT, supertrend: EMPTY_RESULT, combos: EMPTY_RESULT });
  const publish = useCallback(
    (which, trades, overlay = null) => {
      shownRef.current[which] = { trades, overlay };
      if (shownRef.current.tab !== which) return;
      onResult(trades);
      onOverlay?.(overlay);
    },
    [onResult, onOverlay],
  );
  const switchTab = (next) => {
    if (next === tab) return;
    shownRef.current.tab = next;
    setTab(next);
    const r = shownRef.current[next];
    onResult(r.trades);
    onOverlay?.(r.overlay);
  };
  const [form, setForm] = useState(DEFAULT_FORM);
  const [state, setState] = useState({ phase: 'idle' });
  const [showOptimizer, setShowOptimizer] = useState(false);
  const [optStatus, setOptStatus] = useState(null); // avance del optimizador, para el botón
  const [applied, setApplied] = useState(null); // aviso tras copiar una configuración del optimizador
  const cacheRef = useRef(null); // { symbol, startSec, endSec, candles }: se reutiliza mientras alcance

  // Velas de 5m: el periodo pedido más el calentamiento de las SMAs. El backtest y el
  // optimizador comparten la caché; si ya cubre lo pedido no se vuelve a descargar.
  const needsDownload = (days, warmupSec, force) => {
    const c = cacheRef.current;
    if (force || !c || c.symbol !== symbol) return true;
    // Si se pidió desde antes de que BTCUSDC empezara a cotizar, la caché ya tiene todo el
    // historial: no hay velas más antiguas que bajar
    if (c.startSec <= HISTORY_START) return false;
    return c.startSec > c.endSec - days * 86_400 - warmupSec;
  };
  const loadCandles = async (days, warmupSec, onProgress, force = false) => {
    if (needsDownload(days, warmupSec, force)) {
      const end = Date.now();
      const startSec = Math.floor(end / 1000) - days * 86_400 - warmupSec;
      const all = await fetchKlinesRange(symbol, BASE_TF, startSec * 1000, end, { onProgress });
      // Solo velas cerradas: la última que devuelve Binance suele estar en formación
      const candles = all.filter((c) => (c.time + BASE_SEC) * 1000 <= end);
      if (candles.length < 2) throw new Error('Binance no devolvió velas para ese periodo');
      cacheRef.current = { symbol, startSec, endSec: candles.at(-1).time + BASE_SEC, candles };
    }
    const c = cacheRef.current;
    const tradeFrom = c.endSec - days * 86_400;
    // Binance puede no tener tanto historial: entonces el calentamiento queda corto
    const startsLate = c.candles[0].time > tradeFrom - warmupSec + 86_400;
    return { candles: c.candles, tradeFrom, startsLate, dataStart: c.candles[0].time };
  };

  const run = async (forceDownload = false) => {
    const { params, error } = parseForm(form);
    if (error) {
      setState((s) => ({ ...s, error }));
      return;
    }
    setApplied(null);
    const warmup = warmupSeconds(params);
    let data;
    try {
      if (needsDownload(params.days, warmup, forceDownload)) {
        setState((s) => ({ ...s, phase: 'downloading', progress: 0, error: null }));
      }
      data = await loadCandles(params.days, warmup, (progress) => setState((s) => ({ ...s, progress })), forceDownload);
    } catch (e) {
      setState((s) => ({ ...s, phase: s.result ? 'done' : 'idle', error: e.message }));
      return;
    }
    const { trades, candles, barSec } = runStrategy(data.candles, params, { tradeFrom: data.tradeFrom });
    const inWindow = candles.filter((c) => c.time >= data.tradeFrom);
    if (inWindow.length < 2 || candles.length <= params.smaPeriod) {
      setState((s) => ({ ...s, phase: s.result ? 'done' : 'idle', error: 'No hay suficientes velas para la SMA' }));
      return;
    }
    setState({
      phase: 'done',
      error: null,
      result: {
        params,
        trades,
        barSec,
        summary: summarize(trades, params),
        periods: periodStats(trades, params, { from: inWindow[0].time, to: inWindow.at(-1).time + barSec }),
        from: inWindow[0].time,
        to: inWindow.at(-1).time,
        count: inWindow.length,
        startsLate: data.startsLate,
        dataStart: data.dataStart,
      },
    });
    // El gráfico necesita la duración de la vela para ubicar las marcas
    publish(
      'sma',
      trades.map((t) => ({ ...t, barSec })),
    );
  };
  const publishSuperTrend = useCallback((trades, overlay) => publish('supertrend', trades, overlay), [publish]);
  const publishCombos = useCallback((trades) => publish('combos', trades), [publish]);

  // Copia una configuración del optimizador: las reglas y lo que importa de la configuración
  const applyConfig = useCallback((p, rank) => {
    const keys = [...OPT_RULES.map((f) => f.key), ...relevantSetupKeys(p)];
    setForm((v) => {
      const next = { ...v };
      for (const k of keys) next[k] = typeof p[k] === 'boolean' ? p[k] : String(p[k]);
      return next;
    });
    setShowOptimizer(false);
    setApplied(rank);
  }, []);

  const closeOptimizer = useCallback(() => setShowOptimizer(false), []);
  // Estables mientras no cambie el formulario: la tabla del optimizador no se redibuja de más
  const fixedParams = useMemo(() => parseForm(form, FIXED_FIELDS), [form]);
  const currentParams = useMemo(() => parseForm(form).params, [form]);
  const downloading = state.phase === 'downloading';
  const f = form;

  return (
    <aside className="backtest" hidden={hidden}>
      <h2>Backtest</h2>
      <div className="bt-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.key}
            role="tab"
            aria-selected={tab === t.key}
            className={`tf${tab === t.key ? ' active' : ''}`}
            onClick={() => switchTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <SuperTrendBacktest hidden={tab !== 'supertrend'} loadCandles={loadCandles} onResult={publishSuperTrend} />
      <CombosBacktest hidden={tab !== 'combos'} loadCandles={loadCandles} onResult={publishCombos} />

      <div hidden={tab !== 'sma'}>
        <RuleText f={f} />

        <div className="bt-form">
          {FIELDS.map((field) => {
            if (field.check) {
              // Los filtros de tendencia van juntos en una fila, al pasar por el primero
              if (field.key !== TREND_FILTERS[0].key) return null;
              return (
                <div key="trend" className="bt-trend">
                  <span title="Short solo si el precio está por debajo de la SMA de esa temporalidad; long solo si está por encima. Solo aplican las temporalidades mayores que la principal.">
                    Filtros de tendencia (short bajo la SMA, long sobre ella)
                  </span>
                  <div>
                    {FIELDS.filter((x) => x.check).map((x) => {
                      const off = !x.enabledIf(form);
                      return (
                        <label key={x.key} className={off ? 'disabled' : undefined}>
                          <input
                            type="checkbox"
                            checked={form[x.key] === true && !off}
                            disabled={off}
                            onChange={(e) => {
                              setForm((v) => ({ ...v, [x.key]: e.target.checked }));
                              setApplied(null);
                            }}
                          />{' '}
                          {x.label}
                        </label>
                      );
                    })}
                  </div>
                </div>
              );
            }
            return (
              <FormField
                key={field.key}
                field={field}
                value={form[field.key]}
                disabled={field.enabledIf ? !field.enabledIf(form) : false}
                onChange={(value) => {
                  setForm((v) => ({ ...v, [field.key]: value }));
                  setApplied(null);
                }}
              />
            );
          })}
        </div>

        <PositionInfo form={form} />

        <div className="bt-actions">
          <button className="bt-run" onClick={() => run()} disabled={downloading}>
            {downloading ? 'Descargando…' : 'Ejecutar'}
          </button>
          <button
            className="bt-secondary"
            onClick={() => setShowOptimizer(true)}
            title="Probar muchas combinaciones y elegir una"
          >
            {optStatus ? `Optimizando ${optStatus}` : 'Optimizar…'}
          </button>
          {cacheRef.current && !downloading && (
            <button className="bt-link" onClick={() => run(true)}>
              Volver a descargar datos
            </button>
          )}
        </div>
        {applied != null && (
          <p className="bt-applied">
            Se cargó la configuración #{applied} del optimizador. Pulsa <b>Ejecutar</b> para verla.
          </p>
        )}

        <OptimizerDialog
          open={showOptimizer}
          onClose={closeOptimizer}
          fixed={fixedParams}
          current={currentParams}
          loadCandles={loadCandles}
          onApply={applyConfig}
          onStatus={setOptStatus}
        />

        {downloading && (
          <div className="bt-progress">
            <div style={{ width: `${Math.round(state.progress * 100)}%` }} />
            <span>Velas de 5m de {f.days} días… {Math.round(state.progress * 100)}%</span>
          </div>
        )}
        {state.error && <p className="error">Error: {state.error}</p>}

        {state.result && (
          <>
            <Summary result={state.result} />
            <PeriodTables periods={state.result.periods} params={state.result.params} />
            <h3 className="bt-subhead">Operaciones</h3>
            <p className="muted bt-note">
              Margen: {describeSizing(state.result.params)}. En el gráfico se marcan las operaciones que caen
              dentro de las velas cargadas.
            </p>
            <TradesTable
              trades={state.result.trades}
              barSec={state.result.barSec}
              showMargin={marginGrows(state.result.params)}
            />
          </>
        )}
      </div>
    </aside>
  );
}
