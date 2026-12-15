import { hasAccount, marginGrows } from '../lib/backtest';
import { fmtMargin, fmtUsd, fmtUsdShort, monthLabel, tone } from '../lib/format';

// Detalle del número de operaciones de un mes o año (tooltip)
const tpStopTitle = (p) => `${p.tp} TP · ${p.stops} ${p.liq === p.stops ? 'LIQ' : 'SL'}`;

// Una fila de mes o de año: operaciones, acierto, neto, acumulado (o saldo, si hay cuenta) y caída
// dentro del periodo
function PeriodCells({ p, account, countTitle }) {
  return (
    <>
      <td title={p.trades ? countTitle(p) : undefined}>{p.trades}</td>
      <td>{p.winRate == null ? '—' : `${p.winRate.toFixed(0)}%`}</td>
      <td className={tone(p.netUsd)}>{p.trades ? fmtUsdShort(p.netUsd) : '—'}</td>
      {account ? (
        <td className={p.endBalanceUsd < 0 ? 'neg' : ''}>{fmtUsdShort(p.endBalanceUsd, false)}</td>
      ) : (
        <td className={tone(p.cumNetUsd)}>{fmtUsdShort(p.cumNetUsd)}</td>
      )}
      <td className={p.maxDrawdownUsd > 0 ? 'neg' : ''}>{p.maxDrawdownUsd > 0 ? fmtUsdShort(-p.maxDrawdownUsd) : '—'}</td>
    </>
  );
}

const periodHead = (account, unit, countHint) => (
  <>
    <th title={`Operaciones cerradas (pasa el mouse por el número para ver ${countHint})`}>Ops</th>
    <th>Acierto</th>
    <th>Neto</th>
    {account ? (
      <th title={`Saldo al terminar el ${unit}: capital + depósitos + ganancias − pérdidas`}>Saldo</th>
    ) : (
      <th title="Ganancia neta acumulada desde el inicio del periodo">Acum.</th>
    )}
    <th title="Peor caída de la curva de ganancias dentro del periodo">Caída</th>
  </>
);

// Cómo salió el margen del mes, para el tooltip de la columna Margen
function marginTip(m, params) {
  const deposit = m.depositUsd > 0 ? `, ya con el depósito de ${fmtUsd(m.depositUsd, false)}` : '';
  const pctValue = (params.marginPct / 100) * m.balanceUsd;
  const base = `Saldo al empezar el mes: ${fmtUsd(m.balanceUsd, false)}${deposit}. ${params.marginPct}% = ${fmtUsd(pctValue, false)}`;
  return pctValue < params.marginUsd ? `${base}, menos que el mínimo: se usa ${fmtUsd(params.marginUsd, false)}.` : `${base}.`;
}

/**
 * Tablas por año y por mes de periodStats. `countTitle`: detalle del número de operaciones (por
 * defecto TP y SL); `countHint`: cómo se nombra ese detalle en el encabezado.
 */
export default function PeriodTables({ periods, params, countTitle = tpStopTitle, countHint = 'TP y SL' }) {
  // Margen por mes solo si se recalcula al empezar cada mes; si no, cada operación tiene el suyo
  const growing = marginGrows(params) && params.resizeEvery === 'month';
  const account = hasAccount(params);
  const partialNote = periods.months.some((m) => m.partial);
  return (
    <div className="bt-periods">
      <h3>Por año</h3>
      <div className="bt-table-wrap">
        <table className="bt-trades bt-period-table">
          <thead>
            <tr>
              <th>Año</th>
              {periodHead(account, 'año', countHint)}
              <th title="Meses con ganancia / con pérdida">Meses +/−</th>
            </tr>
          </thead>
          <tbody>
            {periods.years.map((y) => (
              <tr key={y.year}>
                <td>
                  {y.year}
                  {y.partial && '*'}
                </td>
                <PeriodCells p={y} account={account} countTitle={countTitle} />
                <td>
                  {y.positiveMonths} / {y.negativeMonths}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>Por mes</h3>
      <div className="bt-table-wrap bt-scroll">
        <table className="bt-trades bt-period-table">
          <thead>
            <tr>
              <th>Mes</th>
              {periodHead(account, 'mes', countHint)}
              {growing && (
                <th title="Margen con que abren las operaciones de ese mes (pasa el mouse por el monto para ver el cálculo)">
                  Margen
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {periods.months.map((m) => (
              <tr key={`${m.year}-${m.month}`}>
                <td>
                  {monthLabel(m)}
                  {m.partial && '*'}
                </td>
                <PeriodCells p={m} account={account} countTitle={countTitle} />
                {growing && <td title={marginTip(m, params)}>{fmtMargin(m.marginUsd)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted bt-note">
        Cada operación cuenta en el mes en que se cerró; las abiertas no cuentan.
        {partialNote && ' * Periodo incompleto (el historial empieza o termina a mitad de mes).'}
      </p>
    </div>
  );
}
