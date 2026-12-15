import { useCallback, useEffect, useRef, useState } from 'react';
import { getBotPreview, getBotStatus, startBot, stopBot } from '../api/futures';

/**
 * Sección "Bot en vivo" del panel Operar: elige la estrategia del bot (SMA o SuperTrend 4h; nunca
 * los dos a la vez), lo enciende/apaga, muestra qué vería al próximo cierre de vela, sus últimas
 * evaluaciones y las operaciones que abrió o cerró.
 */
const STATUS_MS = 5_000;
const PREVIEW_MS = { sma: 15_000, supertrend: 60_000 };
const SIDE_LABEL = { long: 'LONG', short: 'SHORT' };
const TREND_LABEL = { long: 'alcista', short: 'bajista' };
const BOTS = [
  { value: 'sma', label: 'SMA · estrategia por defecto', title: 'estrategia por defecto' },
  { value: 'supertrend', label: 'SuperTrend 4h · salida al darse vuelta', title: 'SuperTrend 4h' },
];
const CHOICE_KEY = 'btc-sma-chart.botStrategy';
function savedChoice() {
  try {
    const v = localStorage.getItem(CHOICE_KEY);
    return BOTS.some((b) => b.value === v) ? v : 'sma';
  } catch {
    return 'sma';
  }
}

