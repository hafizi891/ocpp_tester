import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useResource, useRoute } from '../hooks';
import { can } from '../perm';
import { ChargeFlow, chargerState, Empty, ErrorBox, Field, fmtAgo, fmtDuration, fmtKw, fmtKwh, Loading, StateMark, useAction } from '../ui';

const STATES = { available: 'Available', charging: 'Charging', paused: 'Paused', occupied: 'Plugged in', unavailable: 'Turned off', faulted: 'Faulted', offline: 'Offline' };
// What each state means, from the charger's own OCPP status (backend/operations.js category)
const MEANS = {
  available: 'Free to use',
  charging: 'Power flowing to a car',
  paused: 'Car plugged in; the car or a limit is holding power back',
  occupied: 'Waiting to start, or finished with the cable still in',
  unavailable: 'Switched off on purpose',
  faulted: 'The charger reported an error',
  offline: 'Not connected to SolGrid',
};
const GROUPS = [
  ['Needs attention', ['faulted', 'offline', 'unavailable']],
];
// Most homes have one charger, so a charger's row is its home's row. Problems first, then charging.
const ORDER = ['faulted', 'offline', 'unavailable', 'paused', 'charging', 'occupied', 'available'];
const FILTERS = ['charging', 'paused', 'occupied', 'available'];
const FIRST = 12;

