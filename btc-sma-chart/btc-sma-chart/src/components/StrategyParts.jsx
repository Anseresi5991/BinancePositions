// Piezas compartidas por los backtests que salen en velas de 5m (SuperTrend, combos): textos de la
// posición antes de ejecutar, resumen y tabla de operaciones.
import { Fragment } from 'react';
import {
  MAINTENANCE_MARGIN_PCT,
  describeSizing,
  enabledSides,
  hasAccount,
  liquidationPct,
  marginGrows,
} from '../lib/backtest';
import { fmtBars, fmtDate, fmtDay, fmtPct, fmtPrice, fmtUsd, fmtUsdShort, monthLabel, SIDE_NAME, tone } from '../lib/format';
import { TF_SECONDS } from '../lib/timeframes';

const BASE_SEC = TF_SECONDS['5m']; // las salidas se revisan en velas de 5m

// Acierto = operación con ganancia neta
const isWin = (t) => t.pnlUsd > 0;

/** "Posición de $200 ($20 × 10x)", con el margen de la primera operación o del primer mes. */
export function PositionSize({ params }) {
  const { marginUsd, marginPct, capitalUsd, resizeEvery, leverage } = params;
  const growing = marginGrows(params);
  const firstMargin = growing ? Math.max(marginUsd, (marginPct / 100) * capitalUsd) : marginUsd;
  return (
    <>
      Posición de {fmtUsd(firstMargin * leverage, false)} ({fmtUsd(firstMargin, false)} × {leverage}x)
      {growing && (resizeEvery !== 'month' ? ' en la primera operación' : ' el primer mes')}.
    </>
  );
}

/** "Se liquida cerca de −9.64% (long) y +9.56% (short) (margen aislado, …)", según los lados que opera. */
export function LiquidationText({ params }) {
  const sides = enabledSides(params.sides);
  return (
    <>
      Se liquida cerca de{' '}
      {sides.map((side, k) => (
        <span key={side}>
          {k > 0 && ' y '}
          <b>
            {side === 'short' ? '+' : '−'}
            {liquidationPct(params.leverage, side).toFixed(2)}%
          </b>
          {sides.length > 1 && ` (${side})`}
        </span>
      ))}{' '}
      (margen aislado, mantenimiento {MAINTENANCE_MARGIN_PCT}%)
    </>
  );
}

/** Cómo se recalcula el margen cuando sale del saldo (nada si es fijo). */
export function ResizeNote({ params }) {
  const { marginUsd, marginPct, capitalUsd, depositUsd, resizeEvery } = params;
  if (!marginGrows(params)) return null;
  const perTrade = resizeEvery !== 'month';
  return (
    <>
      {' '}
      {perTrade ? 'Antes de cada operación' : 'Al empezar cada mes'} el margen se recalcula: {marginPct}% del saldo
      (capital {fmtUsd(capitalUsd, false)}
      {depositUsd > 0 && <> + {fmtUsd(depositUsd, false)} de depósito cada mes</>} + ganancias − pérdidas
      {perTrade && ' de las operaciones ya cerradas'}), nunca menos de {fmtUsd(marginUsd, false)}.
    </>
  );
}

/**
 * Resumen de un backtest de los que salen en velas de 5m (SuperTrend, combos), con las métricas de
 * summarizeSuperTrend. Lo propio de cada estrategia llega por props:
 * - `barLabel`: qué velas se cuentan, p. ej. "velas de 4h"; `barSec`, su duración;
 * - `exitNames`: nombre de cada salida, en el orden en que se listan ({ SL: 'Stop', TP: 'TP', … });
 * - `lateNote`: qué falla si el historial de Binance empieza tarde;
 * - `winTitle` y `stopTitle`: explicación del acierto y de la distancia del stop.
 */
