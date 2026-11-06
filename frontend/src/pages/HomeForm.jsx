import { useEffect, useState } from 'react';
import { api } from '../api';
import { Dialog, Field, useAction } from '../ui';

const BLANK = { name: '', address: '', timezone: 'Asia/Kuala_Lumpur', tariffPerKwh: '0.00', openAuth: true, stationCode: '' };

// The home's FusionSolar station in api_solar: ties the home, its charger and its smart meter together.
// Picking a station for a new home also fills in its name and address.
function StationPicker({ value, onPick, onChange, homeId }) {
  const [search, setSearch] = useState('');
  const [found, setFound] = useState(null);
  const [run, busy] = useAction();
  const find = () => run(() => api(`/api-solar/stations?search=${encodeURIComponent(search)}`)).then(r => r && setFound(r));
  return (
    <fieldset className="field station-pick">
      <legend>FusionSolar station (smart meter)</legend>
      <div className="inline-form">
        <Field label="Station code" hint="Empty: no smart meter for this home">
          {id => <input id={id} value={value} onChange={e => onChange(e.target.value)} placeholder="NE=103103854" />}
        </Field>
        <Field label="Find it by name">
          {id => <input id={id} value={search} onChange={e => setSearch(e.target.value)} placeholder="Name or code"
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); find(); } }} />}
        </Field>
        <button type="button" className="btn" disabled={busy} onClick={find}>Search</button>
      </div>
      {found && (found.length ? (
        <ul className="list">
          {found.map(st => {
            const taken = st.homeId && st.homeId !== homeId;
            return (
              <li key={st.stationCode} className="list-row">
                <span>{st.name} <span className="quiet mono">{st.stationCode}</span>{st.address && <span className="quiet"> · {st.address}</span>}
                  {taken && <span className="quiet"> · already home "{st.homeName}"</span>}</span>
                <button type="button" className="btn btn-small" disabled={taken} onClick={() => { onPick(st); setFound(null); }}>Use</button>
              </li>
            );
          })}
        </ul>
      ) : <p className="quiet">No station matches "{search}".</p>)}
    </fieldset>
  );
}

// Create a home, or edit one when `home` is given
export function HomeForm({ open, home, onClose, onSaved }) {
  const [f, setF] = useState(BLANK);
  const [run, busy] = useAction();
  useEffect(() => {
    if (open) setF(home ? { ...BLANK, ...home, tariffPerKwh: Number(home.tariffPerKwh).toFixed(2) } : BLANK);
  }, [open, home]);
  const set = k => e => setF(x => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  async function submit(e) {
    e.preventDefault();
    const body = { name: f.name.trim(), address: f.address.trim(), timezone: f.timezone.trim(), tariffPerKwh: Number(f.tariffPerKwh), openAuth: f.openAuth, stationCode: f.stationCode.trim() };
    const saved = await run(() => (home ? api(`/homes/${home.id}`, { method: 'PATCH', body }) : api('/homes', { method: 'POST', body })),
      home ? 'Home saved' : `Home "${body.name}" added`);
    if (saved) onSaved(saved);
  }

  return (
    <Dialog title={home ? 'Edit home' : 'Add a home'} open={open} onClose={onClose} wide>
      <form className="stack" onSubmit={submit}>
        <StationPicker value={f.stationCode} homeId={home?.id} onChange={v => setF(x => ({ ...x, stationCode: v }))}
          onPick={st => setF(x => ({ ...x, stationCode: st.stationCode, name: x.name || st.name, address: x.address || st.address }))} />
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
