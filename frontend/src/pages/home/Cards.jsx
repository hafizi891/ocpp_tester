import { useState } from 'react';
import { api } from '../../api';
import { useResource } from '../../hooks';
import { Confirm, Dialog, Empty, ErrorBox, Field, fmtDateTime, Loading, useAction } from '../../ui';
import { can } from '../../perm';

const STATUSES = { Accepted: 'Allowed', Blocked: 'Blocked', Expired: 'Expired', Invalid: 'Invalid' };

function CardForm({ home, card, open, onClose, onSaved }) {
  const [f, setF] = useState(null);
  const [run, busy] = useAction();
  const v = f || { idTag: card?.idTag || '', status: card?.status || 'Accepted', note: card?.note || '', expiryDate: card?.expiryDate ? card.expiryDate.slice(0, 10) : '' };
  const set = k => e => setF({ ...v, [k]: e.target.value });
  const close = () => { setF(null); onClose(); };

  async function submit(e) {
    e.preventDefault();
    const tag = v.idTag.trim();
    const ok = await run(() => api(`/homes/${home.id}/id-tags/${encodeURIComponent(tag)}`, {
      method: 'PUT', body: { status: v.status, note: v.note, expiryDate: v.expiryDate ? new Date(`${v.expiryDate}T23:59:59`).toISOString() : null },
    }), `Card ${tag} saved`);
    if (ok) { setF(null); onSaved(); }
  }

  return (
    <Dialog title={card ? `Card ${card.idTag}` : 'Add a card'} open={open} onClose={close}>
      <form className="stack" onSubmit={submit}>
        <Field label="Card ID" hint="As the charger reads it, up to 20 characters">
          {id => <input id={id} value={v.idTag} onChange={set('idTag')} required maxLength={20} disabled={Boolean(card)} />}
        </Field>
        <div className="row-2">
          <Field label="Status">
            {id => <select id={id} value={v.status} onChange={set('status')}>{Object.entries(STATUSES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>}
          </Field>
          <Field label="Valid until" hint="Empty: no end date">{id => <input id={id} type="date" value={v.expiryDate} onChange={set('expiryDate')} />}</Field>
        </div>
        <Field label="Note" hint="Whose card it is">{id => <input id={id} value={v.note} onChange={set('note')} maxLength={200} />}</Field>
        <div className="actions">
          <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>Save card</button>
        </div>
      </form>
    </Dialog>
  );
}

export default function Cards({ home, user }) {
  const cards = useResource(() => api(`/homes/${home.id}/id-tags`), [home.id]);
  const [editing, setEditing] = useState(null);   // card, or {} for a new one
  const [removing, setRemoving] = useState(null);
  const [run, busy] = useAction();
  const admin = can(user, 'cards.manage');

  async function remove() {
    await run(() => api(`/homes/${home.id}/id-tags/${encodeURIComponent(removing.idTag)}`, { method: 'DELETE' }), `Card ${removing.idTag} removed`);
    setRemoving(null);
    cards.reload();
  }

  if (cards.error && !cards.data) return <ErrorBox error={cards.error} retry={cards.reload} />;
  if (!cards.data) return <Loading what="cards" />;

  return (
    <section className="stack">
      <div className="toolbar">
        <p className="hint">
          {home.openAuth
            ? 'This home accepts any card. Cards listed here can be blocked or given an end date.'
            : "Only these cards and the home's driver accounts can start charging."}
        </p>
        {admin && <button className="btn" onClick={() => setEditing({})}>Add card</button>}
      </div>
      {cards.data.length === 0 ? (
        <Empty title="No cards listed">Drivers' account cards work without being listed here.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Card</th><th scope="col">Status</th><th scope="col">Valid until</th><th scope="col">Note</th>{admin && <th scope="col"><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>
              {cards.data.map(c => (
                <tr key={c.idTag}>
                  <td className="mono">{c.idTag}</td>
                  <td>{STATUSES[c.status] || c.status}</td>
                  <td>{c.expiryDate ? fmtDateTime(c.expiryDate) : 'No end date'}</td>
                  <td>{c.note || '-'}</td>
                  {admin && (
                    <td className="row-actions">
                      <button className="btn btn-small btn-ghost" onClick={() => setEditing(c)}>Edit</button>
                      <button className="btn btn-small btn-ghost" onClick={() => setRemoving(c)}>Remove</button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CardForm home={home} card={editing?.idTag ? editing : null} open={Boolean(editing)} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); cards.reload(); }} />
      <Confirm open={Boolean(removing)} title={`Remove card ${removing?.idTag}?`} confirmLabel="Remove card" danger busy={busy} onClose={() => setRemoving(null)} onConfirm={remove}>
        <p>{home.openAuth ? 'The card keeps working, because this home accepts any card.' : 'The card stops working here unless it belongs to a driver account.'} Chargers holding a local copy of the list keep it until the list is sent again.</p>
      </Confirm>
    </section>
  );
}