export function StrategySummary({ result, barLabel, barSec, exitNames, lateNote, winTitle, stopTitle }) {
  const { summary: s, params, from, to, count, startsLate, dataStart, periods, trades } = result;
  const both = params.sides === 'both';
  const growing = marginGrows(params);
  const account = hasAccount(params);
  const { months, minBalance } = periods;
  const byEntry = trades.slice().sort((a, b) => a.entryTime - b.entryTime);
  const maxMargin = byEntry.reduce((a, t) => (t.marginUsd > a.marginUsd ? t : a), byEntry[0]);
  const positiveMonths = months.filter((m) => m.netUsd > 0).length;
  const best = months.reduce((a, m) => (m.netUsd > a.netUsd ? m : a), months[0]);
  const worst = months.reduce((a, m) => (m.netUsd < a.netUsd ? m : a), months[0]);
  const exits = Object.keys(exitNames).filter((k) => s.byExit[k]);
  const { longPays, shortGets } = s.funding;
  return (
    <div className="bt-summary">
      <div className="muted">
        {fmtDate(from)} → {fmtDate(to)} · {count.toLocaleString()} {barLabel}
      </div>
      {startsLate && (
        <p className="muted">
          El historial de BTCUSDC en Binance empieza el {fmtDay(dataStart)}: {lateNote}
        </p>
      )}
      <dl>
        <dt>Operaciones cerradas</dt>
        <dd>
          {s.trades}{' '}
          <span className="muted">
            ({s.wins} con ganancia · {s.losses} con pérdida)
          </span>
        </dd>
        {exits.map((k) => (
          <Fragment key={k}>
            <dt>· {exitNames[k]}</dt>
            <dd>
              {s.byExit[k].trades} · <span className={tone(s.byExit[k].netUsd)}>{fmtUsd(s.byExit[k].netUsd)}</span>
            </dd>
          </Fragment>
        ))}
        {both &&
          ['long', 'short'].map((side) => {
            const b = s.bySide[side];
            return (
              <Fragment key={side}>
                <dt>{SIDE_NAME[side]}</dt>
                <dd>
                  {b.trades} <span className="muted">({b.wins} con ganancia)</span> ·{' '}
                  <span className={tone(b.netUsd)}>{fmtUsd(b.netUsd)}</span>
                </dd>
              </Fragment>
            );
          })}
        <dt title={winTitle}>Acierto</dt>
        <dd>{s.winRate == null ? '—' : `${s.winRate.toFixed(1)}%`}</dd>
        <dt>Ganancia media / pérdida media</dt>
        <dd>
          <span className="pos">{fmtUsd(s.avgWinUsd)}</span> / <span className="neg">{fmtUsd(s.avgLossUsd)}</span>
        </dd>
        {s.stop && (
          <>
            <dt title={stopTitle}>Stop inicial (medio / máx.)</dt>
            <dd>
              {s.stop.avgPct.toFixed(2)}% / {s.stop.maxPct.toFixed(2)}%{' '}
              <span className="muted">(medio = {(s.stop.avgPct * params.leverage).toFixed(0)}% del margen)</span>
            </dd>
            {s.stop.beyondLiq > 0 && (
              <>
                <dt>Stop más lejos que la liquidación</dt>
                <dd className="neg">
                  {s.stop.beyondLiq} {s.stop.beyondLiq === 1 ? 'vez' : 'veces'}
                </dd>
              </>
            )}
          </>
        )}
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
        <dt>Ganancia sin comisiones</dt>
        <dd className={tone(s.grossUsd)}>{fmtUsd(s.grossUsd)}</dd>
        <dt>Comisiones ({params.feePct}% por lado)</dt>
        <dd className={s.feesUsd > 0 ? 'neg' : ''}>{fmtUsd(-s.feesUsd)}</dd>
        <dt>Ganancia neta</dt>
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
        <dt title="El mayor margen + la peor caída acumulada: lo mínimo para no quedarse sin dinero (una operación a la vez)">
          Capital necesario
        </dt>
        <dd>
          {fmtUsd(s.capitalUsd, false)}{' '}
          <span className={tone(s.returnOnCapitalPct)}>({fmtPct(s.returnOnCapitalPct, 1)})</span>
        </dd>
        <dt>Racha máx. de pérdidas</dt>
        <dd>{s.maxLossStreak}</dd>
        <dt>Duración media / máx.</dt>
        <dd>{s.avgBars == null ? '—' : `${fmtBars(s.avgBars, BASE_SEC)} / ${fmtBars(s.maxBars, BASE_SEC)}`}</dd>
        <dt title="No está en el resultado. Estimado con la tasa habitual de 0.01% cada 8 h sobre el valor de la posición; la tasa real cambia y puede invertirse">
          Funding estimado (no incluido)
        </dt>
        <dd>
          {longPays > 0 && (
            <>
              longs pagan <span className="neg">~{fmtUsd(longPays, false)}</span>
            </>
          )}
          {longPays > 0 && shortGets > 0 && ' · '}
          {shortGets > 0 && (
            <>
              shorts cobran <span className="pos">~{fmtUsd(shortGets, false)}</span>
            </>
          )}
          {!longPays && !shortGets && '—'}
        </dd>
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
          {s.ambiguous} {s.ambiguous === 1 ? 'vela de 5m tocó' : 'velas de 5m tocaron'} TP y stop a la vez; se contaron
          como stop.
        </p>
      )}
      {s.openPositions.map((t) => (
        <p className="bt-open" key={`${t.side}-${t.entryTime}`}>
          {SIDE_NAME[t.side]} {t.entryLabel && `(${t.entryLabel}) `}abierto desde {fmtDate(t.entryTime + barSec)} en{' '}
          {fmtPrice(t.entryPrice)} · va <span className={tone(t.pnlUsd)}>{fmtUsd(t.pnlUsd)}</span>
        </p>
      ))}
    </div>
  );
}

/**
 * Operaciones, las más recientes primero. `entryTitle`: qué vela es la de la primera columna. Si la
 * operación trae `entryLabel` (p. ej. el combo que la abrió), va junto al lado.
 */
export function StrategyTrades({ trades, showMargin, entryTitle }) {
  const rows = trades.slice().reverse();
  return (
    <div className="bt-table-wrap">
      <table className="bt-trades">
        <thead>
          <tr>
            <th title={entryTitle}>Vela</th>
            <th title="Lado y precio de entrada (pasa el mouse para ver el stop inicial)">Entrada</th>
            <th title="Cómo salió y cuánto duró">Salida</th>
            <th title={showMargin ? 'Ganancia o pérdida neta; debajo, el margen con que abrió' : undefined}>Neto</th>
            <th title="Cuánto se movió el precio en contra de la entrada antes de cerrar">Contra</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={`${t.side}-${t.entryTime}`}>
              <td>{fmtDate(t.entryTime)}</td>
              <td title={t.stopPct == null ? undefined : `Stop inicial a ${t.stopPct.toFixed(2)}% del precio`}>
                {fmtPrice(t.entryPrice)}
                <span className={`bt-side ${t.side}`}>
                  {SIDE_NAME[t.side]}
                  {t.entryLabel && ` · ${t.entryLabel}`}
                </span>
              </td>
              <td>
                <span className={`bt-result ${t.result === 'open' ? 'open' : isWin(t) ? 'win' : 'loss'}`}>
                  {t.exitLabel}
                </span>
                <span className="muted bt-dur">{fmtBars(t.bars, BASE_SEC)}</span>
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
