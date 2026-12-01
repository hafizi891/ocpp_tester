import { useEffect, useState } from 'react';
import { siteCommand } from '../api';
import { ErrorBox, Loading, useAction } from '../ui';

// The settings stored on the charger itself (OCPP GetConfiguration / ChangeConfiguration), read live
// from the charger. The ones that matter day to day are grouped with plain explanations; every key
// the charger reports is also listed under "All settings". Keys a charger does not report are not
// shown: what exists depends on the make.

const GROUPS = [
  {
    title: 'Without internet',
    keys: [
      ['LocalAuthorizeOffline', 'Use the card list when offline', 'The charger checks cards against the list SolGrid keeps on it while it cannot reach the server.'],
      ['AuthorizationCacheEnabled', 'Remember recently used cards', 'Cards SolGrid accepted recently also work offline.'],
      ['LocalPreAuthorize', 'Start listed cards at once', 'Known cards start without waiting for the server.'],
      ['AllowOfflineTxForUnknownId', 'Allow unknown cards offline', 'Any card can charge while offline. Usually left off.'],
      ['OfflineCharging', 'Offline charging (vendor setting)', 'Whether the charger charges at all without a connection. Exact meaning: ask the manufacturer.'],
      ['OfflineCurrent', 'Offline current, A (vendor setting)', 'The current used while offline, if the charger supports it. Exact meaning: ask the manufacturer.'],
    ],
  },
  {
    title: 'Starting a charge',
    keys: [
      ['AuthorizationEnabled', 'Cards required', 'Off: anyone who plugs in can charge (vendor setting on some makes).'],
      ['FreeIdToken', 'Free charging card ID (vendor setting)', 'Plug in and charge without a card: sessions use this ID. Put the homeowner\'s card ID here so sessions count as theirs.'],
      ['AutoChargeEnabled', 'AutoCharge: the car is the card (vendor setting)', 'The charger sends the car\'s own ID (prefix below) instead of a card, if the car and charger can exchange it.'],
      ['AutoChargePrefix', 'AutoCharge ID prefix', 'Added in front of the car\'s ID, e.g. VID:.'],
      ['ISO15118Enabled', 'ISO 15118 (Plug & Charge)', 'Needs a car and a certificate setup that support it.'],
      ['AuthorizeRemoteTxRequests', 'Check cards for remote starts', 'Off: a start from the app or dashboard needs no card check.'],
      ['StopTransactionOnInvalidId', 'Stop when a card turns out invalid', 'The server rejects a card after charging has already started: On stops the session.'],
    ],
  },
  {
    title: 'Connection and meter',
    keys: [
      ['HeartbeatInterval', 'Heartbeat (seconds)', 'How often the charger says it is still there.'],
      ['WebSocketPingInterval', 'Connection ping (seconds)', 'Keeps the connection open; under 100 s if a proxy sits in between.'],
      ['MeterValueSampleInterval', 'Meter reading every (seconds)', 'The site limit uses these live readings; 10 to 30 s is right.'],
      ['MeterValuesSampledData', 'Meter values sent', 'Power.Active.Import must be in the list for load balancing.'],
    ],
  },
];

