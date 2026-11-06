import { useState } from 'react';
import { api } from '../../api';
import { useResource } from '../../hooks';
import { Confirm, Dialog, Empty, ErrorBox, Field, Loading, useAction } from '../../ui';
import { can } from '../../perm';

const BLANK = { name: '', maxKw: '7.4', phases: '3', type: 'always', start: '23:00', end: '07:00', from: '', to: '' };

function describe(p) {
  const s = p.schedule || { type: 'always' };
  const power = `${Number(p.maxKw)} kW, ${p.phases}-phase`;
  if (s.type === 'daily') return `${power}, every day ${s.start} to ${s.end}`;
  if (s.type === 'once') return `${power}, once from ${new Date(s.from).toLocaleString()} to ${new Date(s.to).toLocaleString()}`;
  return `${power}, any time`;
}

function ProfileForm({ home, profile, open, onClose, onSaved }) {
  const [f, setF] = useState(null);
  const [run, busy] = useAction();
  const s = profile?.schedule || {};
  const v = f || (profile ? {
    name: profile.name, maxKw: String(profile.maxKw), phases: String(profile.phases), type: s.type || 'always',
    start: s.start || '23:00', end: s.end || '07:00', from: s.from ? s.from.slice(0, 16) : '', to: s.to ? s.to.slice(0, 16) : '',
  } : BLANK);
  const set = k => e => setF({ ...v, [k]: e.target.value });
  const close = () => { setF(null); onClose(); };

  async function submit(e) {
    e.preventDefault();
    const schedule = v.type === 'daily' ? { type: 'daily', start: v.start, end: v.end }
      : v.type === 'once' ? { type: 'once', from: new Date(v.from).toISOString(), to: new Date(v.to).toISOString() } : { type: 'always' };
    const body = { name: v.name.trim(), maxKw: Number(v.maxKw), phases: Number(v.phases), schedule };
    const ok = await run(() => (profile
      ? api(`/homes/${home.id}/car-profiles/${profile.id}`, { method: 'PUT', body })
      : api(`/homes/${home.id}/car-profiles`, { method: 'POST', body })), `Profile "${body.name}" saved`);
    if (ok) { setF(null); onSaved(); }
  }

  return (
    <Dialog title={profile ? 'Edit car profile' : 'Add a car profile'} open={open} onClose={close}>
      <form className="stack" onSubmit={submit}>
        <Field label="Name" hint="The car or the purpose, e.g. Ioniq 5 overnight">{id => <input id={id} value={v.name} onChange={set('name')} required maxLength={60} />}</Field>
        <div className="row-2">
          <Field label="Charging power (kW)">{id => <input id={id} type="number" min="1" max="350" step="0.1" value={v.maxKw} onChange={set('maxKw')} required />}</Field>
          <Field label="Phases">{id => <select id={id} value={v.phases} onChange={set('phases')}><option value="1">1-phase</option><option value="3">3-phase</option></select>}</Field>
        </div>
        <Field label="When">
          {id => (
            <select id={id} value={v.type} onChange={set('type')}>
              <option value="always">Any time</option>
              <option value="daily">Every day between two times (off-peak)</option>
              <option value="once">Once, between two dates</option>
            </select>
          )}
        </Field>
        {v.type === 'daily' && (
          <div className="row-2">
            <Field label="From" hint="Home's local time">{id => <input id={id} type="time" value={v.start} onChange={set('start')} required />}</Field>
            <Field label="Until">{id => <input id={id} type="time" value={v.end} onChange={set('end')} required />}</Field>
          </div>
        )}
        {v.type === 'once' && (
          <div className="row-2">
            <Field label="From">{id => <input id={id} type="datetime-local" value={v.from} onChange={set('from')} required />}</Field>
            <Field label="Until">{id => <input id={id} type="datetime-local" value={v.to} onChange={set('to')} required />}</Field>
          </div>
        )}
        <div className="actions">
          <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>Save profile</button>
        </div>
      </form>
    </Dialog>
  );
}

