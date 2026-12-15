import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { describeSetup, describeSizing } from '../lib/backtest';
import { fmtDay } from '../lib/format';
import {
  DEFAULT_RANGES,
  RULE_FIELDS,
  ResultStore,
  SETUP_FIELDS,
  SORTS,
  paramsAt,
  parseGrid,
  rankStore,
  sameConfig,
} from '../lib/optimizer';
import { runOptimization } from '../lib/optimizerPool';
import { activeFilters, warmupSeconds } from '../lib/strategy';

const TOP = 100;
const BYTES_PER_COMBO = 52;
const RANK_EVERY_MS = 2000; // durante el cálculo, el ranking parcial se refresca cada 2 s

const NUMERIC = [...RULE_FIELDS, ...SETUP_FIELDS.filter((f) => !f.options)];
const OPTION_FIELDS = SETUP_FIELDS.filter((f) => f.options);
const INITIAL_RANGES = Object.fromEntries(
  Object.entries(DEFAULT_RANGES).map(([k, v]) =>
    Array.isArray(v) ? [k, v] : [k, { from: String(v.from), to: String(v.to), step: String(v.step) }],
  ),
);

// Sin centavos desde $1,000, para que la tabla quepa con márgenes grandes (reinversión)
const fmtUsd = (v) => {
  const a = Math.abs(v);
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}$${a >= 1000 ? Math.round(a).toLocaleString('en-US') : a.toFixed(2)}`;
};
const fmtInt = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(Math.round(v))}`;
const tone = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const fmtPf = (v) => (Number.isNaN(v) ? '—' : v === Infinity ? '∞' : v.toFixed(2));
const fmtDuration = (sec) => {
  if (!Number.isFinite(sec)) return '…';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : m ? `${m} min ${s % 60} s` : `${s} s`;
};
const describeFixed = (p, days) =>
  `margen ${describeSizing(p)} × ${p.leverage}x, comisión ${p.feePct}% por lado, historial de ${days} días`;
const SIDE_SHORT = { short: 'S', long: 'L', both: 'S+L' };
const POS_SHORT = (p) => (p.positionMode === 'total' ? '1' : p.positionMode === 'perSide' ? '1/lado' : `≤${p.maxOpen}`);

/**
 * Prueba muchas combinaciones de reglas y de configuración (lados, posiciones, temporalidad,
 * filtros) y muestra las mejores; "Usar" copia una al formulario del backtest. `fixed` son
 * margen, apalancamiento, comisión e historial ya validados (o error); `current`, la
 * configuración completa del formulario, para marcar la fila que coincide. El cálculo sigue
 * aunque se cierre el diálogo; `onStatus` informa el avance al panel.
 */