function HomesNow({ data }) {
  const [only, setOnly] = useState('');
  const [all, setAll] = useState(false);
  const homes = new Map(data.homes.map(h => [h.id, h]));
  // States seen at the last refresh: a home whose state changed gets one short wash, then rests
  const seen = useRef(new Map());
  const [changed, setChanged] = useState(new Set());
  useEffect(() => {
    const now = new Set();
    for (const c of data.chargers) {
      const before = seen.current.get(c.id);
      if (before && before !== c.state) now.add(c.id);
      seen.current.set(c.id, c.state);
    }
    setChanged(now);
  }, [data]);
  const name = c => homes.get(c.homeId)?.name || '';
  const list = data.chargers.filter(c => !only || c.state === only)
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || name(a).localeCompare(name(b)));
  const shown = all ? list : list.slice(0, FIRST);
  return <section className="panel" aria-labelledby="h-homes-now">
    <div className="panel-head"><h2 id="h-homes-now">Homes right now</h2><a href="#/homes">All homes</a></div>
    <div className="seg seg-wrap" role="group" aria-label="Show homes that are">
      <button type="button" className={`seg-btn${only ? '' : ' seg-on'}`} aria-pressed={!only} onClick={() => setOnly('')}>All {data.chargers.length}</button>
      {FILTERS.map(s => <button key={s} type="button" className={`seg-btn${only === s ? ' seg-on' : ''}`} aria-pressed={only === s} onClick={() => setOnly(only === s ? '' : s)}>{STATES[s]} {data.counts[s]}</button>)}
    </div>
    {shown.length === 0
      ? <Empty title={only ? `No home is ${STATES[only].toLowerCase()} right now` : 'No chargers yet'}>{only ? 'Choose All to see every home.' : <a href="#/homes">Add a home and its charger</a>}</Empty>
      : <ul className="home-now-list">{shown.map(c => {
        const h = homes.get(c.homeId);
        const st = chargerState(c);
        const sessions = c.activeSessions || [];
        const live = c.connectionState === 'connected' && c.powerAt;
        return <li key={c.id} className={`home-now${changed.has(c.id) ? ' home-now-changed' : ''}`}>
          <ChargeFlow state={st} />
          <div className="home-now-name">{h ? <a href={`#/homes/${h.id}`}>{h.name}</a> : <span>No home</span>}{h?.address && <span className="ops-sub">{h.address}</span>}<a className="ops-sub mono" href={`#/chargers/${encodeURIComponent(c.id)}`}>{c.id}</a></div>
          <div><StateMark state={st} />{st.detail && st.key !== 'charging' && <span className="ops-sub">{st.detail}</span>}</div>
          <div className="home-now-kw">{live ? <><strong>{fmtKw(c.kw)}</strong> <span>kW</span></> : <span>No reading</span>}</div>
          <div>{sessions.length ? <>{fmtKwh(sessions.reduce((sum, s) => sum + s.energyKwh, 0))} kWh<span className="ops-sub">for {fmtDuration(sessions[0].startedAt)}</span></> : <span className="quiet">No session</span>}</div>
          <div className="tiny">{c.lastSeen ? `Seen ${fmtAgo(c.lastSeen)}` : 'Never seen'}</div>
        </li>;
      })}</ul>}
    {list.length > FIRST && <div><button type="button" className="btn" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${list.length} homes`}</button></div>}
  </section>;
}


function State({ state }) {
  return <span className={`ops-state ops-state-${state}`}>{STATES[state] || state}</span>;
}

function ChargerList({ data, filter, setFilter, search, setSearch, homeId, setHomeId }) {
  const homes = new Map(data.homes.map(h => [h.id, h]));
  const q = search.toLowerCase().trim();
  const list = data.chargers.filter(c => (!filter || c.state === filter) && (!homeId || c.homeId === Number(homeId)) &&
    (!q || [c.id, c.name, c.vendor, c.model, c.firmware, homes.get(c.homeId)?.name].some(v => String(v || '').toLowerCase().includes(q))));
  return <>
    <div className="filter-bar"><Field label="Find charger">{id => <input id={id} value={search} onChange={e => setSearch(e.target.value)} placeholder="ID, home, manufacturer or firmware" />}</Field>
      <Field label="Charger state">{id => <select id={id} value={filter} onChange={e => setFilter(e.target.value)}><option value="">All states</option>{Object.entries(STATES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>}</Field>
      <Field label="Home">{id => <select id={id} value={homeId} onChange={e => setHomeId(e.target.value)}><option value="">All homes</option>{data.homes.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}</select>}</Field>
    </div>
    <p className="quiet">{list.length} of {data.chargers.length} chargers</p>
    {list.length === 0 ? <Empty title="No chargers match these filters" /> : <div className="table-wrap"><table className="table ops-chargers"><caption className="sr-only">All visible chargers and current operating conditions</caption>
      <thead><tr><th scope="col">Charger / home</th><th scope="col">State / connectors</th><th scope="col">Power reading</th><th scope="col">Accepted limit</th><th scope="col">Session</th><th scope="col">Last contact</th><th scope="col">Model / firmware</th></tr></thead>
      <tbody>{list.map(c => {
        const h = homes.get(c.homeId);
        const allocation = h.load.status.chargers?.find(a => a.id === c.id);
        const confirmed = c.connectionState === 'connected' && allocation?.expiresAt > Date.now();
        const fresh = c.connectionState === 'connected' && c.powerAt && Date.now() - Date.parse(c.powerAt) <= h.load.config.chargerStaleAfterS * 1000;
        return <tr key={c.id}><td><a href={`#/chargers/${encodeURIComponent(c.id)}`}>{c.name || c.id}</a><span className="ops-sub mono">{c.id}</span><a className="ops-sub" href={`#/homes/${h.id}`}>{h.name}</a></td>
          <td><State state={c.state} /><span className="ops-sub">{Object.entries(c.connectors || {}).filter(([id]) => id !== '0').map(([id, s]) => `${id}: ${s.status}`).join(', ') || 'No connector status'}</span></td>
          <td>{c.powerAt ? `${fmtKw(c.kw)} kW` : 'Not reported'}<span className="ops-sub">{fresh ? 'Recent' : 'Not live'}{c.powerAt ? ` · ${fmtAgo(c.powerAt)}` : ''}</span></td>
          <td>{h.load.config.enabled ? confirmed ? `${fmtKw(allocation.limitKw)} kW` : 'Unconfirmed / expired' : 'Sharing off'}<a className="ops-sub" href={`#/homes/${h.id}/load`}>Site sharing</a></td>
          <td>{c.activeSessions.length ? <>{c.activeSessions.length} active<span className="ops-sub">{fmtKwh(c.activeSessions.reduce((sum, s) => sum + s.energyKwh, 0))} kWh · {fmtDuration(c.activeSessions[0].startedAt)}</span></> : 'None'}</td>
          <td>{fmtAgo(c.lastSeen)}<span className="ops-sub">{c.lastMessage || 'No messages'}</span></td><td>{[c.vendor, c.model].filter(Boolean).join(' ') || 'Unknown'}<span className="ops-sub">{c.firmware || 'Firmware not reported'}</span></td>
        </tr>;
      })}</tbody></table></div>}
  </>;
}

