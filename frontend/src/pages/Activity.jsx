import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useResource } from '../hooks';
import { Empty, ErrorBox, Field, fmtDateTime, Loading } from '../ui';

// Who did what: the server's audit log, for all homes or one, as sentences staff can read.
// The server stores an action key and a detail object; this turns both into plain words.

// Settings fields as people know them, with their unit
const FIELDS = {
  name: 'name', address: 'address', leeNumber: 'Lee number', tariffPerKwh: 'tariff (RM per kWh)', openAuth: 'unknown cards allowed',
  timezone: 'time zone', maxKw: 'max kW', phases: 'phases', homeId: 'home',
  enabled: 'on', siteLimitKw: 'site limit (kW)', fallbackKw: 'fallback (kW)', minCushionKw: 'cushion (kW)',
  staleAfterMin: 'reading too old after (min)', fusionMeterId: 'FusionSolar meter', fusionDevTypeId: 'meter type',
  fusionUnit: 'meter unit', fusionExportPositive: 'positive means export',
  mode: 'reading', manualKw: 'solar typed in (kW)', houseKw: 'house load (kW)', autoUrl: 'inverter address',
  autoField: 'JSON field', autoUnit: 'unit', autoInterval: 'read every (s)',
  role: 'role', homes: 'homes', email: 'email', stationCode: 'FusionSolar station', apiSolarMeter: 'smart meter',
};
const value = v => (typeof v === 'boolean' ? (v ? 'yes' : 'no') : Array.isArray(v) ? v.join(', ') || 'none' : v === null || v === '' ? 'none' : String(v));
const settings = d => Object.entries(d || {}).filter(([k]) => FIELDS[k])
  .map(([k, v]) => (k === 'enabled' ? (v ? 'turned on' : 'turned off') : `${FIELDS[k]} ${value(v)}`)).join(', ');
const on = d => (d?.charge_point || d?.charger ? ` on ${d.charge_point || d.charger}` : '');

const SENTENCES = {
  login: () => 'Signed in',
  'login.failed': () => 'Sign-in failed (wrong password)',
  'password.changed': () => 'Changed their password',
  'password.reset_by_email': () => 'Reset their password with an email code',
  'password.reset_code_sent': () => 'Asked for a password reset code',
  'password.reset_code_failed': () => 'Asked for a password reset code, but the email could not be sent',
  'signup.bad_join_code': d => `Sign-up refused for ${d.username}: wrong home code`,
  'signup.code_sent': d => `Started sign-up as ${d.username} (${d.email})`,
  'signup.completed': d => `Finished sign-up (${d.email})`,
  'user.created': d => `Created account ${d.username} (${d.role}${d.bootstrap ? ', first admin' : ''})`,
  'user.updated': d => `Changed account ${d.username}: ${settings({ role: d.role, homes: d.homes, email: d.email }) || 'no change'}`,
  'user.password_reset': d => `Made a new password for ${d.username}`,
  'user.removed': d => `Removed account ${d.username}`,
  'user.emailed': d => `Emailed ${d.username}: ${d.subject}`,
  'user.email_failed': d => `Could not email ${d.username}: ${d.error}`,
  'user.card_set': d => `Set their charging card to ${d.idTag}`,
  'user.card_removed': () => 'Removed their charging card',
  'setup.test_email_sent': d => `Sent a test email to ${d.to}`,
  'setup.test_email_failed': d => `Test email to ${d.to} failed: ${d.error}`,
  'setup.meter_test_tools': d => (d.on ? 'Showed the meter testing tools' : 'Hid the meter testing tools'),
  'home.created': d => `Added home ${d.name}${d.leeNumber ? ` (Lee ${d.leeNumber})` : ''}`,
  'home.updated': d => `Changed home settings: ${settings(d)}`,
  'home.removed': d => `Removed home ${d.name}`,
  'home.join_code_new': () => 'Made a new homeowner sign-up code',
  'home.join_code_off': () => 'Turned off homeowner sign-up',
  'charger.created': d => `Added charger ${d.id}`,
  'charger.approved': d => `Approved new charger ${d.id}`,
  'charger.rejected': d => `Rejected new charger ${d.id}`,
  'charger.updated': d => `Changed charger settings: ${settings(d)}`,
  'charger.password_reset': d => `Made a new password for charger ${d.id}`,
  'charger.removed': d => `Removed charger ${d.id}`,
  'session.force_closed': d => `Marked session ${d.id}${on(d)} as finished`,
  'card.saved': d => `Saved card ${d.idTag} (${d.status})`,
  'card.removed': d => `Removed card ${d.idTag}`,
  'car_profile.created': d => `Added car profile ${d.name}`,
  'car_profile.removed': d => `Removed car profile ${d.name}`,
  'car_profile.applied': d => `Used car profile ${d.name}${on(d)}`,
  'solar.updated': d => `Changed solar settings: ${settings(d)}`,
  'solar.cleared': () => 'Turned solar charging off',
  'load.updated': d => `Changed site limit settings: ${settings(d)}`,
  'load.meter_key_created': d => `Made meter key ${d.name}`,
  'load.meter_key_revoked': () => 'Revoked a meter key',
  // Commands from the apps and the dashboard
  'ocpp.start': d => `Started charging${on(d)}`,
  'ocpp.stop': d => `Stopped charging${on(d)}`,
  'ocpp.reset': d => `Restarted the charger${on(d)}`,
  'ocpp.unlock': d => `Unlocked the connector${on(d)}`,
  'ocpp.availability': d => `Changed availability${on(d)}`,
  'ocpp.set_config': d => (d.key ? `Set ${d.key} to ${d.value === '' ? '(empty)' : d.value}${on(d)}` : `Changed a charger setting${on(d)}`),
  'ocpp.set_limit': d => `Set a charging limit${on(d)}`,
  'ocpp.set_max_current': d => `Set the maximum current${on(d)}`,
  'ocpp.clear_limit': d => `Cleared a charging limit${on(d)}`,
  'ocpp.reserve': d => `Reserved a connector${on(d)}`,
  'ocpp.cancel_reservation': d => `Cancelled a reservation${on(d)}`,
  'ocpp.update_firmware': d => `Started a firmware update${on(d)}`,
  'ocpp.get_diagnostics': d => `Asked for diagnostics${on(d)}`,
  'ocpp.send_local_list': d => `Sent the card list${on(d)}`,
  'ocpp.clear_cache': d => `Cleared the card cache${on(d)}`,
  'ocpp.data_transfer': d => `Sent a vendor message${on(d)}`,
  'ocpp.command': d => `Sent an OCPP command${on(d)}`,
  'ocpp.force_close': () => 'Marked a session as finished',
  'cpms.tag_save': () => 'Saved a card (app)',
  'cpms.tag_delete': () => 'Removed a card (app)',
  'cpms.car_profile_save': () => 'Saved a car profile (app)',
  'cpms.car_profile_delete': () => 'Removed a car profile (app)',
  'cpms.car_profile_apply': d => `Used a car profile${on(d)} (app)`,
  'cpms.solar_set': () => 'Changed solar settings (app)',
  'cpms.solar_manual': () => 'Typed in the solar output (app)',
  'cpms.solar_clear': () => 'Turned solar charging off (app)',
  'driver.start': d => `Started charging${on(d)} (app)`,
  'driver.stop': d => `Stopped charging${on(d)} (app)`,
  'driver.reserve': d => `Reserved a charger${on(d)} (app)`,
  'driver.cancel_reservation': d => `Cancelled a reservation${on(d)} (app)`,
};

