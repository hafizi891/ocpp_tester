import { useEffect, useState } from 'react';
import { api } from '../api';
import { Dialog, Field, useAction } from '../ui';

const BLANK = { name: '', address: '', timezone: 'Asia/Kuala_Lumpur', tariffPerKwh: '0.00', openAuth: true, stationCode: '' };

// Time zones the browser knows, Malaysia first, as suggestions for the time zone field
const ZONES = (() => {
  let all = [];
  try { all = Intl.supportedValuesOf('timeZone'); } catch { /* older browser: no suggestions */ }
  return ['Asia/Kuala_Lumpur', ...all.filter(z => z !== 'Asia/Kuala_Lumpur')];
})();
const zoneProblem = zone => {
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return ''; } catch { return 'Unknown time zone: pick one from the list, e.g. Asia/Kuala_Lumpur'; }
};

// The home's FusionSolar station in api_solar: ties the home, its charger and its smart meter together.
// A station is set only by picking a search result, so a mistyped code cannot be linked; a linked
// code is looked up so staff see the station's name, not only its number.
function StationPicker({ value, onPick, onClear, homeId }) {
  const [search, setSearch] = useState('');
  const [found, setFound] = useState(null);
  const [changing, setChanging] = useState(false);
  const [linked, setLinked] = useState(null);   // { state: 'loading' | 'ok' | 'missing' | 'error', station, error }
  const [run, busy] = useAction();

  useEffect(() => {
    if (!value) { setLinked(null); return undefined; }
    if (linked?.station?.stationCode === value) return undefined;
    let stale = false;
    setLinked({ state: 'loading' });
    api(`/api-solar/stations?search=${encodeURIComponent(value)}`)
      .then(list => {
        if (stale) return;
        const station = list.find(s => s.stationCode === value);
        setLinked(station ? { state: 'ok', station } : { state: 'missing' });
      })
      .catch(err => { if (!stale) setLinked({ state: 'error', error: err.message }); });
    return () => { stale = true; };
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps

  const find = () => run(() => api(`/api-solar/stations?search=${encodeURIComponent(search)}`)).then(r => r && setFound(r));
  const pick = station => {
    setLinked({ state: 'ok', station });
    onPick(station);
    setChanging(false);
    setFound(null);
    setSearch('');
  };

  return (
    <fieldset className="field station-pick">
      <legend>FusionSolar station (smart meter)</legend>
      {value && !changing ? (
        <div className="station-linked">
          <p>
            {linked?.state === 'ok' ? <><strong>{linked.station.name}</strong> <span className="quiet mono">{value}</span>
              {linked.station.address && <span className="quiet"> · {linked.station.address}</span>}</>
              : <span className="mono">{value}</span>}
            {linked?.state === 'loading' && <span className="quiet"> · looking up the station…</span>}
            {linked?.state === 'error' && <span className="quiet"> · could not look up its name ({linked.error})</span>}
          </p>
          {linked?.state === 'missing' && <p className="form-error">api_solar has no station with this code, so the Site limit cannot read its meter. Change it.</p>}
          <div className="actions-left">
            <button type="button" className="btn btn-small" onClick={() => setChanging(true)}>Change</button>
            <button type="button" className="btn btn-small btn-ghost" onClick={onClear}>Remove</button>
          </div>
        </div>
      ) : (
        <>
          {!value && <p className="hint">No smart meter linked. Find the home's station by its name or code, then choose Use.</p>}
          <div className="inline-form">
            <Field label="Find the station">
              {id => <input id={id} value={search} onChange={e => setSearch(e.target.value)} placeholder="Station name or code"
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); find(); } }} />}
            </Field>
            <button type="button" className="btn" disabled={busy} onClick={find}>{busy ? 'Searching…' : 'Search'}</button>
            {changing && <button type="button" className="btn btn-ghost" onClick={() => { setChanging(false); setFound(null); }}>Keep the current station</button>}
          </div>
          {found && (found.length ? (
            <ul className="list">
              {found.map(st => {
                const taken = st.homeId && st.homeId !== homeId;
                return (
                  <li key={st.stationCode} className="list-row">
                    <span>{st.name} <span className="quiet mono">{st.stationCode}</span>{st.address && <span className="quiet"> · {st.address}</span>}
                      {taken && <span className="quiet"> · already home "{st.homeName}"</span>}</span>
                    <button type="button" className="btn btn-small" disabled={taken} onClick={() => pick(st)}>Use</button>
                  </li>
                );
              })}
            </ul>
          ) : <p className="quiet">No station matches "{search}". Try part of its name, or its code.</p>)}
        </>
      )}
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

  const station = (
    <StationPicker value={f.stationCode} homeId={home?.id} onClear={() => setF(x => ({ ...x, stationCode: '' }))}
      onPick={st => setF(x => ({ ...x, stationCode: st.stationCode, name: x.name || st.name, address: x.address || st.address }))} />
  );
  const identity = (
    <>
      <Field label="Name" hint="What the team and the owner call this home, e.g. the owner's surname and area">
        {id => <input id={id} value={f.name} onChange={set('name')} required maxLength={80} />}
      </Field>
      <Field label="Address">{id => <input id={id} value={f.address} onChange={set('address')} maxLength={200} />}</Field>
    </>
  );

  return (
    <Dialog title={home ? 'Edit home' : 'Add a home'} open={open} onClose={onClose} wide>
      <form className="stack" onSubmit={submit}>
        {/* Adding: the station first, since picking it fills in the name and address. Editing: the name first. */}
        {home ? <>{identity}{station}</> : <>{station}{identity}</>}
        <div className="row-2">
          <Field label="Electricity rate (RM per kWh)" hint="Used for cost estimates only">
            {id => <input id={id} type="number" min="0" max="99" step="0.01" value={f.tariffPerKwh} onChange={set('tariffPerKwh')} required />}
          </Field>
          <Field label="Time zone" hint="For daily schedules and today's totals">
            {id => <>
              <input id={id} list={`${id}-zones`} value={f.timezone} required autoComplete="off"
                onChange={e => { e.target.setCustomValidity(zoneProblem(e.target.value.trim())); set('timezone')(e); }} />
              <datalist id={`${id}-zones`}>{ZONES.map(z => <option key={z} value={z} />)}</datalist>
            </>}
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