export default function OptimizerDialog({ open, onClose, fixed, current, loadCandles, onApply, onStatus }) {
  const [ranges, setRanges] = useState(INITIAL_RANGES);
  const [run, setRun] = useState({ phase: 'idle' });
  const [sortBy, setSortBy] = useState('netUsd');
  const [minTrades, setMinTrades] = useState('30');
  const [allThirds, setAllThirds] = useState(false);
  const [rankTick, setRankTick] = useState(0);
  const abortRef = useRef(null);
  const lastRankRef = useRef(0);

  const grid = useMemo(() => parseGrid(ranges), [ranges]);
  const busy = run.phase === 'downloading' || run.phase === 'running';

  const ranked = useMemo(
    () =>
      run.store && run.store.done > 0
        ? rankStore(run.store, { sortBy, minTrades: Number(minTrades) || 0, allThirdsPositive: allThirds }, TOP)
        : null,
    // rankTick: recalcular el ranking parcial mientras se calcula
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [run.store, run.phase, rankTick, sortBy, minTrades, allThirds],
  );

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Avance para el botón del panel (el cálculo sigue con el diálogo cerrado)
  useEffect(() => {
    if (run.phase === 'downloading') onStatus?.('descargando…');
    else if (run.phase === 'running') onStatus?.(`${Math.floor((run.done / run.total) * 100)}%`);
    else onStatus?.(null);
  }, [run.phase, run.done, run.total, onStatus]);

  // Si el panel se desmonta a mitad de cálculo, se detienen los workers
  useEffect(() => () => abortRef.current?.abort(), []);

  const start = async () => {
    if (fixed.error) return setRun((r) => ({ ...r, error: fixed.error }));
    if (grid.error) return setRun((r) => ({ ...r, error: grid.error }));

    let store;
    try {
      store = new ResultStore(grid.count);
    } catch {
      return setRun((r) => ({
        ...r,
        error: `No alcanza la memoria del navegador para guardar ${grid.count.toLocaleString()} resultados (≈ ${Math.round((grid.count * BYTES_PER_COMBO) / 1e6).toLocaleString()} MB). Reduce los rangos.`,
      }));
    }
    const ac = new AbortController();
    abortRef.current = ac;
    const prev = run.store ? { store: run.store, grid: run.grid, meta: run.meta } : {};
    setRun({ ...prev, phase: 'downloading', progress: 0 });
    try {
      // Historial previo suficiente para la SMA más larga de toda la grilla
      const maxSma = Math.max(...grid.rules.smaPeriod);
      const warmup = Math.max(...grid.setups.map((s) => warmupSeconds({ ...s, smaPeriod: maxSma })));
      const { candles, tradeFrom, startsLate, dataStart } = await loadCandles(fixed.params.days, warmup, (progress) =>
        setRun((r) => (r.phase === 'downloading' ? { ...r, progress } : r)),
      );
      if (ac.signal.aborted) return;

      const { marginUsd, capitalUsd, depositUsd, marginPct, resizeEvery, leverage, feePct } = fixed.params;
      const params = { marginUsd, capitalUsd, depositUsd, marginPct, resizeEvery, leverage, feePct };
      const meta = { count: grid.count, fixed: params, days: fixed.params.days, startsLate, dataStart, startedAt: Date.now() };
      setRun({ phase: 'running', store, grid, meta, done: 0, total: grid.count });
      lastRankRef.current = Date.now();
      try {
        await runOptimization(candles, grid, params, store, {
          tradeFrom,
          signal: ac.signal,
          onProgress: (done, total) => {
            setRun((r) => (r.store === store ? { ...r, done, total } : r));
            if (Date.now() - lastRankRef.current >= RANK_EVERY_MS) {
              lastRankRef.current = Date.now();
              setRankTick((t) => t + 1);
            }
          },
        });
        setRun({ phase: 'done', store, grid, meta: { ...meta, seconds: (Date.now() - meta.startedAt) / 1000 } });
      } catch (e) {
        if (e.name !== 'AbortError') throw e;
        // Cancelado: se muestra lo que alcanzó a calcularse
        setRun({
          phase: 'done',
          store,
          grid,
          meta: { ...meta, seconds: (Date.now() - meta.startedAt) / 1000, cancelled: true },
        });
      }
    } catch (e) {
      setRun({ ...prev, phase: prev.store ? 'done' : 'idle', error: e.message });
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
    }
  };

  if (!open) return null;

  const setRange = (key, part, value) => setRanges((r) => ({ ...r, [key]: { ...r[key], [part]: value } }));
  const toggle = (key, value) =>
    setRanges((r) => ({
      ...r,
      [key]: r[key].includes(value) ? r[key].filter((v) => v !== value) : [...r[key], value],
    }));
  const meta = run.meta;
  const elapsed = run.phase === 'running' ? (Date.now() - meta.startedAt) / 1000 : 0;
  const remaining = run.done ? (elapsed / run.done) * (run.total - run.done) : Infinity;
  const mb = grid.count ? (grid.count * BYTES_PER_COMBO) / 1e6 : 0;

  return (
    <div className="opt-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="opt-dialog" role="dialog" aria-modal="true" aria-labelledby="opt-title">
        <header className="opt-head">
          <h2 id="opt-title">Optimizar el backtest</h2>
          <button className="opt-close" onClick={onClose} aria-label="Cerrar" title="Cerrar (el cálculo sigue)">
            ✕
          </button>
        </header>

        <div className="opt-body">
          <p className="muted opt-intro">
            Se prueban todas las combinaciones con las mismas reglas que "Ejecutar"; las configuraciones
            equivalentes se prueban una sola vez. Si "desde" y "hasta" son iguales, ese valor queda fijo.
            {fixed.params && <> Del formulario se toma: {describeFixed(fixed.params, fixed.params.days)}.</>}
          </p>

          <div className="opt-setup">
            <table className="opt-ranges">
              <thead>
                <tr>
                  <th>Regla</th>
                  <th>Desde</th>
                  <th>Hasta</th>
                  <th>Paso</th>
                  <th>Valores</th>
                </tr>
              </thead>
              <tbody>
                {NUMERIC.map((f) => {
                  const r = ranges[f.key];
                  const vals = grid.rules?.[f.key];
                  return (
                    <tr key={f.key}>
                      <td>{f.label}</td>
                      {['from', 'to', 'step'].map((part) => (
                        <td key={part}>
                          <input
                            type="number"
                            min={part === 'step' ? 0 : f.min}
                            max={f.max}
                            step={f.integer ? 1 : 'any'}
                            value={r[part]}
                            disabled={busy || (part === 'step' && r.from === r.to)}
                            aria-label={`${f.label}: ${part === 'from' ? 'desde' : part === 'to' ? 'hasta' : 'paso'}`}
                            onChange={(e) => setRange(f.key, part, e.target.value)}
                          />
                        </td>
                      ))}
                      <td className="muted opt-vals" title={vals?.join(', ')}>
                        {vals ? (vals.length > 6 ? `${vals.length} valores` : vals.join(', ')) : ''}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div className="opt-options">
              {OPTION_FIELDS.map((f) => (
                <fieldset key={f.key} disabled={busy}>
                  <legend>{f.label}</legend>
                  {f.options.map((o) => (
                    <label key={String(o.value)}>
                      <input
                        type="checkbox"
                        checked={ranges[f.key].includes(o.value)}
                        onChange={() => toggle(f.key, o.value)}
                      />{' '}
                      {o.label}
                    </label>
                  ))}
                </fieldset>
              ))}
            </div>
          </div>

          <div className="opt-actions">
            {busy ? (
              <button className="bt-link" onClick={() => abortRef.current?.abort()}>
                Cancelar
              </button>
            ) : (
              <button className="bt-run" onClick={start} disabled={!!grid.error || !!fixed.error}>
                Probar {grid.count ? grid.count.toLocaleString() : ''} combinaciones
              </button>
            )}
            {!grid.error && !busy && (
              <span className="muted opt-count">
                {grid.setups.length.toLocaleString()} configuraciones × {grid.ruleCount.toLocaleString()} reglas
                {mb >= 50 && <> · ≈ {Math.round(mb).toLocaleString()} MB de memoria para los resultados</>}
              </span>
            )}
            {grid.error && <span className="error">{grid.error}</span>}
            {fixed.error && <span className="error">Revisa el formulario: {fixed.error}</span>}
          </div>

          {run.phase === 'downloading' && (
            <div className="bt-progress">
              <div style={{ width: `${Math.round(run.progress * 100)}%` }} />
              <span>
                Velas de 5m de {fixed.params.days} días más calentamiento… {Math.round(run.progress * 100)}%
              </span>
            </div>
          )}
          {run.phase === 'running' && (
            <div className="bt-progress">
              <div style={{ width: `${((run.done / run.total) * 100).toFixed(2)}%` }} />
              <span>
                {run.done.toLocaleString()} de {run.total.toLocaleString()} combinaciones · {fmtDuration(elapsed)}{' '}
                transcurridos · faltan ≈ {fmtDuration(remaining)}. Puedes cerrar esta ventana: el cálculo sigue.
              </span>
            </div>
          )}
          {run.error && <p className="error">Error: {run.error}</p>}

          {ranked && (
            <>
              <div className="opt-filters">
                <label>
                  Ordenar por{' '}
                  <select value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                    {SORTS.map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Mín. operaciones{' '}
                  <input type="number" min="0" step="1" value={minTrades} onChange={(e) => setMinTrades(e.target.value)} />
                </label>
                <label>
                  <input type="checkbox" checked={allThirds} onChange={(e) => setAllThirds(e.target.checked)} /> Solo
                  las que ganan en los 3 tercios
                </label>
              </div>
              <p className="muted opt-meta">
                {run.phase === 'running'
                  ? `Resultados parciales: ${run.store.done.toLocaleString()} de ${meta.count.toLocaleString()} combinaciones`
                  : `${meta.cancelled ? `Cancelado: ${run.store.done.toLocaleString()} de ` : ''}${meta.count.toLocaleString()} combinaciones en ${fmtDuration(meta.seconds)}`}{' '}
                ({describeFixed(meta.fixed, meta.days)}) · {ranked.passing.toLocaleString()} cumplen los filtros · se
                muestran las {Math.min(TOP, ranked.passing)} mejores.
              </p>
              {meta.startsLate && (
                <p className="muted opt-meta">
                  El historial de BTCUSDC en Binance empieza el {fmtDay(meta.dataStart)}: las primeras operaciones
                  llegan cuando las SMAs y los filtros ya tienen sus velas.
                </p>
              )}
              <p className="opt-warning">
                La mejor del pasado suele rendir peor después: al probar miles de combinaciones, alguna acierta por
                suerte. Son más confiables las que ganan en los 3 tercios del historial, con muchas operaciones, y
                cuyas vecinas (valores parecidos) también ganan.
              </p>
              <ResultsTable rows={ranked.top} grid={run.grid} fixed={meta.fixed} current={current} onApply={onApply} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// memo: el avance redibuja el diálogo varias veces por segundo; la tabla solo cuando cambia el ranking
const ResultsTable = memo(function ResultsTable({ rows, grid, fixed, current, onApply }) {
  if (!rows.length) return <p className="muted">Ninguna combinación cumple los filtros.</p>;
  return (
    <div className="opt-table-wrap">
      <table className="bt-trades opt-results">
        <thead>
          <tr>
            <th>#</th>
            <th title="Temporalidad principal">TF</th>
            <th title="Lados (S = short, L = long) y a qué bloquea la espera tras un SL">Lados</th>
            <th title="Posiciones abiertas: una en total, una por lado o hasta N">Pos.</th>
            <th title="Filtros de tendencia: short solo bajo la SMA de esas temporalidades, long solo sobre ella">
              Filtros
            </th>
            {RULE_FIELDS.map((f) => (
              <th key={f.key} title={f.label}>
                {f.short}
              </th>
            ))}
            <th title="Operaciones cerradas (TP · SL)">Ops</th>
            <th title="% de acierto (mínimo para no perder)">Acierto</th>
            <th>Neto</th>
            <th>PF</th>
            <th title="Peor caída acumulada">Caída máx.</th>
            <th title="Ganancia neta ($) de las operaciones abiertas en cada tercio del historial, del más antiguo al más reciente">
              Por tercio ($)
            </th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, k) => {
            const p = paramsAt(grid, r.index, fixed);
            const filters = activeFilters(p);
            const inUse = current && sameConfig(p, current);
            return (
              <tr key={r.index} className={inUse ? 'opt-current' : ''} title={describeSetup(p)}>
                <td className="muted">{k + 1}</td>
                <td>{p.mainTf}</td>
                <td>
                  {SIDE_SHORT[p.sides]}
                  {p.sides === 'both' && (
                    <span className="muted bt-dur">espera: {p.cooldownScope === 'side' ? 'su lado' : 'ambos'}</span>
                  )}
                </td>
                <td>{POS_SHORT(p)}</td>
                <td>
                  {filters.length ? filters.map((f) => f.tf).join('·') : '—'}
                  {filters.length > 0 && <span className="muted bt-dur">SMA{p.trendSmaPeriod}</span>}
                </td>
                {RULE_FIELDS.map((f) => (
                  <td key={f.key}>{p[f.key]}</td>
                ))}
                <td>
                  {r.trades} <span className="muted">({r.tp}·{r.stops})</span>
                </td>
                <td>
                  {r.winRate == null ? '—' : `${r.winRate.toFixed(1)}%`}{' '}
                  <span className="muted">({r.breakEven.toFixed(1)})</span>
                </td>
                <td className={tone(r.netUsd)}>
                  <b>{fmtUsd(r.netUsd)}</b>
                </td>
                <td>{fmtPf(r.profitFactor)}</td>
                <td className={r.maxDrawdownUsd > 0 ? 'neg' : ''}>{fmtUsd(-r.maxDrawdownUsd)}</td>
                <td>
                  {r.thirds.map((v, j) => (
                    <span key={j} className={`opt-third ${tone(v)}`}>
                      {fmtInt(v)}
                    </span>
                  ))}
                </td>
                <td>
                  {inUse ? (
                    <span className="muted">en uso</span>
                  ) : (
                    <button className="opt-use" onClick={() => onApply(p, k + 1)}>
                      Usar
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});
