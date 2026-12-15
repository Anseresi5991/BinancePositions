import { RESIZE_OPTIONS } from './backtest.js';

// Campos de dinero comunes a los backtests: cuenta, margen, apalancamiento y comisión
export const MONEY_FIELDS = [
  {
    key: 'capitalUsd',
    label: 'Capital inicial ($)',
    title: 'Saldo de la cuenta al empezar el periodo.',
    min: 0,
    max: 1_000_000_000,
    step: 1,
  },
  {
    key: 'depositUsd',
    label: 'Depósito cada mes ($)',
    title: 'Se suma al saldo al empezar cada mes, desde el segundo mes del periodo, antes de calcular el margen de ese mes.',
    min: 0,
    max: 1_000_000,
    step: 1,
  },
  {
    key: 'marginPct',
    label: 'Margen: % del saldo',
    title:
      'El margen por operación es este % del saldo: capital + depósitos + ganancias − pérdidas de las operaciones ya cerradas. Sube y baja con el saldo. 0 = margen fijo (el mínimo).',
    min: 0,
    max: 100,
    step: 1,
  },
  {
    key: 'resizeEvery',
    label: 'Recalcular el margen',
    title:
      'Antes de cada operación: cada entrada usa el % del saldo de ese momento, con lo ganado o perdido en la operación anterior (interés compuesto). Al empezar cada mes: el margen se calcula una vez al mes, después del depósito, y vale todo el mes.',
    options: RESIZE_OPTIONS,
    enabledIf: (form) => Number(form.marginPct) > 0,
  },
  {
    key: 'marginUsd',
    label: 'Margen mínimo ($)',
    title: 'El margen por operación nunca es menor que esto. Con 0% del saldo, es el margen de todas las operaciones.',
    min: 1,
    max: 1_000_000,
    step: 1,
  },
  { key: 'leverage', label: 'Apalancamiento (x)', min: 1, max: 125, integer: true },
  { key: 'feePct', label: 'Comisión por lado (%)', min: 0, max: 2, step: 0.01 },
];
// BTCUSDC cotiza en Binance desde el 15/12/2018: el historial llega como mucho hasta ahí
export const HISTORY_START = Date.UTC(2018, 11, 15) / 1000;
export const MAX_HISTORY_DAYS = Math.floor((Date.now() / 1000 - HISTORY_START) / 86_400);
export const DAYS_FIELD = {
  key: 'days',
  label: 'Historial (días)',
  title: `Días hasta hoy. BTCUSDC cotiza en Binance desde el 15/12/2018: como mucho ${MAX_HISTORY_DAYS} días. Todo el historial son ~${Math.round((MAX_HISTORY_DAYS * 288) / 1000)} descargas de velas (1 a 2 minutos; luego se reutilizan) y los cálculos tardan más.`,
  min: 1,
  max: MAX_HISTORY_DAYS,
  integer: true,
  shortcut: { label: 'desde 2018', value: MAX_HISTORY_DAYS },
};

/**
 * Valida un formulario de backtest y devuelve { params } o { error }.
 * Cada campo: `options` (lista), `check` (casilla) o número entre `min` y `max` (`integer`).
 * `enabledIf(form)`: el campo solo aplica (y se valida) con esa configuración; si no, vale `defaults`.
 */
export function parseFields(form, fields, defaults) {
  const params = {};
  for (const f of fields) {
    if (f.enabledIf && !f.enabledIf(form)) {
      params[f.key] = defaults[f.key];
      continue;
    }
    if (f.check) {
      params[f.key] = form[f.key] === true;
      continue;
    }
    if (f.options) {
      if (!f.options.some((o) => o.value === form[f.key])) return { error: `${f.label}: opción no válida` };
      params[f.key] = form[f.key];
      continue;
    }
    const v = Number(form[f.key]);
    if (form[f.key] === '' || !Number.isFinite(v) || v < f.min || v > f.max || (f.integer && !Number.isInteger(v))) {
      return { error: `${f.label}: debe ser ${f.integer ? 'un entero ' : ''}entre ${f.min} y ${f.max}` };
    }
    params[f.key] = v;
  }
  return { params };
}

/** Valores iniciales del formulario: texto para los campos numéricos y de lista. */
export const formFrom = (fields, defaults) =>
  Object.fromEntries(fields.map((f) => [f.key, f.check ? defaults[f.key] : String(defaults[f.key])]));
