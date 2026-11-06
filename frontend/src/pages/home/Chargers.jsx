import { useState } from 'react';
import { api, siteCommand } from '../../api';
import { useLiveEvent, useResource, useTick } from '../../hooks';
import { ChargeFlow, chargerState, Dialog, Empty, ErrorBox, Field, fmtDuration, fmtKw, fmtKwh, Loading, OneTimeSecret, StateMark, useAction } from '../../ui';
import { can } from '../../perm';

function ChargerCard({ c, session, home, user, onChanged, wide = false }) {
  const [run, busy] = useAction();
  const st = chargerState(c);
  const admin = can(user, 'chargers.control');
  const driver = user.role === 'driver';
  const mine = driver && session && session.idTag === user.idTag;
  const online = c.connectionState === 'connected';

  const start = () => run(() => siteCommand(home, driver ? { cmd: 'driver.start', charge_point: c.id } : { cmd: 'ocpp.start', charge_point: c.id }), r => r.msg);
  const stop = () => run(() => siteCommand(home, driver ? { cmd: 'driver.stop', charge_point: c.id } : { cmd: 'ocpp.stop', charge_point: c.id }), r => r.msg).then(onChanged);

  return (
    <article className={`charger-card charger-${st.key}${wide ? ' charger-card-wide' : ''}`}>
      <header className="charger-card-head">
        <h3>{driver ? c.name : <a href={`#/chargers/${encodeURIComponent(c.id)}`}>{c.name}</a>}</h3>
        <StateMark state={st} />
      </header>
      <div className="charger-card-body">
      <ChargeFlow state={st} />
      <div className="charger-card-main">
      {st.key === 'charging' ? (
        <div className="readout">
          <span className="readout-value">{fmtKw(c.kw)}<span className="readout-unit">kW</span></span>
          {session && (driver ? mine : true) && (
            <span className="readout-side">{fmtKwh(session.energyKwh)} kWh in {fmtDuration(session.startedAt)}{!driver && session.idTag ? ` · card ${session.user || session.idTag}` : ''}</span>
          )}
          {driver && !mine && <span className="readout-side">Someone else is charging</span>}
        </div>
      ) : (
        <p className="charger-detail">{st.detail || `Up to ${fmtKw(c.maxKw)} kW`}</p>
      )}
      {(admin || driver) && online && (
        <div className="actions-left">
          {st.key !== 'charging' && st.key !== 'fault' && <button className="btn btn-primary" disabled={busy} onClick={start}>Start charging</button>}
          {st.key === 'charging' && (admin || mine) && <button className="btn" disabled={busy} onClick={stop}>Stop charging</button>}
        </div>
      )}
      </div>
      </div>
      {!driver && (
        <p className="tiny">
          {[`Up to ${fmtKw(c.maxKw)} kW, ${(c.phases || 3) === 1 ? '1 phase' : '3 phases'}`, `ID ${c.id}`, c.model && `${c.vendor} ${c.model}`, c.firmware && `firmware ${c.firmware}`].filter(Boolean).join(' · ')}
          {wide && <> · <a href={`#/chargers/${encodeURIComponent(c.id)}`}>Charger details and log</a></>}
        </p>
      )}
    </article>
  );
}

function AddCharger({ home, open, onClose, onAdded }) {
  const [f, setF] = useState({ id: '', name: '', maxKw: '7.4', phases: '1' });
  const [created, setCreated] = useState(null);
  const [run, busy] = useAction();
  const set = k => e => setF(x => ({ ...x, [k]: e.target.value }));
  const close = () => { setCreated(null); setF({ id: '', name: '', maxKw: '7.4', phases: '1' }); onClose(); };

  async function submit(e) {
    e.preventDefault();
    const r = await run(() => api('/chargers', { method: 'POST', body: { id: f.id.trim(), name: f.name.trim() || undefined, maxKw: Number(f.maxKw), phases: Number(f.phases), homeId: home.id } }));
    if (r) { setCreated(r); onAdded(); }
  }

  return (
    <Dialog title={created ? 'Set up the charger' : 'Add a charger'} open={open} onClose={close}>
      {created ? (
        <div className="stack">
          <p>Enter these in the charger's OCPP settings. The password is shown only now: copy it before closing.</p>
          <OneTimeSecret label="Server address" value={created.url} />
          <OneTimeSecret label="Username / charge point ID" value={created.charger.id} />
          <OneTimeSecret label="Password" value={created.password} />
          <div className="actions"><button className="btn btn-primary" onClick={close}>Done</button></div>
        </div>
      ) : (
        <form className="stack" onSubmit={submit}>
          <Field label="Charge point ID" hint="The OCPP identity: letters, digits, dot, dash, underscore. Usually the charger's serial number.">
            {id => <input id={id} value={f.id} onChange={set('id')} required pattern="[A-Za-z0-9._\-]{1,48}" maxLength={48} />}
          </Field>
          <Field label="Name" hint="Shown to the owner, e.g. Porch or Garage">{id => <input id={id} value={f.name} onChange={set('name')} maxLength={80} />}</Field>
          <div className="row-2">
            <Field label="Maximum power (kW)" hint="The most this charger may ever draw (its circuit breaker). Sent to the charger as a hard limit at every start.">{id => <input id={id} type="number" min="1" max="350" step="0.1" value={f.maxKw} onChange={set('maxKw')} required />}</Field>
            <Field label="Wired for">{id => <select id={id} value={f.phases} onChange={set('phases')}><option value="1">1 phase</option><option value="3">3 phases</option></select>}</Field>
          </div>
          <div className="actions">
            <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>Add charger</button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

export default function Chargers({ home, user }) {
  useTick(15_000);
  const list = useResource(() => api(`/chargers?homeId=${home.id}`), [home.id]);
  const active = useResource(() => api(`/sessions?homeId=${home.id}&limit=50`).then(rows => rows.filter(s => s.status === 'charging')), [home.id]);
  const [adding, setAdding] = useState(false);

  useLiveEvent('charger', c => c.homeId === home.id && list.setData(d => d && (d.some(x => x.id === c.id) ? d.map(x => (x.id === c.id ? c : x)) : [...d, c])));
  useLiveEvent('session', s => s.homeId === home.id && active.setData(d => {
    const rest = (d || []).filter(x => x.id !== s.id);
    return s.status === 'charging' ? [...rest, { ...s, user: d?.find(x => x.id === s.id)?.user || s.idTag }] : rest;
  }));

  if (list.error && !list.data) return <ErrorBox error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading what="chargers" />;

  return (
    <section className="stack">
      {can(user, 'chargers.manage') && (
        <div className="toolbar">
          <p className="hint">New chargers also appear by themselves on the Fleet page, waiting for approval, once they connect.</p>
          <button className="btn" onClick={() => setAdding(true)}>Add charger</button>
        </div>
      )}
      {list.data.length === 0 ? (
        <Empty title="No charger in this home yet">
          {can(user, 'chargers.manage') ? 'Add the charger here, then enter the address and password it shows into the charger.' : 'The operator adds the charger when it is installed.'}
        </Empty>
      ) : (
        <div className={list.data.length === 1 ? 'charger-single' : 'charger-grid'}>
          {list.data.map(c => (
            <ChargerCard key={c.id} c={c} home={home} user={user} onChanged={active.reload} wide={list.data.length === 1}
              session={(active.data || []).filter(s => s.chargerId === c.id).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]} />
          ))}
        </div>
      )}
      <AddCharger home={home} open={adding} onClose={() => setAdding(false)} onAdded={list.reload} />
    </section>
  );
}
