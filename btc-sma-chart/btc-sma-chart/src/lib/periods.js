import { marginPlan, monthIndex } from './backtest.js';

/**
 * Métricas por mes y por año calendario (hora local) del periodo operado.
 * - Cada operación cuenta en el mes en que se cerró, que es cuando se realiza la ganancia o la
 *   pérdida. Las que siguen abiertas al final no cuentan.
 * - Se listan todos los meses del periodo, también los que no tuvieron operaciones.
 * - La caída máxima es la de la curva de ganancias dentro de ese mes o año, desde $0.
 * - Cuenta (ver marginPlan): `balanceUsd` es el saldo al empezar el mes, ya con su depósito
 *   (`depositUsd`); `marginUsd`, el margen con que abren las operaciones de ese mes si se
 *   recalcula cada mes (si se recalcula en cada operación, el de una que abriera al empezar el mes);
 *   `endBalanceUsd`, el saldo al terminar el mes. También `minBalance` (el saldo más bajo y cuándo),
 *   `depositedUsd` (capital más depósitos) y `finalBalanceUsd`.
 *
 * `from`: primera vela del periodo (s); `to`: fin del periodo, exclusivo (cierre de la última vela).
 * `isWin`: qué operación cuenta como acierto (`tp`; las demás van a `stops`). Por defecto, las que
 * salieron por TP.
 */
export function periodStats(trades, params, { from, to, isWin = (t) => t.result === 'TP' }) {
  const firstMonth = monthIndex(from);
  const lastMonth = monthIndex(to - 1);
  const bucket = (extra) => ({
    trades: 0,
    tp: 0,
    stops: 0,
    liq: 0,
    netUsd: 0,
    peak: 0,
    maxDrawdownUsd: 0,
    ...extra,
  });

  const months = [];
  for (let m = firstMonth; m <= lastMonth; m++) {
    const year = Math.floor(m / 12);
    const month = m % 12;
    const start = new Date(year, month, 1).getTime() / 1000;
    const end = new Date(year, month + 1, 1).getTime() / 1000;
    months.push(bucket({ year, month, partial: from > start || to < end }));
  }
  const firstYear = months[0].year;
  const years = [];
  for (let y = firstYear; y <= months.at(-1).year; y++) {
    const start = new Date(y, 0, 1).getTime() / 1000;
    const end = new Date(y + 1, 0, 1).getTime() / 1000;
    years.push(bucket({ year: y, partial: from > start || to < end, positiveMonths: 0, negativeMonths: 0, months: 0 }));
  }

  const add = (b, t) => {
    b.trades++;
    if (isWin(t)) b.tp++;
    else b.stops++;
    if (t.result === 'LIQ') b.liq++;
    b.netUsd += t.pnlUsd;
    b.peak = Math.max(b.peak, b.netUsd);
    b.maxDrawdownUsd = Math.max(b.maxDrawdownUsd, b.peak - b.netUsd);
  };
  // Las operaciones vienen en orden de cierre
  for (const t of trades) {
    if (t.result === 'open') continue;
    const m = months[monthIndex(t.exitTime) - firstMonth];
    if (!m) continue; // fuera del periodo (no debería pasar)
    add(m, t);
    add(years[m.year - firstYear], t);
  }

  // Saldo y margen de cada mes: el mismo cálculo que el backtest
  const plan = marginPlan(params, firstMonth);
  let cum = 0;
  months.forEach((m, k) => {
    m.marginUsd = plan.at(firstMonth + k);
    m.balanceUsd = plan.balance;
    m.depositUsd = k > 0 ? (params.depositUsd ?? 0) : 0;
    plan.add(firstMonth + k, m.netUsd);
    m.endBalanceUsd = m.balanceUsd + m.netUsd;
    cum += m.netUsd;
    m.cumNetUsd = cum;
    const y = years[m.year - firstYear];
    y.months++;
    y.endBalanceUsd = m.endBalanceUsd;
    if (m.netUsd > 0) y.positiveMonths++;
    else if (m.netUsd < 0) y.negativeMonths++;
  });
  cum = 0;
  for (const y of years) {
    cum += y.netUsd;
    y.cumNetUsd = cum;
  }

  // Saldo más bajo: al empezar y después de cada operación cerrada (los depósitos solo suben)
  let minBalance = { usd: months[0].balanceUsd, time: from };
  const running = months.map((m) => m.balanceUsd);
  for (const t of trades) {
    if (t.result === 'open') continue;
    const k = monthIndex(t.exitTime) - firstMonth;
    if (running[k] === undefined) continue;
    running[k] += t.pnlUsd;
    if (running[k] < minBalance.usd) minBalance = { usd: running[k], time: t.exitTime };
  }

  const finish = (b) => {
    const { peak, ...rest } = b;
    return { ...rest, winRate: b.trades ? (b.tp / b.trades) * 100 : null };
  };
  return {
    months: months.map(finish),
    years: years.map(finish),
    minBalance,
    depositedUsd: (params.capitalUsd ?? 0) + (params.depositUsd ?? 0) * (months.length - 1),
    finalBalanceUsd: months.at(-1).endBalanceUsd,
  };
}
