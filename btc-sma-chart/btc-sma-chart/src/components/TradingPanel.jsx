import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cancelFuturesOrders,
  closeFuturesPosition,
  getFuturesStatus,
  openFuturesPosition,
  protectFuturesPosition,
} from '../api/futures';
import { DEFAULT_PARAMS } from '../lib/backtest';
import { SYMBOL, minQuantity, planOrder, protectionPrices } from '../lib/futures';
import { SUPERTREND_BOT } from '../lib/stLive';
import LiveBot from './LiveBot';

/**
 * Panel "Operar": conexión con Binance Futuros (BTCUSDC). Abre una posición a mercado con margen
 * aislado y TP/SL de cierre total, la muestra y la cierra. Las órdenes pasan por la API local
 * (server/futures), que tiene las keys y vuelve a validar todo antes de enviar.
 */
const REFRESH_MS = 10_000;
const INITIAL_FORM = {
  side: 'long',
  marginUsd: String(DEFAULT_PARAMS.marginUsd),
  leverage: String(DEFAULT_PARAMS.leverage),
  tpPct: String(DEFAULT_PARAMS.tpPct),
  slPct: String(DEFAULT_PARAMS.slPct),
};
const SIDE_LABEL = { long: 'LONG', short: 'SHORT' };

const usd = (v, digits = 2) =>
  v == null || Number.isNaN(v)
    ? '—'
    : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const pnl = (v) => (v == null ? '—' : `${v > 0 ? '+' : ''}${usd(v)}`);
