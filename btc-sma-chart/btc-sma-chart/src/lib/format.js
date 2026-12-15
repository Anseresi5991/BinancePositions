// Formatos de números, fechas y duraciones de los paneles de backtest

export const fmtPct = (v, digits = 2) => (v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`);
const usd2 = (a) => a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const fmtUsd = (v, sign = true) =>
  v == null ? '—' : `${sign ? (v > 0 ? '+' : v < 0 ? '−' : '') : ''}$${usd2(Math.abs(v))}`;
// Para tablas angostas: sin centavos desde $1,000
export const fmtUsdShort = (v, sign = true) => {
  if (v == null) return '—';
  const a = Math.abs(v);
  const s = a >= 1000 ? Math.round(a).toLocaleString('en-US') : a.toFixed(2);
  return `${sign ? (v > 0 ? '+' : v < 0 ? '−' : '') : ''}$${s}`;
};
export const fmtMargin = (v) => `$${v.toLocaleString('en-US', { maximumFractionDigits: v >= 1000 ? 0 : 2 })}`;
export const fmtPrice = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const fmtDate = (t) => new Date(t * 1000).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
export const fmtDay = (t) => new Date(t * 1000).toLocaleDateString(undefined, { dateStyle: 'short' });
export const fmtBars = (bars, barSec) => {
  const m = Math.round((bars * barSec) / 60);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
};
export const tone = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
export const SIDE_NAME = { short: 'Short', long: 'Long' };
const MONTH_NAMES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
export const monthLabel = (m) => `${MONTH_NAMES[m.month]} ${m.year}`;
