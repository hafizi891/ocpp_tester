import { useEffect, useState } from 'react';
import { api } from '../api';
import { Dialog, Field, useAction } from '../ui';

const BLANK = { name: '', address: '', timezone: 'Asia/Kuala_Lumpur', tariffPerKwh: '0.00', openAuth: true };

// Create a home, or edit one when `home` is given
export function HomeForm({ open, home, onClose, onSaved }) {
  const [f, setF] = useState(BLANK);
  const [run, busy] = useAction();
  useEffect(() => {
    if (open) setF(home ? { ...home, tariffPerKwh: Number(home.tariffPerKwh).toFixed(2) } : BLANK);
  }, [open, home]);
  const set = k => e => setF(x => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  async function submit(e) {
    e.preventDefault();
    const body = { name: f.name.trim(), address: f.address.trim(), timezone: f.timezone.trim(), tariffPerKwh: Number(f.tariffPerKwh), openAuth: f.openAuth };
    const saved = await run(() => (home ? api(`/homes/${home.id}`, { method: 'PATCH', body }) : api('/homes', { method: 'POST', body })),
      home ? 'Home saved' : `Home "${body.name}" added`);
    if (saved) onSaved(saved);
  }

  return (
    <Dialog title={home ? 'Edit home' : 'Add a home'} open={open} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label="Name" hint="What the team and the owner call this home, e.g. the owner's surname and area">
          {id => <input id={id} value={f.name} onChange={set('name')} required maxLength={80} />}
        </Field>
        <Field label="Address">{id => <input id={id} value={f.address} onChange={set('address')} maxLength={200} />}</Field>
        <div className="row-2">
          <Field label="Electricity rate (RM per kWh)" hint="Used for cost estimates only">
            {id => <input id={id} type="number" min="0" max="99" step="0.01" value={f.tariffPerKwh} onChange={set('tariffPerKwh')} required />}
          </Field>
          <Field label="Time zone" hint="For daily schedules and today's totals">
            {id => <input id={id} value={f.timezone} onChange={set('timezone')} required />}
          </Field>
        </div>
        <label className="check">
          <input type="checkbox" checked={f.openAuth} onChange={set('openAuth')} />
          <span>Any card can start charging<span className="hint"> Off: only cards on the home's list and its drivers' cards work.</span></span>
        </label>
        <div className="actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{home ? 'Save home' : 'Add home'}</button>
        </div>
      </form>
    </Dialog>
  );
}