function Alerts({ data, user, reload, compact = false }) {
  const [show, setShow] = useState('open');
  const [severity, setSeverity] = useState('');
  const [run, busy] = useAction();
  const names = new Map(data.homes.map(h => [h.id, h.name]));
  const items = data.alerts.filter(a => (show === 'all' || (show === 'open' ? !a.resolved_at : a.resolved_at)) && (!severity || a.severity === severity));
  const change = (id, body) => run(() => api(`/operations/alerts/${id}`, { method: 'POST', body }), 'Alert updated').then(r => { if (r) reload(); });
  return <section className={compact ? 'panel' : 'stack'} aria-label="Operations alerts">
    <div className="panel-head"><h2>{compact ? 'Open alerts' : 'Incident queue'}</h2>{compact && <a href="#/alerts">View all alerts</a>}</div>
    {!compact && <div className="filter-bar"><Field label="Alert status">{id => <select id={id} value={show} onChange={e => setShow(e.target.value)}><option value="open">Open</option><option value="recovered">Recovered</option><option value="all">Open and recovered</option></select>}</Field><Field label="Severity">{id => <select id={id} value={severity} onChange={e => setSeverity(e.target.value)}><option value="">All severities</option><option value="critical">Critical</option><option value="warning">Warning</option></select>}</Field></div>}
    {items.length === 0 ? <Empty title={show === 'open' ? 'No open alerts' : 'No alerts match this view'}>Conditions are checked every 30 seconds. Recovered incidents remain visible for seven days.</Empty> : <ul className="ops-alert-list">{(compact ? items.slice(0, 4) : items).map(a => <li key={a.id}>
      <div className="ops-alert-heading"><strong className={a.severity === 'critical' ? 'ops-critical' : 'ops-warning'}>{a.resolved_at ? 'Recovered' : a.severity === 'critical' ? 'Critical' : 'Warning'}</strong><span className="tiny">{a.resolved_at ? `Recovered ${fmtAgo(a.resolved_at)}` : `Detected ${fmtAgo(a.first_seen)}`}</span></div>
      <p>{a.message}</p><p className="quiet"><a href={a.charger_id ? `#/chargers/${encodeURIComponent(a.charger_id)}` : `#/homes/${a.home_id}/load`}>{a.charger_id || 'Site meter'}</a> · {names.get(a.home_id)} · {a.code}</p>
      <p className="hint">{a.acknowledged_by ? `Acknowledged by ${a.acknowledged_by} ${fmtAgo(a.acknowledged_at)}` : 'Not acknowledged'}{a.assigned_to ? ` · Assigned to ${a.assigned_to}` : ''}</p>
      {!compact && !a.resolved_at && can(user, 'alerts.manage') && <div className="ops-alert-actions">{!a.acknowledged_by && <button className="btn" disabled={busy} onClick={() => change(a.id, { acknowledge: true })}>Acknowledge</button>}
        <Field label={`Assign ${a.charger_id || names.get(a.home_id)}: ${a.code}`}>{id => <select id={id} value={a.assigned_to || ''} disabled={busy} onChange={e => change(a.id, { assignedTo: e.target.value || null })}><option value="">Unassigned</option>{data.assignees.filter(p => p.homes.includes(a.home_id)).map(p => <option key={p.username}>{p.username}</option>)}</select>}</Field>
      </div>}
    </li>)}</ul>}
    {compact && items.length > 4 && <a href="#/alerts">{items.length - 4} more open alerts</a>}
    {!compact && data.alerts.length >= 500 && <p className="hint">Showing the latest 500 matching-scope incidents. Fleet counts include every open alert.</p>}
  </section>;
}

