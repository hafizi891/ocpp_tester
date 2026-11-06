import { useContext, useEffect, useState } from 'react';
import { api, siteCommand } from '../api';
import { LiveContext, useLiveEvent, useResource, useTick } from '../hooks';
import {
  ChargeFlow, chargerState, Confirm, Dialog, Empty, ErrorBox, Field, fmtAgo, fmtDateTime, fmtDuration, fmtKw, fmtKwh,
  Loading, OneTimeSecret, StateMark, useAction,
} from '../ui';
import { can } from '../perm';
import ChargerConfig from './ChargerConfig';

// One charger: what it is doing now, the everyday controls, and its OCPP log.

function Controls({ c, home, session, canRestart }) {
  const [run, busy] = useAction();
  const [kw, setKw] = useState('');
  const [limit, setLimit] = useState(null);
  const [restarting, setRestarting] = useState(false);
  const online = c.connectionState === 'connected';
  const send = (body, done) => run(() => siteCommand(home, { charge_point: c.id, ...body }), r => r.msg || done);

  async function checkLimit() {
    const r = await run(() => siteCommand(home, { cmd: 'ocpp.schedule', charge_point: c.id }));
    if (r) setLimit(r.data);
  }

  if (!online) return null;   // the status card says why there are no controls

  return (
    <section className="panel" aria-labelledby="h-controls">
      <h2 id="h-controls" className="section-title">Controls</h2>
      <div className="actions-left">
        {session
          ? <button className="btn" disabled={busy} onClick={() => send({ cmd: 'ocpp.stop' })}>Stop charging</button>
          : <button className="btn btn-primary" disabled={busy || c.status === 'fault'} onClick={() => send({ cmd: 'ocpp.start' })}>Start charging</button>}
        <span className="hint">A start from here uses the card GUEST.</span>
      </div>

      <div className="panel-sub">
        <h3>Session power limit</h3>
        <form className="inline-form" onSubmit={e => { e.preventDefault(); send({ cmd: 'ocpp.set_limit', kw: Number(kw), phases: c.phases || 3 }); }}>
          <Field label="Limit (kW)">
            {id => <input id={id} type="number" min="1" max={c.maxKw} step="0.1" value={kw} onChange={e => setKw(e.target.value)} required />}
          </Field>
          <button className="btn" disabled={busy}>Set limit</button>
        </form>
        <div className="actions-left">
          <button className="btn btn-ghost" disabled={busy} onClick={checkLimit}>Check current limit</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => send({ cmd: 'ocpp.clear_limit', which: 'session' })}>Remove limit</button>
        </div>
        {limit && (
          <p className="quiet" role="status">
            {limit.limited
              ? `Limited to ${fmtKw((limit.periods[0]?.limit || 0) / (limit.unit === 'W' ? 1000 : 1))} ${limit.unit === 'W' ? 'kW' : 'A'} right now.`
              : 'No limit: the charger can use its full power.'}
          </p>
        )}
      </div>

      {canRestart && (
        <div className="panel-sub">
          <div className="actions-left">
            <button className="btn" disabled={busy} onClick={() => setRestarting(true)}>Restart charger</button>
            <span className="hint">A soft restart; it reconnects within a minute or two.</span>
          </div>
        </div>
      )}

      <Confirm open={restarting} title="Restart the charger?" confirmLabel="Restart" busy={busy}
        onClose={() => setRestarting(false)}
        onConfirm={() => send({ cmd: 'ocpp.reset', type: 'Soft', confirm: true }).then(() => setRestarting(false))}>
        <p>{session ? 'A car is charging. The session ends when the charger restarts.' : 'The charger is unavailable for a minute or two.'}</p>
      </Confirm>
    </section>
  );
}