// The other OCPP 1.6 keys (and its security extension), for the "All settings" list. Keys the OCPP
// standard does not define are the maker's own: their meaning is not guessed here.
const STANDARD = {
  AuthorizationKey: ['Charger password', 'The password the charger uses to connect to SolGrid. It can be changed, never read back.'],
  BlinkRepeat: ['Light blinks', 'How many times the light blinks when the charger is asked to blink.'],
  ChargeProfileMaxStackLevel: ['Highest limit level', 'How many levels of charging limits the charger can stack.'],
  ChargingScheduleAllowedChargingRateUnit: ['Limit units', 'Whether limits can be set in amps (Current), watts (Power), or both.'],
  ChargingScheduleMaxPeriods: ['Steps per schedule', 'The most time steps one charging schedule can have.'],
  ClockAlignedDataInterval: ['Clock-aligned meter reading (seconds)', 'Sends a meter reading at fixed clock times, e.g. 900 for every quarter hour. 0 turns it off.'],
  ConnectionTimeOut: ['Time to plug in (seconds)', 'After a card is accepted, how long the driver has to plug in before the start is cancelled.'],
  ConnectorPhaseRotation: ['Phase wiring', 'How each connector\'s phases are wired to the supply, e.g. RST. Set by the installer.'],
  ConnectorPhaseRotationMaxLength: ['Phase wiring list size', 'How many connectors the phase wiring setting can describe.'],
  ConnectorSwitch3to1PhaseSupported: ['Can switch 3 to 1 phase', 'Whether the charger can move a session from three phases to one.'],
  CpoName: ['Operator name', 'The operator name used in the charger\'s security certificate.'],
  GetConfigurationMaxKeys: ['Settings per request', 'The most settings the charger returns in one request.'],
  LightIntensity: ['Light brightness (%)', 'How bright the charger\'s lights are.'],
  LocalAuthListEnabled: ['Card list on the charger', 'Whether the charger uses the card list SolGrid stores on it.'],
  LocalAuthListMaxLength: ['Card list size', 'The most cards the charger\'s list can hold.'],
  MaxChargingProfilesInstalled: ['Limits stored at once', 'The most charging limits the charger can keep at the same time.'],
  MaxEnergyOnInvalidId: ['Energy after a card turns invalid (Wh)', 'How much more the charger may deliver once a card is rejected mid-session.'],
  MeterValuesAlignedData: ['Clock-aligned meter values', 'Which values are sent at the clock-aligned times above.'],
  MeterValuesAlignedDataMaxLength: ['Clock-aligned list size', 'How many values that list can hold.'],
  MeterValuesSampledDataMaxLength: ['Meter values list size', 'How many values the meter values list can hold.'],
  MinimumStatusDuration: ['Status settle time (seconds)', 'How long a new status must last before the charger reports it. Stops flickering states.'],
  NumberOfConnectors: ['Connectors', 'How many cables or sockets the charger has.'],
  ReserveConnectorZeroSupported: ['Can reserve the whole charger', 'Whether a reservation can hold the whole charger rather than one connector.'],
  ResetRetries: ['Reset retries', 'How many times the charger tries again when a restart fails.'],
  SecurityProfile: ['Security level', '0: no password. 1: password. 2: password over an encrypted connection. 3: certificate. Raising it without the matching setup cuts the connection.'],
  SendLocalListMaxLength: ['Cards per list update', 'The most cards SolGrid can send to the charger in one update.'],
  StopTransactionOnEVSideDisconnect: ['Unplugging at the car ends the session', 'Off: pulling the cable out at the car only pauses the session.'],
  StopTxnAlignedData: ['Clock-aligned values in the session record', 'Which clock-aligned values go into the record of a finished session.'],
  StopTxnAlignedDataMaxLength: ['Session record list size (aligned)', 'How many values that list can hold.'],
  StopTxnSampledData: ['Sampled values in the session record', 'Which sampled values go into the record of a finished session.'],
  StopTxnSampledDataMaxLength: ['Session record list size (sampled)', 'How many values that list can hold.'],
  SupportedFeatureProfiles: ['OCPP features', 'The groups of OCPP functions this charger supports, e.g. SmartCharging.'],
  SupportedFeatureProfilesMaxLength: ['OCPP features list size', 'How many feature groups that list can hold.'],
  SupportedFileTransferProtocols: ['File transfer methods', 'How the charger can download firmware and upload logs, e.g. FTP or HTTPS.'],
  TransactionMessageAttempts: ['Session message attempts', 'How many times the charger tries to deliver a session message before giving up.'],
  TransactionMessageRetryInterval: ['Session message retry wait (seconds)', 'How long the charger waits between those attempts; the wait grows each time.'],
  UnlockConnectorOnEVSideDisconnect: ['Release the cable when unplugged at the car', 'Unlocks the cable at the charger once it is pulled out at the car.'],
};
const MAKER_HINT = 'The charger maker\'s own setting, not defined by OCPP. Check the charger manual before changing it.';
const KNOWN = { ...STANDARD, ...Object.fromEntries(GROUPS.flatMap(g => g.keys.map(([k, label, hint]) => [k, [label, hint]]))) };