const px = (v) => (v == null ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
const tone = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const time = (ms) => new Date(ms).toLocaleTimeString();

function Setup({ status }) {
  const live = status.env === 'live';
  return (
    <div className="tr-card tr-setup">
      <p>
        <strong>Falta conectar tu cuenta</strong> ({status.missing.join(' y ')}).
      </p>
      <ol>
        {live ? (
          <li>
            Crea una API key en binance.com → API Management con permiso de <b>Futuros</b>, <b>sin retiros</b> y
            restringida a la IP de tu equipo.
          </li>
        ) : (
          <li>
            Crea una API key de <b>Demo Trading</b> en demo.binance.com (Futuros → API Management). Es dinero ficticio
            con precios reales.
          </li>
        )}
        <li>
          En <code>.env.local</code> (carpeta del proyecto; si no existe, copia <code>.env.example</code>) reemplaza los
          valores <code>PON_AQUI_…</code> por la key y el secret. No los pegues en un chat ni en el código.
        </li>
        <li>Pulsa “Actualizar”.</li>
      </ol>
    </div>
  );
}

function Field({ label, value, onChange, ...rest }) {
  return (
    <label>
      <span>{label}</span>
      <input type="number" value={value} onChange={(e) => onChange(e.target.value)} {...rest} />
    </label>
  );
}

function LogEntry({ entry }) {
  return (
    <li className={entry.ok ? '' : 'error'}>
      <span className="muted">{time(entry.at)}</span> {entry.text}
      {entry.details?.map((d, i) => (
        <span key={i} className={`tr-detail ${d.ok === false ? 'error' : ''}`}>
          {d.text}
        </span>
      ))}
    </li>
  );
}

function describeProtection(protection) {
  return ['tp', 'sl']
    .filter((k) => protection?.[k])
    .map((k) => {
      const p = protection[k];
      const name = k.toUpperCase();
      return p.ok
        ? { ok: true, text: `${name} en ${px(p.price)} puesto` }
        : { ok: false, text: `${name} en ${px(p.price)} NO se pudo poner: ${p.error}` };
    });
}

export default function TradingPanel({ hidden }) {
  const [status, setStatus] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [form, setForm] = useState(INITIAL_FORM);
  const [review, setReview] = useState(null); // orden congelada esperando confirmación
  const [confirmClose, setConfirmClose] = useState(false);
  const [busy, setBusy] = useState(null);
  const [log, setLog] = useState([]);
  const [botKind, setBotKind] = useState(null); // bot encendido: 'sma', 'supertrend' o null

  const refresh = useCallback(async () => {
    try {
      setStatus(await getFuturesStatus());
      setLoadError(null);
      setUpdatedAt(Date.now());
    } catch (e) {
      setLoadError(e.message);
    }
  }, []);

  useEffect(() => {
    if (hidden) return undefined;
    refresh();
    const id = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(id);
  }, [hidden, refresh]);

  const env = status?.env;
  const live = env === 'live';
  const filters = status?.filters?.ok ? status.filters.value : null;
  const price = status?.market?.ok ? status.market.value.markPrice : null;
  const account = status?.account?.ok ? status.account.value : null;
  const balance = status?.balance?.ok ? status.balance.value : null;
  const positions = status?.positions?.ok ? status.positions.value : null;
  const algoOrders = status?.algoOrders?.ok ? status.algoOrders.value : [];
  const orders = status?.orders?.ok ? status.orders.value : [];
  const symbolConfig = status?.config?.ok ? status.config.value : null;
  const privateError = status?.configured
    ? ['account', 'balance', 'positions', 'config', 'orders', 'algoOrders'].map((k) => status[k]).find((x) => x && !x.ok)?.error
    : null;
  const publicError = [status?.filters, status?.market].find((x) => x && !x.ok)?.error;
  const position = positions?.[0] ?? null;
  const tp = algoOrders.find((o) => o.type === 'TAKE_PROFIT_MARKET' || o.type === 'TAKE_PROFIT');
  const sl = algoOrders.find((o) => o.type === 'STOP_MARKET' || o.type === 'STOP');
  const pendingOrders = orders.length + algoOrders.length;
  // Con el bot de SuperTrend encendido la posición no lleva TP (sale al darse vuelta), solo su stop
  const stBot = botKind === 'supertrend';

  const numbers = {
    marginUsd: Number(form.marginUsd),
    leverage: Number(form.leverage),
    tpPct: Number(form.tpPct) || 0,
    slPct: Number(form.slPct) || 0,
  };
  const plan = useMemo(() => {
    if (!filters || !price || !status) return null;
    const { marginUsd, leverage, tpPct, slPct } = numbers;
    const errors = [];
    if (!(marginUsd > 0)) errors.push('Indica el margen en dólares.');
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > status.maxLeverage) {
      errors.push(`El apalancamiento va de 1 a ${status.maxLeverage}.`);
    }
    if (tpPct < 0 || slPct < 0 || tpPct > 100 || slPct > 100) errors.push('TP y SL van de 0 a 100%.');
    if (errors.length) return { errors, warnings: [] };
    const p = planOrder({
      side: form.side,
      marginUsd,
      leverage,
      slPct,
      price,
      filters,
      availableUsd: balance?.available ?? null,
      maxMarginUsd: status.maxMarginUsd,
    });
    const prices = protectionPrices({ side: form.side, entryPrice: price, tpPct, slPct, tickSize: filters.tickSize });
    const dir = form.side === 'long' ? 1 : -1;
    return { ...p, prices, liqPrice: price * (1 - (dir * p.liqPct) / 100), price, leverage, tpPct, slPct };
  }, [filters, price, status, form, balance]);

  const blockers = [];
  if (status && !status.configured) blockers.push('Conecta tu cuenta primero.');
  if (account?.multiAssets) blockers.push('Desactiva el modo multi-activos en Binance para usar margen aislado.');
  if (account && account.canTrade === false) blockers.push('La cuenta o la key no tiene permiso para operar futuros.');
  if (position) blockers.push('Ya hay una posición abierta: ciérrala antes de abrir otra.');
  else if (pendingOrders) blockers.push('Hay órdenes abiertas de una posición anterior: cancélalas antes.');
  if (privateError) blockers.push('No se pudo leer la cuenta.');
  const canReview = plan && !plan.errors.length && !blockers.length;

  const addLog = (entry) => setLog((l) => [{ at: Date.now(), ...entry }, ...l].slice(0, 30));
  const run = async (label, fn, describe) => {
    setBusy(label);
    try {
      addLog({ ok: true, ...describe(await fn()) });
    } catch (e) {
      addLog({ ok: false, text: `${label}: ${e.message}` });
    } finally {
      setBusy(null);
      setReview(null);
      setConfirmClose(false);
      refresh();
    }
  };

  const update = (key) => (value) => {
    setForm((f) => ({ ...f, [key]: value }));
    setReview(null);
  };

  const sendOrder = () =>
    run(
      'Abrir',
      () =>
        openFuturesPosition({
          env,
          side: review.side,
          qty: review.qty,
          leverage: review.leverage,
          tpPct: review.tpPct,
          slPct: review.slPct,
        }),
      (r) => ({
        text: `Abierto ${SIDE_LABEL[r.side]} ${r.qty} BTC a ${px(r.entryPrice)} (${r.leverage}x aislado, orden ${r.orderId})`,
        details: describeProtection(r.protection),
      }),
    );
  const closeNow = () =>
    run(
      'Cerrar',
      () => closeFuturesPosition(env),
      (r) => ({
        text: r.closed.length
          ? r.closed
              .map((c) => {
                const dir = c.side === 'long' ? 1 : -1;
                const gross = c.exitPrice && c.entryPrice ? dir * (c.exitPrice - c.entryPrice) * Number(c.qty) : null;
                return `Cerrado ${SIDE_LABEL[c.side]} ${c.qty} BTC a ${px(c.exitPrice)} (${pnl(gross)} antes de comisiones)`;
              })
              .join(' · ')
          : 'No había posición abierta',
        details: r.cancelled.ok ? [{ text: 'TP/SL cancelados' }] : r.cancelled.errors.map((e) => ({ ok: false, text: e })),
      }),
    );
  const cancelAll = () =>
    run('Cancelar órdenes', () => cancelFuturesOrders(env), (r) => ({
      text: r.ok ? 'Órdenes de BTCUSDC canceladas' : 'Cancelación incompleta',
      details: r.errors.map((e) => ({ ok: false, text: e })),
    }));
  const protect = () =>
    run(
      'Poner TP/SL',
      () => protectFuturesPosition({ env, tpPct: numbers.tpPct, slPct: numbers.slPct }),
      (r) => ({ text: `TP/SL para el ${SIDE_LABEL[r.side]} con entrada ${px(r.entryPrice)}`, details: describeProtection(r.protection) }),
    );
  const protectStop = () =>
    run(
      'Poner stop',
      () => protectFuturesPosition({ env, tpPct: 0, slPct: SUPERTREND_BOT.stopPct }),
      (r) => ({ text: `Stop de ${SUPERTREND_BOT.stopPct}% para el ${SIDE_LABEL[r.side]} con entrada ${px(r.entryPrice)}`, details: describeProtection(r.protection) }),
    );

  return (
    <aside className="backtest trading" hidden={hidden}>
      <h2>
        Operar · Binance Futuros {SYMBOL}{' '}
        {env && <span className={`tr-env ${env}`}>{live ? 'DINERO REAL' : 'DEMO'}</span>}
      </h2>
      <p className="bt-rule muted">
        Una posición a la vez, a mercado, con margen aislado y TP/SL de cierre total sobre el último precio (como el
        backtest). Las abre el bot en vivo (SMA o SuperTrend 4h), o tú a mano.
      </p>

      {loadError && <p className="error">{loadError}</p>}
      {publicError && <p className="error">{publicError}</p>}
      {status && !status.configured && <Setup status={status} />}

      {price != null && filters && (
        <p className="tr-market">
          Mark <b>{px(price)}</b>
          {status.market.value.fundingRate != null && (
            <span className="muted">
              {' '}
              · funding {(status.market.value.fundingRate * 100).toFixed(4)}% (próximo {time(status.market.value.nextFundingTime)})
            </span>
          )}
          <span className="muted bt-dur">
            Mínimo por orden en este entorno: {minQuantity(filters, price)} BTC ({filters.minNotional} {filters.marginAsset} de
            valor) · servidor {status.host}
          </span>
        </p>
      )}

      {privateError && <p className="error">No se pudo leer la cuenta: {privateError}</p>}

      {status?.configured && (balance || account) && (
        <div className="bt-summary">
          <dl>
            <dt>Saldo {balance?.asset}</dt>
            <dd>
              {usd(balance?.wallet)} <span className="muted">(disponible {usd(balance?.available)})</span>
            </dd>
            <dt>Modo de posición</dt>
            <dd>{account ? (account.hedgeMode ? 'Cobertura (hedge)' : 'Una dirección (one-way)') : '—'}</dd>
            <dt>{SYMBOL} en Binance</dt>
            <dd>
              {symbolConfig ? `${symbolConfig.marginType === 'ISOLATED' ? 'aislado' : 'cruzado'} · ${symbolConfig.leverage}x` : '—'}
            </dd>
          </dl>
          {account?.multiAssets && (
            <p className="error">
              La cuenta está en modo multi-activos (solo margen cruzado). Desactívalo en Binance → Futuros → Preferencias.
            </p>
          )}
        </div>
      )}

      {position && (
        <>
          <h3 className="bt-subhead">Posición abierta</h3>
          <div className="tr-card">
            <div>
              <span className={`tr-side-tag ${position.side}`}>{SIDE_LABEL[position.side]}</span> {position.size} BTC
              <span className="muted"> · valor {usd(Math.abs(position.notional ?? position.size * (position.markPrice ?? 0)))}</span>
            </div>
            <dl className="tr-dl">
              <dt>Entrada</dt>
              <dd>{px(position.entryPrice)}</dd>
              <dt>Mark</dt>
              <dd>{px(position.markPrice)}</dd>
              <dt>Ganancia sin realizar</dt>
              <dd className={tone(position.unrealizedPnl)}>
                {pnl(position.unrealizedPnl)}
                {position.margin ? ` (${((position.unrealizedPnl / position.margin) * 100).toFixed(1)}% del margen)` : ''}
              </dd>
              <dt>Margen</dt>
              <dd>{usd(position.margin)}</dd>
              <dt>Liquidación</dt>
              <dd className="neg">{px(position.liquidationPrice)}</dd>
              <dt>TP</dt>
              <dd className={tp ? 'pos' : stBot ? 'muted' : 'error'}>{tp ? px(tp.triggerPrice) : stBot ? 'sin TP (sale al darse vuelta)' : 'sin TP'}</dd>
              <dt>SL</dt>
              <dd className={sl ? 'neg' : 'error'}>{sl ? px(sl.triggerPrice) : 'sin SL'}</dd>
            </dl>
            {stBot && (
              <p className="muted">
                La maneja el bot de SuperTrend: la cierra cuando el SuperTrend de 4h se da vuelta y tiene un stop de seguridad a{' '}
                {SUPERTREND_BOT.stopPct}% de la entrada.
                {!sl && <span className="error"> Le falta el stop: “Poner stop” lo pone ya (el bot también lo repone en su próxima evaluación).</span>}
              </p>
            )}
            {!stBot && (!tp || !sl) && (
              <p className="error">
                Falta {!tp && !sl ? 'el TP y el SL' : !tp ? 'el TP' : 'el SL'}. “Poner TP/SL” los pone con el {numbers.tpPct}% / {numbers.slPct}% del
                formulario desde la entrada.
              </p>
            )}
            {confirmClose ? (
              <div className="tr-confirm-row">
                <span>
                  ¿Cerrar {position.size} BTC a mercado{live ? ' con dinero REAL' : ''}?
                </span>
                <button className="tr-danger" onClick={closeNow} disabled={!!busy}>
                  Sí, cerrar
                </button>
                <button className="bt-secondary" onClick={() => setConfirmClose(false)} disabled={!!busy}>
                  No
                </button>
              </div>
            ) : (
              <div className="bt-actions">
                <button className="tr-danger" onClick={() => setConfirmClose(true)} disabled={!!busy}>
                  Cerrar a mercado
                </button>
                {stBot ? (
                  !sl && (
                    <button className="bt-secondary" onClick={protectStop} disabled={!!busy}>
                      Poner stop de {SUPERTREND_BOT.stopPct}%
                    </button>
                  )
                ) : (
                  <button className="bt-secondary" onClick={protect} disabled={!!busy}>
                    {tp || sl ? 'Rehacer TP/SL' : 'Poner TP/SL'}
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {!position && pendingOrders > 0 && (
        <div className="tr-card">
          <p>
            Hay {pendingOrders} orden(es) abierta(s) de {SYMBOL} sin posición (por ejemplo, el TP/SL de una posición ya cerrada).
          </p>
          <button className="bt-secondary" onClick={cancelAll} disabled={!!busy}>
            Cancelar órdenes abiertas
          </button>
        </div>
      )}

      <LiveBot hidden={hidden} env={env} live={live} configured={!!status?.configured} onActivity={refresh} onRunningChange={setBotKind} />

      <h3 className="bt-subhead">Nueva operación manual</h3>
      <div className="tr-sides">
        {['long', 'short'].map((s) => (
          <button key={s} className={form.side === s ? `active ${s}` : ''} onClick={() => update('side')(s)}>
            {s === 'long' ? 'Long (compra)' : 'Short (venta)'}
          </button>
        ))}
      </div>
      <div className="bt-form">
        <Field label="Margen ($)" value={form.marginUsd} onChange={update('marginUsd')} min="1" step="1" />
        <Field label="Apalancamiento (x)" value={form.leverage} onChange={update('leverage')} min="1" max={status?.maxLeverage ?? 20} step="1" />
        <Field label="TP (% del precio, 0 = sin TP)" value={form.tpPct} onChange={update('tpPct')} min="0" step="0.1" />
        <Field label="SL (% del precio, 0 = sin SL)" value={form.slPct} onChange={update('slPct')} min="0" step="0.1" />
      </div>

      {plan && !plan.errors.length && (
        <p className="tr-preview">
          {plan.qty} BTC ≈ {usd(plan.notional)} de posición · margen {usd(plan.margin)} · comisión ≈ {usd(plan.feeUsd)}
          <span className="muted bt-dur">
            Con el precio de ahora: TP ≈ {plan.prices.tp ? px(Number(plan.prices.tp)) : '—'} · SL ≈ {plan.prices.sl ? px(Number(plan.prices.sl)) : '—'} ·
            liquidación ≈ {px(plan.liqPrice)}
          </span>
        </p>
      )}
      {plan?.errors.map((e) => (
        <p key={e} className="error">
          {e}
        </p>
      ))}
      {plan?.warnings.map((w) => (
        <p key={w} className="tr-warn">
          {w}
        </p>
      ))}
      {blockers.map((b) => (
        <p key={b} className="muted">
          {b}
        </p>
      ))}

      {review ? (
        <div className={`tr-confirm ${env}`}>
          <strong>
            {live ? 'DINERO REAL · ' : 'Demo · '}
            {SIDE_LABEL[review.side]} {review.qty} BTC a mercado
          </strong>
          <dl className="tr-dl">
            <dt>Valor de la posición</dt>
            <dd>≈ {usd(review.notional)}</dd>
            <dt>Margen (aislado, {review.leverage}x)</dt>
            <dd>≈ {usd(review.margin)}</dd>
            <dt>TP</dt>
            <dd>{review.prices.tp ? `≈ ${px(Number(review.prices.tp))} (${review.tpPct}%)` : 'sin TP'}</dd>
            <dt>SL</dt>
            <dd>{review.prices.sl ? `≈ ${px(Number(review.prices.sl))} (${review.slPct}%)` : 'sin SL'}</dd>
            <dt>Liquidación</dt>
            <dd>≈ {px(review.liqPrice)}</dd>
          </dl>
          <p className="muted">
            Se pone {SYMBOL} en margen aislado a {review.leverage}x y se envía la orden. TP y SL se calculan con el precio
            real de entrada.
          </p>
          <div className="bt-actions">
            <button className={live ? 'tr-danger' : 'bt-run'} onClick={sendOrder} disabled={!!busy}>
              {busy === 'Abrir' ? 'Enviando…' : live ? 'Enviar con dinero REAL' : 'Confirmar y enviar'}
            </button>
            <button className="bt-secondary" onClick={() => setReview(null)} disabled={!!busy}>
              Cancelar
            </button>
          </div>
        </div>
      ) : (
        <div className="bt-actions">
          <button className="bt-run" onClick={() => setReview({ ...plan, side: form.side })} disabled={!canReview || !!busy}>
            Revisar orden
          </button>
        </div>
      )}

      {log.length > 0 && (
        <>
          <h3 className="bt-subhead">Registro de esta sesión</h3>
          <ul className="tr-log">
            {log.map((entry) => (
              <LogEntry key={entry.at + entry.text} entry={entry} />
            ))}
          </ul>
        </>
      )}

      <p className="muted bt-note">
        {updatedAt ? `Actualizado ${time(updatedAt)} · cada ${REFRESH_MS / 1000} s` : 'Conectando…'}{' '}
        <button className="bt-link" onClick={refresh} disabled={!!busy}>
          Actualizar
        </button>
      </p>
    </aside>
  );
}