function ChargerSettings({ c, onChanged }) {
  const [run, busy] = useAction();
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ name: c.name, maxKw: String(c.maxKw), phases: String(c.phases || 3) });
  const [newPassword, setNewPassword] = useState(null);
  const [askPassword, setAskPassword] = useState(false);
  const [removing, setRemoving] = useState(false);

  async function save(e) {
    e.preventDefault();
    const r = await run(() => api(`/chargers/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: { name: f.name.trim(), maxKw: Number(f.maxKw), phases: Number(f.phases) } }), 'Charger saved');
    if (r) { setEditing(false); onChanged(r); }
  }

  return (
    <section className="panel" aria-labelledby="h-settings">
      <div className="panel-head">
        <h2 id="h-settings" className="section-title">Setup</h2>
        <button className="btn btn-small" onClick={() => { setF({ name: c.name, maxKw: String(c.maxKw), phases: String(c.phases || 3) }); setEditing(true); }}>Edit</button>
      </div>
      <dl className="facts-grid">
        <div><dt>Max power (hard limit)</dt><dd>{fmtKw(c.maxKw)} kW</dd></div>
        <div><dt>Wired for</dt><dd>{(c.phases || 3) === 1 ? '1 phase' : '3 phases'}</dd></div>
        <div><dt>OCPP password</dt><dd>{c.hasPassword ? 'set' : 'not set, so it cannot connect'}</dd></div>
        <div><dt>Last restart</dt><dd>{c.lastBoot ? fmtDateTime(c.lastBoot) : 'not yet'}</dd></div>
      </dl>
      <div className="panel-sub">
        <div className="actions-left">
          <button className="btn" onClick={() => setAskPassword(true)}>New charger password</button>
          <button className="btn btn-ghost" onClick={() => setRemoving(true)}>Remove charger</button>
        </div>
      </div>

      <Dialog title="Charger settings" open={editing} onClose={() => setEditing(false)}>
        <form className="stack" onSubmit={save}>
          <Field label="Name">{id => <input id={id} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} required maxLength={80} />}</Field>
          <div className="row-2">
            <Field label="Maximum power (kW)" hint="The most this charger may ever draw (its circuit breaker). Sent to the charger as a hard limit at every start.">{id => <input id={id} type="number" min="1" max="350" step="0.1" value={f.maxKw} onChange={e => setF({ ...f, maxKw: e.target.value })} required />}</Field>
            <Field label="Wired for">{id => <select id={id} value={f.phases} onChange={e => setF({ ...f, phases: e.target.value })}><option value="1">1 phase</option><option value="3">3 phases</option></select>}</Field>
          </div>
          <div className="actions">
            <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>Save</button>
          </div>
        </form>
      </Dialog>

      <Confirm open={askPassword} title="Give the charger a new password?" confirmLabel="Make new password" busy={busy}
        onClose={() => setAskPassword(false)}
        onConfirm={async () => {
          const r = await run(() => api(`/chargers/${encodeURIComponent(c.id)}/password`, { method: 'POST' }));
          setAskPassword(false);
          if (r) setNewPassword(r);
        }}>
        <p>The charger disconnects now and cannot reconnect until the new password is entered in its OCPP settings.</p>
      </Confirm>

      <Dialog title="New charger password" open={Boolean(newPassword)} onClose={() => setNewPassword(null)}>
        {newPassword && (
          <div className="stack">
            <p>Enter this in the charger now. It is shown only once.</p>
            <OneTimeSecret label="Server address" value={newPassword.url} />
            <OneTimeSecret label="Password" value={newPassword.password} />
            <div className="actions"><button className="btn btn-primary" onClick={() => setNewPassword(null)}>Done</button></div>
          </div>
        )}
      </Dialog>

      <Confirm open={removing} title={`Remove ${c.name}?`} confirmLabel="Remove charger" danger busy={busy}
        onClose={() => setRemoving(false)}
        onConfirm={async () => {
          const r = await run(() => api(`/chargers/${encodeURIComponent(c.id)}`, { method: 'DELETE' }), 'Charger removed');
          if (r) window.location.hash = `#/homes/${c.homeId}`;
        }}>
        <p>It is disconnected and can no longer connect. Its past sessions stay in the home's history.</p>
      </Confirm>
    </section>
  );
}