// States that need someone's attention: their counts turn red only when above zero
const HOT = new Set(['faulted', 'offline', 'unavailable']);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
// What the open alerts are, e.g. "1 fault, 2 offline", so the tile is more than a second Faulted count
const alertKinds = alerts => Object.entries((alerts || []).filter(a => !a.resolved_at)
  .reduce((n, a) => ({ ...n, [a.code.replace(/^load:/, 'site limit: ')]: (n[a.code.replace(/^load:/, 'site limit: ')] || 0) + 1 }), {}))
  .map(([code, n]) => `${n} ${code}`).join(', ');

export default function Operations({ user, view = 'overview' }) {
  const operations = useResource(() => api('/operations'), []);
  const { query } = useRoute();
  const queryState = query.get('state') || '';
  const [filter, setFilter] = useState(queryState);
  const [search, setSearch] = useState('');
  const [homeId, setHomeId] = useState('');
  useEffect(() => { const timer = setInterval(operations.reload, 15_000); return () => clearInterval(timer); }, [operations.reload]);
  useEffect(() => setFilter(queryState), [queryState]);
  if (!operations.data) return operations.error ? <ErrorBox error={operations.error} retry={operations.reload} /> : <Loading what="operations" />;
  const d = operations.data;
  const title = view === 'chargers' ? 'All chargers' : view === 'alerts' ? 'Alerts' : 'Operations overview';
  return <div className="stack-lg">
    <div className="page-head"><div><h1>{title}</h1><p className="quiet">{count(d.homes.length, 'home')} and {count(d.chargers.length, 'charger')}, updated {fmtAgo(d.at)}</p></div><button className="btn" disabled={operations.loading} onClick={operations.reload}>Refresh operations</button></div>
    {operations.error && <ErrorBox error={operations.error} retry={operations.reload} />}
    {view === 'chargers' ? <ChargerList data={d} {...{ filter, setFilter, search, setSearch, homeId, setHomeId }} /> : view === 'alerts' ? <Alerts data={d} user={user} reload={operations.reload} /> : <>
      <Alerts data={d} user={user} reload={operations.reload} compact />
      <div className="ops-groups" aria-label="Fleet totals">
        {GROUPS.map(([title, states]) => <section key={title} className="ops-group" aria-label={title}>
          <h2 className="ops-group-title">{title}</h2>
          <div className="ops-kpis">
            {states.map(state => <a key={state} className={`ops-kpi ops-kpi-${state}${HOT.has(state) && d.counts[state] > 0 ? ' ops-kpi-hot' : ''}`} href={`#/chargers?state=${state}`}><span>{STATES[state]}</span><strong>{d.counts[state]}</strong><span className="hint">{MEANS[state]}</span></a>)}
            {title === 'Needs attention' && <a className={`ops-kpi ops-kpi-alert${d.alertCounts.open > 0 ? ' ops-kpi-hot' : ''}`} href="#/alerts"><span>Open alerts</span><strong>{d.alertCounts.open}</strong><span className="hint">{alertKinds(d.alerts) || 'Nothing to check'}</span></a>}
          </div>
        </section>)}
      </div>
      <HomesNow data={d} />
      <div className="ops-totals"><div><span>Recent reported power</span><strong>{d.power.reporting ? fmtKw(d.power.kw) : '-'} <small>kW</small></strong><span className="hint">{d.power.reporting} / {d.power.total} chargers reporting recent power</span></div><div><span>Energy today</span><strong>{fmtKwh(d.totals.today_kwh)} <small>kWh</small></strong></div><div><span>Active sessions</span><strong>{d.totals.active}</strong><span className="hint">{d.totals.today_sessions} started today</span></div></div>
    </>}
  </div>;
}