// An action this page does not know yet still reads as words: "ocpp.ChangeConfiguration" -> "Sent Change Configuration"
function fallback(action, d) {
  const last = action.split('.').pop().replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  const extra = settings(d);
  return `${action.startsWith('ocpp.') && /[A-Z]/.test(last[0]) ? 'Sent ' : ''}${last.charAt(0).toUpperCase()}${last.slice(1)}${on(d)}${extra ? `: ${extra}` : ''}`;
}

function sentence(action, detail) {
  const d = detail || {};
  try {
    return (SENTENCES[action] || (() => fallback(action, d)))(d);
  } catch {
    return fallback(action, d);
  }
}

const KINDS = [
  ['', 'Everything'], ['commands', 'Charger commands'], ['chargers', 'Chargers and sessions'], ['sitelimit', 'Site limit'],
  ['cards', 'Cards'], ['profiles', 'Car profiles'], ['homes', 'Homes'], ['accounts', 'Accounts'], ['signin', 'Sign-ins and passwords'], ['setup', 'Setup'],
];
const NO_FILTER = { kind: '', actor: '', from: '', to: '', q: '' };

// Filters go to the server, so they search the whole log, not only the latest entries
const PAGE = 50;

function query({ kind, actor, from, to, q }, homeId) {
  const p = new URLSearchParams();
  if (homeId) p.set('homeId', homeId);
  if (kind) p.set('kind', kind);
  if (actor.trim()) p.set('actor', actor.trim());
  // Whole days in the viewer's own time zone: from their midnight to the midnight after "to"
  if (from) p.set('from', new Date(`${from}T00:00`).toISOString());
  if (to) { const end = new Date(`${to}T00:00`); end.setDate(end.getDate() + 1); p.set('to', end.toISOString()); }
  if (q.trim()) p.set('q', q.trim());
  return p.toString();
}

// Page numbers: the first, the last, and two either side of the current one; gaps shown as "…"
function pageList(page, pages) {
  const keep = new Set([1, pages]);
  for (let n = page - 2; n <= page + 2; n++) if (n >= 1 && n <= pages) keep.add(n);
  const out = [];
  [...keep].sort((a, b) => a - b).forEach((n, i, all) => { if (i && n - all[i - 1] > 1) out.push(`gap${n}`); out.push(n); });
  return out;
}