// The charger's latest MeterValues, per phase (backend ocpp/meter.js). Chargers usually send them
// every few seconds while charging only, so outside a session this is the last one.
const fmt = (v, digits = 1) => (v == null ? '-' : Number(v).toFixed(digits));
function LiveMeter({ c }) {
  const m = c.meter;
  if (!m) return null;
  const phases = Object.entries(m.phases || {});
  const t = m.total || {};
  const extra = [
    t.energy_kwh != null && ['Meter reading', `${fmt(t.energy_kwh, 2)} kWh`],
    t.current_offered != null && ['Current offered to the car', `${fmt(t.current_offered)} A`],
    t.temperature_c != null && ['Charger temperature', `${fmt(t.temperature_c, 0)} °C`],
    t.soc_pct != null && ['Car battery', `${fmt(t.soc_pct, 0)} %`],
    t.frequency_hz != null && ['Frequency', `${fmt(t.frequency_hz, 2)} Hz`],
  ].filter(Boolean);
  return (
    <section className="panel" aria-labelledby="h-meter">
      <div className="panel-head">
        <h2 id="h-meter" className="section-title">Live meter</h2>
        <span className="tiny">measured {fmtAgo(m.at)}{c.status !== 'active' ? ', during the last charge' : ''}</span>
      </div>
      {phases.length > 0 ? (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Phase</th><th scope="col" className="num">Voltage</th><th scope="col" className="num">Current</th><th scope="col" className="num">Power</th></tr></thead>
            <tbody>
              {phases.map(([name, p]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td className="num">{fmt(p.voltage)} V</td>
                  <td className="num">{fmt(p.current)} A</td>
                  {/* A single-phase charger often sends only its total: that is this phase's power */}
                  <td className="num">{(p.power_kw ?? (phases.length === 1 ? t.power_kw : null)) == null ? '-' : `${fmt(p.power_kw ?? t.power_kw, 2)} kW`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <dl className="facts-grid">
          <div><dt>Voltage</dt><dd>{fmt(t.voltage)} V</dd></div>
          <div><dt>Current</dt><dd>{fmt(t.current)} A</dd></div>
          <div><dt>Power</dt><dd>{t.power_kw == null ? '-' : `${fmt(t.power_kw, 2)} kW`}</dd></div>
        </dl>
      )}
      {(phases.length > 0 && t.power_kw != null) || extra.length ? (
        <dl className="facts-grid">
          {phases.length > 0 && t.power_kw != null && <div><dt>Total power</dt><dd>{fmt(t.power_kw, 2)} kW</dd></div>}
          {extra.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      ) : null}
    </section>
  );
}

function OcppLog({ c }) {
  const live = useContext(LiveContext);
  const log = useResource(() => api(`/chargers/${encodeURIComponent(c.id)}/messages?limit=60`), [c.id]);
  const [open, setOpen] = useState(null);
  const [all, setAll] = useState(false);

  useEffect(() => {
    const s = live?.socket;
    if (!s) return undefined;
    const watch = () => s.emit('watch', c.id);
    watch();
    s.on('connect', watch);
    return () => { s.off('connect', watch); s.emit('unwatch'); };
  }, [live?.socket, c.id]);
  useLiveEvent('message', m => m.chargePointId === c.id && log.setData(d => [{ ...m, id: `live-${m.ts}-${Math.random()}` }, ...(d || [])].slice(0, 200)));

  return (
    <section className="panel" aria-labelledby="h-log">
      <div className="panel-head">
        <h2 id="h-log" className="section-title">OCPP messages</h2>
        {log.data?.length > 15 && <button className="btn btn-small btn-ghost" onClick={() => setAll(!all)}>{all ? 'Show the latest 15' : `Show all ${log.data.length}`}</button>}
      </div>
      {log.error && !log.data && <ErrorBox error={log.error} retry={log.reload} />}
      {!log.data && !log.error && <Loading what="messages" />}
      {log.data && log.data.length === 0 && <Empty title="No messages yet">They appear here as soon as the charger connects.</Empty>}
      {log.data && log.data.length > 0 && (
        <ol className="log">
          {(all ? log.data : log.data.slice(0, 15)).map(m => (
            <li key={m.id} className={`log-row log-${m.direction}`}>
              <button className="log-line" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>
                <span className="log-time">{new Date(m.ts).toLocaleTimeString()}</span>
                <span className="log-dir">{m.direction === 'inbound' ? 'from charger' : m.direction === 'outbound' ? 'to charger' : m.direction}</span>
                <span className="log-action">{m.action}</span>
              </button>
              {open === m.id && <pre className="log-payload">{JSON.stringify(m.payload, null, 2)}</pre>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export default function Charger({ id, user }) {
  useTick(15_000);
  const charger = useResource(() => api(`/chargers/${encodeURIComponent(id)}`), [id]);
  const home = useResource(() => (charger.data ? api(`/homes/${charger.data.homeId}`) : Promise.resolve(null)), [charger.data?.homeId]);
  const sessions = useResource(() => api(`/sessions?chargerId=${encodeURIComponent(id)}&limit=1`), [id]);

  useLiveEvent('charger', c => c.id === id && charger.setData(c));
  useLiveEvent('session', s => s.chargerId === id && sessions.setData([s]));

  // Drivers use their home page; this page is for staff
  useEffect(() => {
    if (user.role === 'driver' && charger.data) window.location.replace(`#/homes/${charger.data.homeId}`);
  }, [user.role, charger.data]);

  if (charger.error && !charger.data) return <ErrorBox error={charger.error} retry={charger.reload} />;
  if (home.error && !home.data) return <ErrorBox error={home.error} retry={home.reload} />;
  if (!charger.data || !home.data) return <Loading what="charger" />;
  const c = charger.data;
  const st = chargerState(c);
  const session = sessions.data?.[0]?.status === 'charging' ? sessions.data[0] : null;

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <a className="crumb" href={`#/homes/${home.data.id}`}>{home.data.name}</a>
          <h1>{c.name}</h1>
          <p className="quiet">
            {[`ID ${c.id}`, c.vendor && `${c.vendor} ${c.model}`, c.firmware && `firmware ${c.firmware}`].filter(Boolean).join(' · ')}
          </p>
        </div>
        <StateMark state={st} />
      </div>

      <div className={`charger-now charger-now-row charger-${st.key}`}>
        <ChargeFlow state={st} />
        {st.key === 'charging' ? (
          <div className="readout">
            <span className="readout-value">{fmtKw(c.kw)}<span className="readout-unit">kW</span></span>
            {session && <span className="readout-side">{fmtKwh(session.energyKwh)} kWh in {fmtDuration(session.startedAt)} · card {session.user || session.idTag}</span>}
          </div>
        ) : c.connectionState !== 'connected' ? (
          <p className="charger-detail">
            {c.lastSeen ? `Offline: last seen ${fmtAgo(c.lastSeen)}, so it cannot take commands.` : "Never connected: enter the server address and its password in the charger's OCPP settings."}
          </p>
        ) : (
          <p className="charger-detail">{st.label}{st.detail ? `: ${st.detail}` : ''}. Up to {fmtKw(c.maxKw)} kW.</p>
        )}
      </div>

      <LiveMeter c={c} />

      <div className="panel-pair">
        {can(user, 'chargers.control') && <Controls c={c} home={home.data} session={session} canRestart={can(user, 'chargers.maintain')} />}
        {can(user, 'chargers.manage') && <ChargerSettings c={c} onChanged={charger.setData} />}
      </div>
      {c.connectionState === 'connected' && can(user, 'chargers.view') && user.role !== 'driver' && (
        <ChargerConfig c={c} home={home.data} canEdit={can(user, 'chargers.maintain')} />
      )}
      {can(user, 'ocpp.log') && <OcppLog c={c} />}
    </div>
  );
}