const isBool = v => v === 'true' || v === 'false';

function Row({ k, label, hint, current, onSave, busy, canEdit }) {
  const [v, setV] = useState(current.value ?? '');
  useEffect(() => setV(current.value ?? ''), [current.value]);
  const changed = v !== (current.value ?? '');
  const locked = current.readonly || !canEdit;
  return (
    <div className="config-row">
      <div className="config-text">
        <span className="config-label">{label}</span>
        <span className="tiny mono">{k}{current.readonly ? ' · read-only' : ''}</span>
        {hint && <span className="hint">{hint}</span>}
      </div>
      <div className="config-control">
        {isBool(current.value) ? (
          <label className="check">
            <input type="checkbox" checked={v === 'true'} disabled={locked || busy} onChange={e => setV(e.target.checked ? 'true' : 'false')} />
            <span>{v === 'true' ? 'On' : 'Off'}</span>
          </label>
        ) : (
          <input aria-label={label} value={v} disabled={locked || busy} onChange={e => setV(e.target.value)} />
        )}
        {changed && !locked && <button className="btn btn-small btn-primary" disabled={busy} onClick={() => onSave(k, v)}>Save</button>}
      </div>
    </div>
  );
}

export default function ChargerConfig({ c, home, canEdit }) {
  const [keys, setKeys] = useState(null);
  const [error, setError] = useState(null);
  const [run, busy] = useAction();

  async function read() {
    setError(null);
    try {
      const r = await siteCommand(home, { cmd: 'ocpp.get_config', charge_point: c.id });
      setKeys(Object.fromEntries((r.data?.keys || []).map(x => [x.key, x])));
    } catch (err) {
      setError(err);
    }
  }
  useEffect(() => { read(); }, [c.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function save(key, value) {
    const r = await run(() => siteCommand(home, { cmd: 'ocpp.set_config', charge_point: c.id, key, value }), x => x.msg);
    if (r) setKeys(k => ({ ...k, [key]: { ...k[key], value } }));
  }

  return (
    <section className="panel" aria-labelledby="h-config">
      <div className="panel-head">
        <h2 id="h-config" className="section-title">Settings on the charger</h2>
        <button className="btn btn-small btn-ghost" disabled={busy} onClick={read}>Read again</button>
      </div>
      {!canEdit && <p className="hint">You can see these settings; a technician or super admin changes them.</p>}
      {error && <ErrorBox error={error} retry={read} />}
      {!keys && !error && <Loading what="settings from the charger" />}
      {keys && GROUPS.map(g => {
        const present = g.keys.filter(([k]) => keys[k]);
        if (!present.length) return null;
        return (
          <div key={g.title} className="panel-sub">
            <h3>{g.title}</h3>
            {present.map(([k, label, hint]) => (
              <Row key={k} k={k} label={label} hint={hint} current={keys[k]} onSave={save} busy={busy} canEdit={canEdit} />
            ))}
          </div>
        );
      })}
      {keys && (
        <details className="panel-sub">
          <summary className="config-summary">All settings ({Object.keys(keys).length})</summary>
          {Object.values(keys).sort((a, b) => a.key.localeCompare(b.key)).map(x => (
            <Row key={x.key} k={x.key} label={KNOWN[x.key]?.[0] || x.key} hint={KNOWN[x.key] ? KNOWN[x.key][1] : MAKER_HINT}
              current={x} onSave={save} busy={busy} canEdit={canEdit} />
          ))}
        </details>
      )}
    </section>
  );
}