function Pager({ page, pages, go }) {
  return <nav className="pager" aria-label="Activity pages">
    <button type="button" className="btn btn-small" disabled={page === 1} onClick={() => go(page - 1)}>Previous</button>
    {pageList(page, pages).map(n => (typeof n === 'string'
      ? <span key={n} className="pager-gap" aria-hidden="true">…</span>
      : <button key={n} type="button" className={`pager-num${n === page ? ' pager-on' : ''}`} aria-current={n === page ? 'page' : undefined} aria-label={`Page ${n}`} onClick={() => go(n)}>{n}</button>))}
    <button type="button" className="btn btn-small" disabled={page === pages} onClick={() => go(page + 1)}>Next</button>
  </nav>;
}

export default function Activity({ homeId, embedded }) {
  const [filter, setFilter] = useState(NO_FILTER);
  const [search, setSearch] = useState('');
  // The text search waits for a pause in typing instead of asking the server on every key
  useEffect(() => {
    const t = setTimeout(() => setFilter(f => (f.q === search ? f : { ...f, q: search })), 400);
    return () => clearTimeout(t);
  }, [search]);
  const qs = query(filter, homeId);
  // Numbered pages of 50; a new filter starts again at page 1
  const [at, setAt] = useState({ qs, page: 1 });
  if (at.qs !== qs) setAt({ qs, page: 1 });
  const page = at.qs === qs ? at.page : 1;
  const rows = useResource(() => api(`/audit?${qs}&limit=${PAGE}&offset=${(page - 1) * PAGE}`), [qs, page]);
  const total = useResource(() => api(`/audit/count?${qs}`), [qs]);
  const shown = rows.data;
  const pages = total.data ? Math.max(1, Math.ceil(total.data.total / PAGE)) : null;
  const top = useRef(null);
  const go = n => { setAt({ qs, page: n }); top.current?.scrollIntoView({ block: 'start' }); };
  const [actors, setActors] = useState([]);
  useEffect(() => {
    if (rows.data?.length) setActors(a => [...new Set([...a, ...rows.data.map(r => r.actor).filter(Boolean)])].sort());
  }, [rows.data]);
  const set = k => e => setFilter({ ...filter, [k]: e.target.value });
  const filtered = qs !== query(NO_FILTER, homeId);

  const bar = (
    <form className="filter-bar" role="search" aria-label="Filter the activity" onSubmit={e => e.preventDefault()}>
      <Field label="Type">
        {id => <select id={id} value={filter.kind} onChange={set('kind')}>{KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}
      </Field>
      <Field label="Who">
        {id => (
          <>
            <input id={id} list={`${id}-people`} value={filter.actor} onChange={set('actor')} placeholder="Anyone" />
            <datalist id={`${id}-people`}>{actors.map(a => <option key={a} value={a} />)}</datalist>
          </>
        )}
      </Field>
      <Field label="From">{id => <input id={id} type="date" value={filter.from} max={filter.to || undefined} onChange={set('from')} />}</Field>
      <Field label="To">{id => <input id={id} type="date" value={filter.to} min={filter.from || undefined} onChange={set('to')} />}</Field>
      <Field label="Search">{id => <input id={id} type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Card, charger, setting..." />}</Field>
      {filtered && <button type="button" className="btn btn-ghost" onClick={() => { setFilter(NO_FILTER); setSearch(''); }}>Clear filters</button>}
    </form>
  );

  const body = (() => {
    if (rows.error && !rows.data) return <ErrorBox error={rows.error} retry={rows.reload} />;
    if (!rows.data) return <Loading what="activity" />;
    if (!shown.length) {
      return filtered
        ? <Empty title="Nothing matches these filters">Widen the dates, or clear the filters.</Empty>
        : <Empty title="Nothing recorded yet">Sign-ins, changes and commands appear here.</Empty>;
    }
    return (
      <>
        <p className="tiny" aria-live="polite">{total.data
          ? `${((page - 1) * PAGE + 1).toLocaleString('en-MY')} to ${((page - 1) * PAGE + shown.length).toLocaleString('en-MY')} of ${total.data.total.toLocaleString('en-MY')} entries`
          : `${shown.length} entries`}</p>
        <div className="table-wrap" ref={top}>
          <table className="table">
            <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What happened</th></tr></thead>
            <tbody>
              {shown.map(r => (
                <tr key={r.id}>
                  <td>{fmtDateTime(r.ts)}</td>
                  <td>{r.actor || 'system'}</td>
                  <td className="wrap">{sentence(r.action, r.detail)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.error && <ErrorBox error={rows.error} retry={rows.reload} />}
        {pages > 1 && <Pager page={page} pages={pages} go={go} />}
      </>
    );
  })();
  if (embedded) return <section className="stack">{bar}{body}</section>;
  return <div className="stack-lg"><h1>Activity</h1><div className="stack">{bar}{body}</div></div>;
}
