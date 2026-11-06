import { api } from '../api';
import { useResource } from '../hooks';
import { Empty, ErrorBox, fmtDateTime, Loading } from '../ui';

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
  role: 'role', homes: 'homes', email: 'email',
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

export default function Activity({ homeId, embedded }) {
  const rows = useResource(() => api(`/audit?limit=200${homeId ? `&homeId=${homeId}` : ''}`), [homeId]);
  const body = (() => {
    if (rows.error && !rows.data) return <ErrorBox error={rows.error} retry={rows.reload} />;
    if (!rows.data) return <Loading what="activity" />;
    if (!rows.data.length) return <Empty title="Nothing recorded yet">Sign-ins, changes and commands appear here.</Empty>;
    return (
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What happened</th></tr></thead>
          <tbody>
            {rows.data.map(r => (
              <tr key={r.id}>
                <td>{fmtDateTime(r.ts)}</td>
                <td>{r.actor || 'system'}</td>
                <td className="wrap">{sentence(r.action, r.detail)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  })();
  if (embedded) return <section>{body}</section>;
  return <div className="stack-lg"><h1>Activity</h1>{body}</div>;
}
