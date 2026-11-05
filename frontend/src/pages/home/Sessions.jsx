import { useState } from 'react';
import { api } from '../../api';
import { useLiveEvent, useResource } from '../../hooks';
import { Confirm, Empty, ErrorBox, fmtDateTime, fmtDuration, fmtKwh, fmtRm, Loading, useAction } from '../../ui';
import { can } from '../../perm';

const REASONS = { Local: 'Stopped at charger', Remote: 'Stopped from app', EVDisconnected: 'Car unplugged', PowerLoss: 'Power cut', Reboot: 'Charger restarted', Other: 'Other' };

export default function Sessions({ home, user }) {
  const [limit, setLimit] = useState(50);
  const rows = useResource(() => api(`/sessions?homeId=${home.id}&limit=${limit}`), [home.id, limit]);
  // Charger names for the table; until they load (or if they cannot) the ID stands in
  const chargers = useResource(() => api(`/chargers?homeId=${home.id}`), [home.id]);
  const chargerName = id => chargers.data?.find(c => c.id === id)?.name || id;
  const [closing, setClosing] = useState(null);
  const [run, busy] = useAction();
  const staff = user.role !== 'driver';

  useLiveEvent('session', s => s.homeId === home.id && rows.setData(d => {
    if (!d) return d;
    const old = d.find(x => x.id === s.id);
    return old ? d.map(x => (x.id === s.id ? { ...s, user: old.user } : x)) : [{ ...s, user: s.idTag }, ...d];
  }));

  async function forceClose() {
    await run(() => api(`/sessions/${closing.id}/force-close`, { method: 'POST' }), 'Session marked as finished');
    setClosing(null);
    rows.reload();
  }

  if (rows.error && !rows.data) return <ErrorBox error={rows.error} retry={rows.reload} />;
  if (!rows.data) return <Loading what="sessions" />;
  if (!rows.data.length) {
    return <Empty title={staff ? 'No charging sessions yet' : 'You have not charged here yet'}>Sessions appear here as soon as a car starts charging.</Empty>;
  }

  return (
    <section className="stack">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Started</th>
              <th scope="col">Charger</th>
              {staff && <th scope="col">Card</th>}
              <th scope="col" className="num">Energy (kWh)</th>
              <th scope="col" className="num">Est. cost</th>
              <th scope="col">Duration</th>
              <th scope="col">Ended</th>
              {can(user, 'sessions.fix') && <th scope="col"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody>
            {rows.data.map(s => (
              <tr key={s.id}>
                <td>{fmtDateTime(s.startedAt)}</td>
                <td>{chargerName(s.chargerId)}</td>
                {staff && <td>{s.user !== s.idTag ? `${s.user} (${s.idTag})` : s.idTag || '-'}</td>}
                <td className="num meter">{fmtKwh(s.energyKwh)}</td>
                <td className="num">{fmtRm(s.amount)}</td>
                <td>{fmtDuration(s.startedAt, s.stoppedAt)}</td>
                <td>{s.status === 'charging' ? <span className="state state-charging"><span className="state-dot" aria-hidden="true" />Charging</span> : REASONS[s.stopReason] || s.stopReason || 'Finished'}</td>
                {can(user, 'sessions.fix') && (
                  <td>{s.status === 'charging' && <button className="btn btn-small btn-ghost" onClick={() => setClosing(s)}>Mark finished</button>}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.data.length >= limit && <button className="btn btn-ghost" onClick={() => setLimit(l => l + 100)}>Show older sessions</button>}
      <Confirm open={Boolean(closing)} title="Mark this session finished?" confirmLabel="Mark finished" busy={busy} onClose={() => setClosing(null)} onConfirm={forceClose}>
        <p>Use this only when the charger lost the session (for example after a power cut) and still shows it as charging here. Nothing is sent to the charger.</p>
      </Confirm>
    </section>
  );
}