export default function CarProfiles({ home, user }) {
  const profiles = useResource(() => api(`/homes/${home.id}/car-profiles`), [home.id]);
  const chargers = useResource(() => api(`/chargers?homeId=${home.id}`), [home.id]);
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [target, setTarget] = useState({});
  const [run, busy] = useAction();
  const admin = can(user, 'profiles.manage');      // add, edit, remove
  const canApply = can(user, 'profiles.apply');    // send a profile to a charger

  // The server also limits the session charging now (r.running: 'limited', 'none' or 'refused: ...')
  const nowText = r => (r.running === 'limited' ? ', also for the session charging now'
    : r.running?.startsWith('refused') ? '; the session charging now refused it, so it applies from the next session' : '');
  const apply = p => {
    const chargerId = target[p.id] || chargers.data?.[0]?.id;
    const name = chargers.data?.find(c => c.id === chargerId)?.name || chargerId;
    return run(() => api(`/homes/${home.id}/car-profiles/${p.id}/apply`, { method: 'POST', body: { chargerId } }),
      r => (r.reply?.status === 'Accepted' ? `${name} now uses "${p.name}"${nowText(r)}` : `${name} answered ${r.reply?.status || 'without a status'}`));
  };

  async function remove() {
    await run(() => api(`/homes/${home.id}/car-profiles/${removing.id}`, { method: 'DELETE' }), 'Profile removed');
    setRemoving(null);
    profiles.reload();
  }

  if (profiles.error && !profiles.data) return <ErrorBox error={profiles.error} retry={profiles.reload} />;
  if (!profiles.data) return <Loading what="car profiles" />;

  return (
    <section className="stack">
      <div className="toolbar">
        <p className="hint">A profile sets the charging power and, if wanted, the hours the car may charge. Applying it replaces the charger's current session limit; the charger keeps it after a restart.</p>
        {admin && <button className="btn" onClick={() => setEditing({})}>Add profile</button>}
      </div>
      {/* Why Apply may be unavailable: say it instead of a greyed-out button with no reason */}
      {canApply && chargers.error && !chargers.data && <ErrorBox error={chargers.error} retry={chargers.reload} />}
      {canApply && chargers.data?.length === 0 && profiles.data.length > 0 && <p className="hint">This home has no charger yet, so a profile cannot be applied.</p>}
      {profiles.data.length === 0 ? (
        <Empty title="No car profiles yet">{admin ? 'Add one for each car, for example with off-peak hours.' : 'An admin adds them.'}</Empty>
      ) : (
        <ul className="list">
          {profiles.data.map(p => (
            <li key={p.id} className="list-row">
              <div>
                <p className="list-title">{p.name}</p>
                <p className="quiet">{describe(p)}</p>
              </div>
              {(admin || canApply) && (
                <div className="row-actions">
                  {canApply && (chargers.data || []).length > 1 && (
                    <select aria-label={`Charger for ${p.name}`} value={target[p.id] || chargers.data[0].id} onChange={e => setTarget(t => ({ ...t, [p.id]: e.target.value }))}>
                      {chargers.data.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  )}
                  {canApply && <button className="btn btn-small" disabled={busy || !chargers.data?.length} onClick={() => apply(p)}>Apply</button>}
                  {admin && <button className="btn btn-small btn-ghost" onClick={() => setEditing(p)}>Edit</button>}
                  {admin && <button className="btn btn-small btn-ghost" onClick={() => setRemoving(p)}>Remove</button>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <ProfileForm home={home} profile={editing?.id ? editing : null} open={Boolean(editing)} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); profiles.reload(); }} />
      <Confirm open={Boolean(removing)} title={`Remove "${removing?.name}"?`} confirmLabel="Remove profile" danger busy={busy} onClose={() => setRemoving(null)} onConfirm={remove}>
        <p>A charger already using it keeps its limit until another one is applied or the limit is cleared.</p>
      </Confirm>
    </section>
  );
}