const px = (v) => (v == null ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
const usd = (v) => `$${v.toFixed(2)}`;
const hhmm = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dayHhmm = (sec) => new Date(sec * 1000).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const hhmmss = (ms) => new Date(ms).toLocaleTimeString();
const pad = (n) => String(n).padStart(2, '0');
function countdown(ms) {
  if (ms <= 0) return 'ahora';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function describeStrategy(p, maxMarginUsd) {
  const filters = ['15m', '1h', '4h', '1d'].filter((tf) => p[`filter${tf}`]);
  const sides = p.sides === 'both' ? 'Short y long' : p.sides === 'short' ? 'Solo short' : 'Solo long';
  return (
    `${sides}: toque de la SMA${p.smaPeriod} de ${p.mainTf} tras ${p.noTouchBars} velas sin tocarla y ${p.minDepthPct}% de recorrido` +
    `${filters.length ? `, filtro SMA${p.trendSmaPeriod} de ${filters.join(' y ')}` : ''}. TP ${p.tpPct}%, SL ${p.slPct}%, ${p.leverage}x aislado. ` +
    `${p.positionMode === 'total' ? 'Una operación abierta a la vez. ' : ''}` +
    `Margen ${p.marginPct}% del saldo (mín. $${p.marginUsd}${maxMarginUsd ? `, tope $${maxMarginUsd}` : ''}).`
  );
}

function describeSuperTrend(p, liq, maxMarginUsd) {
  const sides = p.sides === 'both' ? 'Short y long' : p.sides === 'short' ? 'Solo short' : 'Solo long';
  const filter = p.filterTf === '1d' ? 'diario' : `de ${p.filterTf}`;
  const liqText = liq ? ` (la liquidación con ${p.leverage}x está cerca de ${Math.min(liq.long, liq.short).toFixed(1)}%)` : '';
  return (
    `${sides}: entra al cierre de la vela de ${p.stTf} en que el SuperTrend(${p.stPeriod}, ${p.stMult}) se da vuelta, si el ` +
    `SuperTrend(${p.filterPeriod}, ${p.filterMult}) ${filter} (su última vela cerrada) apunta al mismo lado. Sale al cierre de la vela en que ` +
    `se da vuelta al otro lado, y si el filtro acompaña abre el contrario. Sin TP; stop de seguridad a ${p.stopPct}% en contra${liqText}. ` +
    `${p.leverage}x aislado, una operación a la vez. Margen ${p.marginPct}% del saldo al empezar cada mes ` +
    `(mín. $${p.marginUsd}${maxMarginUsd ? `, tope $${maxMarginUsd}` : ''}). Al encenderlo no entra hasta el próximo giro.`
  );
}

function Conditions({ signal, strategy }) {
  if (!signal) return null;
  const row = (side) => {
    const x = signal[side];
    if (!x) return null;
    if (!x.enabled) return <div key={side} className="tr-check muted">{SIDE_LABEL[side]}: desactivado</div>;
    const item = (ok, text) => (
      <span className={ok ? 'pos' : 'muted'}>
        {ok ? '✓' : '✗'} {text}
      </span>
    );
    return (
      <div key={side} className={`tr-check ${x.ok ? 'hit' : ''}`}>
        <b>{SIDE_LABEL[side]}</b> {item(x.touch, side === 'short' ? 'máximo toca la SMA' : 'mínimo toca la SMA')}{' '}
        {item(x.away >= strategy.noTouchBars, `${x.away} velas sin tocar (mín. ${strategy.noTouchBars})`)}{' '}
        {item(x.runPct >= strategy.minDepthPct, `recorrido ${x.runPct.toFixed(2)}% (mín. ${strategy.minDepthPct}%)`)}
        {x.filter !== null && <> {item(x.filter, `filtro ${signal.filters.join('+')} a favor`)}</>}
      </div>
    );
  };
  return (
    <>
      {row('short')}
      {row('long')}
    </>
  );
}

const Trend = ({ t }) => (t ? <b className={t === 'long' ? 'pos' : 'neg'}>{TREND_LABEL[t]} {t === 'long' ? '↑' : '↓'}</b> : <span className="muted">—</span>);

/** SuperTrend con la última vela de 4h cerrada y si la que está en formación cerrara ahora. */
function SuperTrendPreview({ preview }) {
  const c = preview.closed;
  const f = preview.forming;
  if (!c) return <p className="muted">Sin velas suficientes de 4h.</p>;
  return (
    <>
      <div>
        Última vela de 4h cerrada ({dayHhmm(c.candleTime)}–{hhmm(c.candleTime + 14_400)}): cierre <b>{px(c.price)}</b> · SuperTrend <Trend t={c.trend} /> (línea {px(c.line)})
        {c.flipped ? ', se dio vuelta en esa vela' : ''} · filtro diario <Trend t={c.filter?.trend} />
      </div>
      {f && (
        <div className="tr-check">
          Si la vela de {hhmm(f.candleTime)} cerrara ahora ({px(f.price)}):{' '}
          {!f.flipped ? (
            <span className="muted">
              seguiría {TREND_LABEL[f.trend]} (línea {px(f.line)}): sin entrada
            </span>
          ) : f.entry ? (
            <b className="pos">
              se daría vuelta a {TREND_LABEL[f.trend]} → cerraría la posición contraria y abriría {SIDE_LABEL[f.entry]}
            </b>
          ) : (
            <span className="tr-warn-text">
              se daría vuelta a {TREND_LABEL[f.trend]}: cerraría la posición contraria, pero no abriría (el filtro diario no acompaña)
            </span>
          )}
        </div>
      )}
    </>
  );
}

/** La posición que vigila el bot (leída de Binance al encender y en cada evaluación). */
function BotPosition({ p, kind }) {
  const st = kind === 'supertrend';
  const level = (v, name) => (v == null ? <span className="error">sin {name}</span> : `${name} ${px(v)}`);
  const healed = p.healed && !p.healed.error && !p.healed.busy;
  return (
    <div className="tr-bot-pos">
      Posición abierta: <b className={p.side === 'long' ? 'pos' : 'neg'}>{SIDE_LABEL[p.side]}</b> {p.size} BTC a {px(p.entryPrice)}
      {p.count > 1 ? ` (y ${p.count - 1} más)` : ''} · {!st || p.tp != null ? <>{level(p.tp, 'TP')} · </> : null}
      {level(p.sl, st ? 'stop' : 'SL')}
      {p.resumed && <span className="muted"> · retomada al encender</span>}
      {healed && <span className="muted"> · {st ? 'stop puesto' : 'TP/SL repuestos'} al encender</span>}
      {p.healed?.error && <span className="error"> · no se pudo poner el {st ? 'stop' : 'TP/SL'}: {p.healed.error}</span>}
      {st && p.againstTrend && (
        <div className="tr-warn-text">Va contra el SuperTrend de 4h: se cierra en la próxima evaluación (al cierre de la vela de 4h).</div>
      )}
      <div className="muted">
        {st ? 'Se cierra cuando el SuperTrend de 4h se da vuelta (o en el stop); mientras siga abierta no abre otra' : 'No abre otra hasta que se cierre'} (revisado{' '}
        {hhmmss(p.checkedAt)}; se vuelve a revisar en cada evaluación).
      </div>
    </div>
  );
}

const decisionTone = (d) =>
  d === 'abierta' || d.startsWith('cerrada')
    ? 'pos'
    : d === 'error' || d === 'tarde' || d === 'omitida'
      ? 'error'
      : d.startsWith('señal') || d.startsWith('giro') || d.startsWith('había')
        ? 'tr-warn-text'
        : 'muted';

function SmaEvaluations({ evaluations }) {
  return (
    <table className="bt-trades">
      <thead>
        <tr>
          <th>Vela</th>
          <th>Precio</th>
          <th>SMA</th>
          <th>Decisión</th>
        </tr>
      </thead>
      <tbody>
        {evaluations.map((e) => (
          <tr key={e.candleTime + e.decision} title={e.note ?? ''}>
            <td>
              {hhmm(e.candleTime)}
              <span className="muted bt-dur">{e.ms} ms</span>
            </td>
            <td>{px(e.signal?.price)}</td>
            <td>{px(e.signal?.sma)}</td>
            <td>
              <span className={decisionTone(e.decision)}>
                {e.decision}
                {e.signal?.side && e.decision !== 'sin señal' ? ` (${SIDE_LABEL[e.signal.side]})` : ''}
              </span>
              {e.order && (
                <span className="bt-dur">
                  {SIDE_LABEL[e.order.side]} {e.order.qty} BTC a {px(e.order.entryPrice)}
                  {e.sentBeforeClose === false ? ' · después del cierre' : ''}
                </span>
              )}
              {e.note && <span className="muted bt-dur">{e.note}</span>}
              {e.healed && <span className="bt-dur">TP/SL repuestos</span>}
              {e.closedMatches === false && (
                <span className="tr-warn-text bt-dur">al cerrar la vela: {e.closedSide ? `señal ${SIDE_LABEL[e.closedSide]}` : 'sin señal'}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const movePct = (c) => (c.entryPrice && c.exitPrice ? ((c.side === 'long' ? 1 : -1) * (c.exitPrice - c.entryPrice) * 100) / c.entryPrice : null);

function SuperTrendEvaluations({ evaluations }) {
  return (
    <table className="bt-trades">
      <thead>
        <tr>
          <th>Vela de 4h</th>
          <th>Cierre</th>
          <th>SuperTrend</th>
          <th>Filtro 1d</th>
          <th>Decisión</th>
        </tr>
      </thead>
      <tbody>
        {evaluations.map((e) => (
          <tr key={`${e.candleTime}-${e.startedAt}`} title={e.note ?? ''}>
            <td>
              {dayHhmm(e.candleTime)}
              <span className="muted bt-dur">
                {e.ms} ms{e.retry ? ` · reintento ${e.retry}` : ''}
              </span>
            </td>
            <td>{px(e.signal?.price)}</td>
            <td>
              <Trend t={e.signal?.trend} />
              {e.signal?.flipped && <span className="tr-warn-text"> giro</span>}
              <span className="muted bt-dur">{px(e.signal?.line)}</span>
            </td>
            <td>
              <Trend t={e.signal?.filter?.trend} />
            </td>
            <td>
              <span className={decisionTone(e.decision)}>{e.decision}</span>
              {e.closed?.closed?.map((c) => {
                const pct = movePct(c);
                return (
                  <span key={c.orderId} className="bt-dur">
                    cerró {SIDE_LABEL[c.side]} {c.qty} BTC a {px(c.exitPrice)}
                    {pct != null && <span className={pct >= 0 ? 'pos' : 'neg'}> ({pct >= 0 ? '+' : ''}{pct.toFixed(2)}% sin comisiones)</span>}
                  </span>
                );
              })}
              {e.order && (
                <span className="bt-dur">
                  abrió {SIDE_LABEL[e.order.side]} {e.order.qty} BTC a {px(e.order.entryPrice)}
                  {e.order.protection?.sl?.ok ? ` · stop ${px(e.order.protection.sl.price)}` : ''}
                  {e.order.protection?.sl && !e.order.protection.sl.ok && <span className="error"> · sin stop: {e.order.protection.sl.error}</span>}
                  {e.margin ? ` · margen ${usd(e.margin.margin)}` : ''}
                </span>
              )}
              {e.note && <span className="muted bt-dur">{e.note}</span>}
              {e.healed && <span className="bt-dur">stop repuesto</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function LiveBot({ hidden, env, live, configured, onActivity, onRunningChange }) {
  const [choice, setChoice] = useState(savedChoice);
  const [bot, setBot] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState(0); // hora de Binance − hora local
  const [, tick] = useState(0);

  // Con un bot encendido se muestra ese; apagados, el elegido
  const kind = bot?.running ? bot.kind : choice;
  const choose = (value) => {
    setChoice(value);
    setPreview(null);
    setError(null);
    try {
      localStorage.setItem(CHOICE_KEY, value);
    } catch {
      // sin localStorage: se elige igual, solo no se recuerda
    }
  };

  // Si hay un bot encendido (p. ej. desde otra pestaña), queda elegido ese
  useEffect(() => {
    if (bot?.running && bot.kind !== choice) setChoice(bot.kind);
  }, [bot, choice]);
  const runningKind = bot?.running ? bot.kind : null;
  useEffect(() => {
    onRunningChange?.(runningKind);
  }, [runningKind, onRunningChange]);

  const actionSeen = useRef(null); // para refrescar la cuenta cuando el bot abre o cierra una operación
  const loadBot = useCallback(async () => {
    try {
      const b = await getBotStatus(choice);
      const last = `${b.kind}|${b.evaluations.find((e) => e.order || e.closed)?.startedAt ?? b.trades[0]?.openedAt ?? ''}`;
      if (actionSeen.current?.startsWith(`${b.kind}|`) && last !== actionSeen.current) onActivity?.();
      actionSeen.current = last;
      setBot(b);
      if (b.serverNow) setOffset(b.serverNow - Date.now());
    } catch (e) {
      setError(e.message);
    }
  }, [onActivity, choice]);
  const loadPreview = useCallback(async () => {
    try {
      const p = await getBotPreview(kind);
      setPreview(p);
      setOffset(p.serverNow - Date.now());
    } catch (e) {
      setPreview({ error: e.message, kind });
    }
  }, [kind]);

  useEffect(() => {
    if (hidden) return undefined;
    loadBot();
    const a = setInterval(loadBot, STATUS_MS);
    const c = setInterval(() => tick((n) => n + 1), 1000);
    return () => [a, c].forEach(clearInterval);
  }, [hidden, loadBot]);
  useEffect(() => {
    if (hidden) return undefined;
    loadPreview();
    const b = setInterval(loadPreview, PREVIEW_MS[kind]);
    return () => clearInterval(b);
  }, [hidden, loadPreview, kind]);

  const act = async (fn) => {
    setBusy(true);
    setError(null);
    try {
      setBot(await fn());
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  const nowServer = Date.now() + offset;
  const shown = bot?.kind === kind ? bot : null;
  const running = shown?.running;
  const wrongEnv = running && shown.env !== env;
  const strategy = shown?.strategy;
  const st = kind === 'supertrend';
  const shownPreview = preview?.kind === kind ? preview : null;

  return (
    <>
      <h3 className="bt-subhead">Bot en vivo · {BOTS.find((b) => b.value === kind)?.title}</h3>
      <div className="tr-bot-choice">
        <label>
          Estrategia del bot{' '}
          <select value={kind} onChange={(e) => choose(e.target.value)} disabled={running || busy || confirming}>
            {BOTS.map((b) => (
              <option key={b.value} value={b.value}>
                {b.label}
              </option>
            ))}
          </select>
        </label>
        {running && <span className="muted"> · apágalo para cambiarla (nunca corren dos a la vez)</span>}
      </div>
      {strategy && (
        <p className="bt-rule muted">
          {st ? describeSuperTrend(strategy, shown.liquidationPct, shown.maxMarginUsd) : describeStrategy(strategy, shown.maxMarginUsd)}{' '}
          {st
            ? 'Evalúa 3 s después del cierre de cada vela de 4h (00, 04, 08, 12, 16 y 20 h UTC), con las velas de futuros.'
            : 'Evalúa 5 s antes del cierre de cada vela de 5m, con las velas de futuros.'}
        </p>
      )}
      <div className={`tr-card tr-bot ${running ? 'on' : ''}`}>
        <div>
          <span className={running ? 'tr-dot on' : 'tr-dot'} />{' '}
          {running ? (
            <>
              <b>Encendido</b> en {shown.env === 'live' ? <b className="neg">DINERO REAL</b> : 'DEMO'} desde {hhmmss(shown.startedAt)}
            </>
          ) : (
            <>
              <b>Apagado</b>
              {shown?.stopReason && <span className="muted"> ({shown.stopReason})</span>}
            </>
          )}
        </div>
        {running && shown.next && (
          <div className="muted">
            Próxima evaluación {hhmmss(shown.next.at)} (en {countdown(shown.next.at - nowServer)}) · vela de {st ? '4h de ' : ''}
            {hhmm(shown.next.candleTime)}
            {shown.next.retry ? ` · reintento ${shown.next.retry}` : ''} · operaciones hoy {shown.tradesToday}/{shown.maxTradesPerDay}
          </div>
        )}
        {running && st && shown.month && (
          <div className="muted">
            Margen de este mes: <b>{usd(shown.month.margin)}</b> ({strategy.marginPct}% de {usd(shown.month.wallet)} al empezar el mes, mín. $
            {strategy.marginUsd}
            {shown.month.capped ? `; limitado por el tope de $${shown.maxMarginUsd} (BINANCE_MAX_MARGIN_USD)` : ''})
          </div>
        )}
        {running && shown.position && <BotPosition p={shown.position} kind={kind} />}
        {wrongEnv && <p className="error">El bot corre en {shown.env} pero el servidor ahora está en {env}: apágalo y vuelve a encenderlo.</p>}
        {confirming ? (
          <div className="tr-confirm-row">
            <span>
              ¿Encender el bot de {st ? 'SuperTrend 4h' : 'la SMA'} en {live ? <b className="neg">DINERO REAL</b> : 'DEMO'}?{' '}
              {st
                ? 'Abrirá, cerrará y protegerá operaciones solo (no entra hasta el próximo giro), mientras npm run dev siga corriendo.'
                : 'Abrirá y protegerá operaciones solo, mientras npm run dev siga corriendo.'}
            </span>
            <button className={live ? 'tr-danger' : 'bt-run'} onClick={() => act(() => startBot(env, kind))} disabled={busy}>
              {busy ? 'Encendiendo…' : 'Sí, encender'}
            </button>
            <button className="bt-secondary" onClick={() => setConfirming(false)} disabled={busy}>
              No
            </button>
          </div>
        ) : (
          <div className="bt-actions">
            {running ? (
              <button className="tr-danger" onClick={() => act(stopBot)} disabled={busy}>
                Apagar bot
              </button>
            ) : (
              <button className="bt-run" onClick={() => setConfirming(true)} disabled={busy || !configured || !env}>
                Encender bot
              </button>
            )}
          </div>
        )}
        {error && <p className="error">{error}</p>}
      </div>

      {shownPreview && (
        <div className="tr-card">
          {shownPreview.error ? (
            <p className="error">{shownPreview.error}</p>
          ) : st ? (
            <SuperTrendPreview preview={shownPreview} />
          ) : (
            <>
              <div>
                Si la vela de {hhmm(shownPreview.candleTime)} cerrara ahora: precio <b>{px(shownPreview.signal.price)}</b> · SMA{strategy?.smaPeriod}{' '}
                {px(shownPreview.signal.sma)} →{' '}
                {shownPreview.signal.side ? (
                  <b className="pos">señal {SIDE_LABEL[shownPreview.signal.side]}</b>
                ) : (
                  <span className="muted">sin señal</span>
                )}
              </div>
              {strategy && <Conditions signal={shownPreview.signal} strategy={strategy} />}
            </>
          )}
        </div>
      )}

      {shown?.evaluations?.length > 0 && (
        <div className="bt-table-wrap bt-scroll">
          {st ? <SuperTrendEvaluations evaluations={shown.evaluations} /> : <SmaEvaluations evaluations={shown.evaluations} />}
        </div>
      )}
      {shown?.logFile && (
        <p className="muted bt-note">
          Cada evaluación se guarda en <code>{shown.logFile}</code>
          {shown.logError ? <span className="error"> (no se pudo escribir: {shown.logError})</span> : null}.
        </p>
      )}
    </>
  );
}
