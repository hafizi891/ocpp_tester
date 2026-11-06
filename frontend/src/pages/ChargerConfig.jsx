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
      ['StopTransactionOnInvalidId', 'Stop when a card turns out invalid', ''],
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
            <Row key={x.key} k={x.key} label={x.key} hint="" current={x} onSave={save} busy={busy} canEdit={canEdit} />
          ))}
        </details>
      )}
    </section>
  );
}
