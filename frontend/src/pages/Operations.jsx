import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { usePlotWidth, useResource, useRoute } from '../hooks';
import { can } from '../perm';
import { ChargeFlow, chargerState, Empty, ErrorBox, Field, fmtAgo, fmtDateTime, fmtDuration, fmtKw, fmtKwh, Loading, StateMark, useAction } from '../ui';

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
const time = (at, zone) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: zone });


function State({ state }) {
  return <span className={`ops-state ops-state-${state}`}>{STATES[state] || state}</span>;
}

function PowerChart({ charger, home, refreshAt }) {
  const [plotRef, width] = usePlotWidth();
  const [hours, setHours] = useState(1);
  const series = useResource(() => api(`/operations/power?chargerId=${encodeURIComponent(charger.id)}&hours=${hours}`), [charger.id, hours]);
  useEffect(() => { series.reload(); }, [refreshAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const points = series.data?.samples || [];
  const max = Math.max(1, ...points.map(p => Number(p.kw)));
  const start = points.length ? Date.parse(points[0].at) : 0;
  const end = points.length ? Date.parse(points.at(-1).at) : 1;
  const x = p => 48 + (Date.parse(p.at) - start) / Math.max(1, end - start) * (width - 64);
  const y = p => 180 - Number(p.kw) / max * 145;
  const segments = [];
  for (const p of points) {
    if (!segments.length || Date.parse(p.at) - Date.parse(segments.at(-1).at(-1).at) > home.load.config.chargerStaleAfterS * 1000) segments.push([]);
    segments.at(-1).push(p);
  }
  return <section className="panel ops-chart" aria-label="Charger power graph">
    <div className="panel-head"><div><h2>Measured charger power</h2><p className="hint">{charger.id}, {home.timezone}</p></div>
      <div className="seg" role="group" aria-label="Power graph period">{[1, 6, 24].map(h => <button key={h} className={`seg-btn${hours === h ? ' seg-on' : ''}`} aria-pressed={hours === h} onClick={() => setHours(h)}>{h} h</button>)}</div>
    </div>
    {series.error && <ErrorBox error={series.error} retry={series.reload} />}
    {!series.data && series.loading ? <Loading what="power history" /> : points.length === 0 ? <Empty title="No recorded power readings in this period">Fresh readings are saved while the server runs. They appear here after the next refresh.</Empty> : <>
      <svg ref={plotRef} className="ops-line-chart" viewBox={`0 0 ${width} 215`} role="img" aria-label={`${charger.id} measured power, ${points.length} recorded points, maximum ${fmtKw(max)} kW`}>
        {[0, 0.5, 1].map(n => <g key={n}><line x1="48" x2={width - 16} y1={180 - n * 145} y2={180 - n * 145} className="ops-axis" /><text x="40" y={184 - n * 145} textAnchor="end">{fmtKw(max * n)}</text></g>)}
        <text x="48" y="18">kW</text>
        {segments.map((segment, i) => <g key={i}><polyline className="ops-power-line" points={segment.map(p => `${x(p)},${y(p)}`).join(' ')} />{segment.length === 1 && <circle cx={x(segment[0])} cy={y(segment[0])} r="4" className="ops-power-point" />}</g>)}
        <text x="48" y="205">{time(points[0].at, home.timezone)}</text><text x={width - 16} y="205" textAnchor="end">{time(points.at(-1).at, home.timezone)}</text>
      </svg>
      <p className="hint">Measured power, not the charging limit. A gap means no reading.</p>
      <details className="ops-data"><summary>View power readings ({points.length})</summary><div className="table-wrap"><table className="table"><thead><tr><th scope="col">Measured at</th><th scope="col">kW</th></tr></thead><tbody>{points.slice().reverse().map(p => <tr key={p.at}><td>{fmtDateTime(p.at)}</td><td>{fmtKw(p.kw)}</td></tr>)}</tbody></table></div></details>
    </>}
  </section>;
}

function EnergyChart({ days, today }) {
  const [plotRef, width] = usePlotWidth();
  const zone = 'Asia/Kuala_Lumpur';
  const series = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(Date.parse(today) - (6 - i) * 86400_000);
    const key = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(date);
    return { day: key, kwh: days.find(d => d.day === key)?.kwh || 0 };
  });
  const max = Math.max(1, ...series.map(d => d.kwh));
  const total = series.reduce((sum, d) => sum + d.kwh, 0);
  const barStep = (width - 60) / 7;
  return <section className="panel ops-chart" aria-label="Weekly charging energy graph">
    <div className="panel-head"><div><h2>Energy over seven days</h2><p className="hint">All visible homes, {zone}</p></div><p className="ops-energy-total">{fmtKwh(total)} <span>kWh</span></p></div>
    {total === 0 ? <Empty title="No charging energy recorded this week" /> : <svg ref={plotRef} className="ops-line-chart" viewBox={`0 0 ${width} 215`} role="img" aria-label={`Seven-day session energy: ${fmtKwh(total)} kWh`}>
      {[0, 0.5, 1].map(n => <g key={n}><line x1="48" x2={width - 12} y1={180 - n * 145} y2={180 - n * 145} className="ops-axis" /><text x="40" y={184 - n * 145} textAnchor="end">{fmtKwh(max * n)}</text></g>)}
      {series.map((d, i) => <g key={d.day}><rect className="ops-energy-bar" x={48 + (i + 0.2) * barStep} y={180 - d.kwh / max * 145} width={barStep * 0.6} height={d.kwh / max * 145}><title>{d.day}: {fmtKwh(d.kwh)} kWh</title></rect><text x={48 + (i + 0.5) * barStep} y="205" textAnchor="middle">{d.day.slice(5)}</text></g>)}
    </svg>}
    <p className="hint">Counted on the day each session started.</p>
    <details className="ops-data"><summary>View daily energy</summary><ul>{series.map(d => <li key={d.day}><span>{d.day}</span><strong>{fmtKwh(d.kwh)} kWh</strong></li>)}</ul></details>
  </section>;
}

