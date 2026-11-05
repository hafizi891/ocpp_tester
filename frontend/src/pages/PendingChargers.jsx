import { useState } from 'react';
import { api } from '../api';
import { useLiveEvent, useResource } from '../hooks';
import { Confirm, Dialog, ErrorBox, Field, fmtAgo, useAction } from '../ui';

// Chargers that connected with an ID SolGrid does not know. They wait on hold (not charging) until
// someone approves them into a home; they keep the OCPP password they already use.
export default function PendingChargers({ homes, onApproved }) {
  const list = useResource(() => api('/pending-chargers'), []);
  const [approving, setApproving] = useState(null);
  const [rejecting, setRejecting] = useState(null);
  const [run, busy] = useAction();
  useLiveEvent('pending', () => list.reload());

  // Nothing waiting (or still loading): no panel. A failed check says so, or new chargers would go unseen
  if (list.error && !list.data) return <ErrorBox error={list.error} retry={list.reload} />;
  if (!list.data?.length) return null;
  return (
    <section aria-labelledby="h-pending" className="stack">
      <h2 id="h-pending" className="section-title">New chargers waiting ({list.data.length})</h2>
      <ul className="home-list">
        {list.data.map(p => (
          <li key={p.id} className="home-row">
            <div className="home-row-head">
              <div>
                <strong className="mono">{p.id}</strong>
                <span className="quiet"> · {[p.vendor, p.model, p.serialNumber && `serial ${p.serialNumber}`].filter(Boolean).join(' ') || 'no details yet'}</span>
                <p className="quiet">
                  {p.connected ? 'connected now' : `last seen ${fmtAgo(p.lastSeen)}`} from {p.remoteAddress || 'unknown address'}
                  {!p.hasPassword && ' · sent no password: set one on the charger first'}
                </p>
                {p.passwordConflict && <p className="form-error">This ID has connected with two different passwords. Check the serial number on the charger before approving.</p>}
              </div>
              <div className="actions-left">
                <button className="btn btn-primary btn-small" disabled={!p.hasPassword} onClick={() => setApproving(p)}>Approve</button>
                <button className="btn btn-ghost btn-small" onClick={() => setRejecting(p)}>Reject</button>
              </div>
            </div>
          </li>
        ))}
      </ul>

      <Approve charger={approving} homes={homes} onClose={() => setApproving(null)}
        onDone={c => { setApproving(null); list.reload(); onApproved?.(c); }} />
      <Confirm open={Boolean(rejecting)} title={`Reject ${rejecting?.id}?`} confirmLabel="Reject" danger busy={busy}
        onClose={() => setRejecting(null)}
        onConfirm={async () => { const r = await run(() => api(`/pending-chargers/${encodeURIComponent(rejecting.id)}/reject`, { method: 'POST' }), 'Charger rejected'); setRejecting(null); if (r) list.reload(); }}>
        <p>It is disconnected and this ID is refused from now on. To use it later, add it by hand on a home's Chargers tab.</p>
      </Confirm>
    </section>
  );
}

function Approve({ charger, homes, onClose, onDone }) {
  const [homeId, setHomeId] = useState('');
  const [newHome, setNewHome] = useState({ name: '', leeNumber: '', address: '' });
  const [name, setName] = useState('');
  const [maxKw, setMaxKw] = useState('');
  const [phases, setPhases] = useState('3');
  const [run, busy] = useAction();

  async function submit(e) {
    e.preventDefault();
    const r = await run(async () => {
      let target = Number(homeId);
      if (homeId === 'new') target = (await api('/homes', { method: 'POST', body: newHome })).id;
      return api(`/pending-chargers/${encodeURIComponent(charger.id)}/approve`, {
        method: 'POST', body: { homeId: target, name: name || undefined, phases: Number(phases), ...(maxKw ? { maxKw: Number(maxKw) } : {}) },
      });
    }, `${charger.id} approved: it connects again in a moment`);
    if (r) { setHomeId(''); setName(''); setMaxKw(''); setNewHome({ name: '', leeNumber: '', address: '' }); onDone(r); }
  }

  return (
    <Dialog title={`Approve ${charger?.id || ''}`} open={Boolean(charger)} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label="Home">
          {id => (
            <select id={id} value={homeId} onChange={e => setHomeId(e.target.value)} required>
              <option value="" disabled>Choose a home</option>
              <option value="new">New home…</option>
              {homes.map(h => <option key={h.id} value={h.id}>{h.name}{h.leeNumber ? ` (Lee ${h.leeNumber})` : ''}</option>)}
            </select>
          )}
        </Field>
        {homeId === 'new' && (
          <div className="row-2">
            <Field label="Home name">{id => <input id={id} value={newHome.name} onChange={e => setNewHome({ ...newHome, name: e.target.value })} required />}</Field>
            <Field label="Lee number (optional)">{id => <input id={id} value={newHome.leeNumber} onChange={e => setNewHome({ ...newHome, leeNumber: e.target.value })} />}</Field>
          </div>
        )}
        <div className="row-2">
          <Field label="Charger name (optional)">{id => <input id={id} value={name} onChange={e => setName(e.target.value)} placeholder={charger?.id} />}</Field>
          <Field label="Max kW (optional)" hint="Its circuit breaker: a hard limit on the charger">{id => <input id={id} type="number" min="1" max="350" step="0.1" value={maxKw} onChange={e => setMaxKw(e.target.value)} />}</Field>
        </div>
        <Field label="Wired for">{id => <select id={id} value={phases} onChange={e => setPhases(e.target.value)}><option value="1">1 phase</option><option value="3">3 phases</option></select>}</Field>
        <p className="hint">It keeps the OCPP password it already uses, so nothing needs changing on the charger.</p>
        <div className="actions-left"><button className="btn btn-primary" disabled={busy}>Approve</button></div>
      </form>
    </Dialog>
  );
}
