/**
 * Un campo de los formularios de backtest (ver lib/form.js): lista, número o casilla. `field.shortcut`
 * ({ label, value }) agrega un atajo que pone ese valor, p. ej. "desde 2018" en el historial.
 * `onChange` recibe el valor como texto (en una casilla, true o false).
 */
export default function FormField({ field, value, onChange, disabled = false }) {
  const change = (e) => onChange(e.target.value);
  if (field.check) {
    return (
      <label className={`bt-check${disabled ? ' disabled' : ''}`} title={field.title}>
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} disabled={disabled} />
        {field.label}
      </label>
    );
  }
  return (
    <label className={disabled ? 'disabled' : undefined} title={field.title}>
      <span>
        {field.label}
        {field.shortcut && !disabled && (
          <button type="button" className="bt-shortcut" onClick={() => onChange(String(field.shortcut.value))}>
            {field.shortcut.label}
          </button>
        )}
      </span>
      {field.options ? (
        <select value={value} onChange={change} disabled={disabled}>
          {field.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          type="number"
          min={field.min}
          max={field.max}
          step={field.integer ? 1 : field.step}
          value={value}
          onChange={change}
          disabled={disabled}
        />
      )}
    </label>
  );
}