function Meter({ charger, home }) {
  const m = charger.meter;
  const age = Date.now() - Date.parse(charger.powerAt || '');
  const fresh = charger.connectionState === 'connected' && Number.isFinite(age) && age <= home.load.config.chargerStaleAfterS * 1000;
  const raw = home.load.status.reading;
  const staleGrid = raw && Date.now() - Date.parse(raw.at) > home.load.config.staleAfterMin * 60_000;
  const amps = charger.maxKw * 1000 / (230 * (charger.phases || 3));
  return <section className="panel" aria-label="Meter readings">
    <div className="panel-head"><h2>Meter readings</h2><a href={`#/chargers/${encodeURIComponent(charger.id)}`}>Open {charger.id}</a></div>
    <div className="ops-meter-grid">
      <div><p className="limit-label">Charger power</p><p className="ops-meter-number">{charger.powerAt ? fmtKw(charger.kw) : '-'} <span>kW</span></p><p className={fresh ? 'quiet' : 'ops-warning'}>{fresh ? 'Recent reading' : charger.powerAt ? 'Last known reading; not live' : 'No power reading yet'}{charger.powerAt && ` · ${fmtAgo(charger.powerAt)}`}</p></div>
      <div><p className="limit-label">Grid import at the home</p><p className="ops-meter-number">{raw ? fmtKw(raw.kw) : '-'} <span>kW</span></p><p className={staleGrid ? 'ops-warning' : 'quiet'}>{raw ? `${staleGrid ? 'Old reading' : 'Measured'} ${fmtAgo(raw.at)} · negative means export` : 'No building-meter reading supplied'}</p></div>
      <div><p className="limit-label">Energy register</p><p className="ops-meter-number">{fmtKwh(m?.total?.energy_kwh)} <span>kWh</span></p><p className="quiet">Cumulative charger meter, not session energy</p></div>
    </div>
    {!m ? <p className="quiet">Voltage and current appear when the charger sends MeterValues.</p> : <>
      <p className="hint">Measured {fmtAgo(m.at)}.</p>
      <div className="ops-phase-grid">{(Object.keys(m.phases || {}).length ? Object.entries(m.phases) : [['Total', m.total || {}]]).map(([phase, values]) => <div key={phase} className="ops-phase">
        <h3>{phase}</h3><dl><div><dt>Voltage</dt><dd>{values.voltage == null ? 'Not reported' : `${fmtKw(values.voltage)} V`}</dd></div><div><dt>Current</dt><dd>{values.current == null ? 'Not reported' : `${fmtKw(values.current)} A`}</dd></div></dl>
        {values.current != null && <><label className="hint" htmlFor={`phase-meter-${phase}`}>Current against configured {fmtKw(amps)} A circuit limit</label><meter id={`phase-meter-${phase}`} min="0" max={amps} value={values.current}>{fmtKw(values.current)} A</meter>{values.current > amps && <p className="ops-warning">Above configured circuit limit</p>}</>}
      </div>)}</div>
    </>}
    <a href={`#/homes/${home.id}/load`}>View site sharing and its accepted limits</a>
  </section>;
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
  const [selected, setSelected] = useState('');
  useEffect(() => { const timer = setInterval(operations.reload, 15_000); return () => clearInterval(timer); }, [operations.reload]);
  useEffect(() => setFilter(queryState), [queryState]);
  if (!operations.data) return operations.error ? <ErrorBox error={operations.error} retry={operations.reload} /> : <Loading what="operations" />;
  const d = operations.data;
  const c = d.chargers.find(c => c.id === selected) || d.chargers[0];
  const h = c && d.homes.find(h => h.id === c.homeId);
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
      {c && <div className="ops-picker"><Field label="Charger for graph and meter">{id => <select id={id} value={c.id} onChange={e => setSelected(e.target.value)}>{d.chargers.map(c => <option key={c.id} value={c.id}>{d.homes.find(h => h.id === c.homeId)?.name} · {c.name || c.id} ({c.id})</option>)}</select>}</Field><State state={c.state} /></div>}
      <div className="ops-graphs">{c ? <PowerChart charger={c} home={h} refreshAt={d.at} /> : <section className="panel"><Empty title="Add a charger to start collecting power history"><a href="#/homes">Open homes</a></Empty></section>}<EnergyChart days={d.energy} today={d.at} /></div>
      {c && <Meter charger={c} home={h} />}
    </>}
  </div>;
}
