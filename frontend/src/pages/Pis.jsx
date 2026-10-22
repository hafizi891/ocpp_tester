import { lazy, Suspense, useState } from 'react';
import { api } from '../api';
import { useLiveEvent, useResource, useTick } from '../hooks';
import { Confirm, Dialog, Empty, ErrorBox, Field, fmtAgo, fmtDateTime, Loading, useAction } from '../ui';
import { can } from '../perm';
// Loaded only when opened: xterm is most of its size, and only super admins use it
const PiTerminal = lazy(() => import('./PiTerminal'));

// Raspberry Pis: approve new ones into a home, check their health, print labels, and (super
// admins) open a terminal on them over the VPN.

function Approve({ pi, homes, onClose, onDone }) {
  const [homeId, setHomeId] = useState('new');
  const [run, busy] = useAction();
  async function submit(e) {
    e.preventDefault();
    const body = homeId === 'new' ? { newHome: true } : { homeId: Number(homeId) };
    const r = await run(() => api(`/devices/${encodeURIComponent(pi.serial)}/approve`, { method: 'POST', body }), `${pi.name || pi.serial} approved`);
    if (r) onDone();
  }
  return (
    <Dialog title={`Approve ${pi.name || pi.serial}`} open onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="quiet">Key fingerprint {pi.fingerprint}. Check it matches the label or the Pi's screen before approving.</p>
        <Field label="Home">
          {id => (
            <select id={id} value={homeId} onChange={e => setHomeId(e.target.value)}>
              <option value="new">New home named "{pi.name || pi.serial}"</option>
              {homes.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          )}
        </Field>
        <div className="actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>Approve Pi</button>
        </div>
      </form>
    </Dialog>
  );
}

function Health({ pi, onClose }) {
  const health = useResource(() => api(`/devices/${encodeURIComponent(pi.serial)}/commands`, { method: 'POST', body: { cmd: 'pi.health' } }), [pi.serial]);
  const d = health.data?.data;
  return (
    <Dialog title={`Health of ${pi.name || pi.serial}`} open onClose={onClose}>
      {health.loading && <Loading what="health from the Pi" />}
      {health.error && <ErrorBox error={health.error} retry={health.reload} />}
      {health.data && !health.data.ok && <p className="form-error">{health.data.msg}</p>}
      {d && (
        <div className="stack">
          <p><strong>{health.data.msg}</strong></p>
          <pre className="log-payload">{JSON.stringify(d, null, 2)}</pre>
        </div>
      )}
    </Dialog>
  );
}

export default function Pis({ user }) {
  useTick();
  const pis = useResource(() => api('/devices'), []);
  const homes = useResource(() => api('/homes'), []);
  const [approving, setApproving] = useState(null);
  const [checking, setChecking] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [terminal, setTerminal] = useState(null);
  const [run, busy] = useAction();
  const admin = can(user, 'pis.approve');
  const maintain = can(user, 'pis.maintain');
  const shell = can(user, 'pis.terminal');

  useLiveEvent('pi', p => pis.setData(d => d && { ...d, devices: d.devices.map(x => (x.serial === p.serial ? { ...x, online: p.online, since: p.since } : x)) }));

  async function printLabels() {
    const r = await run(() => api('/labels', { method: 'POST', body: { serials: [] } }));
    if (r) window.open(r.url, '_blank', 'noopener');
  }

  if (pis.error && !pis.data) return <ErrorBox error={pis.error} retry={pis.reload} />;
  if (!pis.data || !homes.data) return <Loading what="Pis" />;
  const list = pis.data.devices;
  const homeName = id => homes.data.find(h => h.id === id)?.name;

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Raspberry Pis</h1>
          <p className="quiet">Remote link {pis.data.remote === 'off' ? 'not set up (MQTT_URL)' : pis.data.remote}</p>
        </div>
        {can(user, 'pis.labels') && list.some(p => p.status === 'approved') && <button className="btn" disabled={busy} onClick={printLabels}>Print labels</button>}
      </div>
      {list.length === 0 ? (
        <Empty title="No Pi has registered yet">A Pi registers on its first boot with the golden image. It then waits here for approval.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Pi</th><th scope="col">Home</th><th scope="col">Status</th><th scope="col">Registered</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {list.map(p => (
                <tr key={p.serial}>
                  <td><strong>{p.name || '(no name)'}</strong><br /><span className="tiny mono">{p.serial} · {p.hostname || p.model}</span></td>
                  <td>{p.homeId ? <a href={`#/homes/${p.homeId}`}>{homeName(p.homeId)}</a> : '-'}</td>
                  <td>
                    {p.status === 'pending' ? <span className="state state-ready"><span className="state-dot" aria-hidden="true" />Waiting for approval</span>
                      : p.online === null ? 'Approved'
                        : p.online ? <span className="state state-idle"><span className="state-dot" aria-hidden="true" />Online</span>
                          : <span className="state state-offline"><span className="state-dot" aria-hidden="true" />Offline {fmtAgo(p.since)}</span>}
                  </td>
                  <td>{fmtDateTime(p.registered)}</td>
                  <td className="row-actions">
                    {admin && p.status === 'pending' && <button className="btn btn-small btn-primary" onClick={() => setApproving(p)}>Approve</button>}
                    {maintain && p.status === 'approved' && p.online && <button className="btn btn-small" onClick={() => setChecking(p)}>Check health</button>}
                    {shell && p.status === 'approved' && <button className="btn btn-small" onClick={() => setTerminal(p)}>Terminal</button>}
                    {admin && <button className="btn btn-small btn-ghost" onClick={() => setRemoving(p)}>Remove</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {approving && <Approve pi={approving} homes={homes.data} onClose={() => setApproving(null)} onDone={() => { setApproving(null); pis.reload(); homes.reload(); }} />}
      {checking && <Health pi={checking} onClose={() => setChecking(null)} />}
      {terminal && <Suspense fallback={<Loading what="the terminal" />}><PiTerminal pi={terminal} onClose={() => setTerminal(null)} /></Suspense>}
      <Confirm open={Boolean(removing)} title={`Remove ${removing?.name || removing?.serial}?`} confirmLabel="Remove Pi" danger busy={busy}
        onClose={() => setRemoving(null)}
        onConfirm={async () => { await run(() => api(`/devices/${encodeURIComponent(removing.serial)}`, { method: 'DELETE' }), 'Pi removed'); setRemoving(null); pis.reload(); }}>
        <p>Phones can no longer open it, and it registers again as new on its next restart. Use this when a Pi is replaced or its SD card was copied.</p>
      </Confirm>
    </div>
  );
}
