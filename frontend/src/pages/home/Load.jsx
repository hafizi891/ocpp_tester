import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useResource } from '../../hooks';
import { ErrorBox, Field, fmtAgo, fmtKw, Loading, useAction, useToast } from '../../ui';
import { can } from '../../perm';

// Site limit (dynamic load balancing): keeps the home under its supply limit using the chargers'
// live power and a late building meter reading. The page reads top to bottom as the job goes:
// what is happening now, the limits, then where the meter reading comes from.

const MODE = {
  active: 'Keeping the home under its limit',
  'no reading': 'No meter reading yet, so the chargers share the safe fallback',
  stale: 'The last meter reading is too old, so the chargers share the safe fallback',
};

// What the controller is doing now: the one number that matters (power left for the cars), then why
function Status({ config, status, admin }) {
  if (!config.enabled) {
    return (
      <section className="panel" aria-label="Site limit status">
        <p className="limit-label">Site limit is off</p>
        <p className="quiet">The chargers can use their full power. {admin ? 'Set the limits below and tick "Keep this home under its limit" to turn it on.' : 'Staff can turn it on.'}</p>
      </section>
    );
  }
  return (
    <section className="panel limit-on" aria-label="Site limit status">
      <div className="panel-head">
        <p className="limit-label">Site limit {fmtKw(config.siteLimitKw)} kW</p>
        {status.lastRun && <span className="tiny">checked {fmtAgo(status.lastRun)}</span>}
      </div>
      {!status.lastRun ? <p className="quiet">Starting: the first check runs within 30 seconds.</p> : (
        <>
          <p>
            <span className="readout-value limit-value">{fmtKw(status.spareKw)}<span className="readout-unit">kW</span></span>
            <span className="quiet"> {status.chargers?.length === 1 ? 'for the charger now' : 'for the cars now'}. {MODE[status.mode] || status.mode}.</span>
          </p>
          <dl className="facts-grid">
            <div><dt>Cars drawing now</dt><dd>{fmtKw(status.carsKw)} kW</dd></div>
            <div><dt>Building load</dt><dd>{status.buildingKw == null ? 'no reading' : `${fmtKw(status.buildingKw)} kW`}</dd></div>
            <div><dt>Safety cushion</dt><dd>{status.cushionKw == null ? '-' : `${fmtKw(status.cushionKw)} kW`}</dd></div>
            <div><dt>Last meter reading</dt><dd>{status.reading ? `${fmtKw(status.reading.kw)} kW, ${fmtAgo(status.reading.at)}` : 'none yet'}</dd></div>
            <div><dt>Safe floor per charger</dt><dd>{fmtKw(status.floorKw)} kW</dd></div>
          </dl>
          {status.chargers?.length === 1 && (
            <p className="quiet">{status.chargers[0].name} may draw up to {fmtKw(status.chargers[0].limitKw)} kW now{status.chargers[0].paused ? ': paused, not enough spare power' : status.chargers[0].charging ? `, and is drawing ${fmtKw(status.chargers[0].nowKw)} kW` : ', no car charging'}.</p>
          )}
          {status.chargers?.length > 1 && (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th scope="col">Charger</th><th scope="col" className="num">Limit now</th><th scope="col">State</th></tr></thead>
                <tbody>
                  {status.chargers.map(c => (
                    <tr key={c.id}>
                      <td>{c.name}{c.name !== c.id && <span className="quiet"> ({c.id})</span>}</td>
                      <td className="num">{fmtKw(c.limitKw)} kW</td>
                      <td>{c.paused ? 'paused: not enough spare power' : c.charging ? `charging, ${fmtKw(c.nowKw)} kW` : 'no car charging'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// A gateway, or a script reading the inverter's API, sends the meter readings with a meter key:
// it can only send this home's readings
function MeterKeys({ home }) {
  const keys = useResource(() => api(`/homes/${home.id}/load/keys`), [home.id]);
  const [made, setMade] = useState(null);
  const [run, busy] = useAction();
  const toast = useToast();
  const url = `${window.location.origin}/api/homes/${home.id}/load/reading`;
  const example = made && `curl -X POST ${url} \\\n  -H "Authorization: Bearer ${made.key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"watts": 18500, "at": "2026-11-05T14:05:00+08:00"}'`;

  return (
    <div className="panel-sub">
      <div className="panel-head">
        <h3>From a gateway or script (meter key)</h3>
        <button className="btn btn-small" disabled={busy} onClick={() => run(() => api(`/homes/${home.id}/load/keys`, { method: 'POST', body: {} }), 'Meter key made').then(r => { if (r) { setMade(r); keys.reload(); } })}>Make a meter key</button>
      </div>
      <p className="hint">
        It sends the site's total grid import, chargers included, every few minutes as <span className="mono">watts</span> or <span className="mono">kw</span>,
        with the meter's own time in <span className="mono">at</span>. A meter key can only send this home's readings.
      </p>
      {made && (
        <div className="stack">
          <p><strong>Copy the key now: it is not shown again.</strong></p>
          <pre className="log-payload">{example}</pre>
          <div className="actions-left">
            <button className="btn" onClick={() => navigator.clipboard?.writeText(made.key).then(() => toast('Key copied'), () => toast('Copy failed: select the text instead', 'error'))}>Copy key</button>
            <button className="btn btn-ghost" onClick={() => setMade(null)}>Done</button>
          </div>
        </div>
      )}
      {keys.error && !keys.data && <ErrorBox error={keys.error} retry={keys.reload} />}
      {!keys.data && !keys.error && <Loading what="meter keys" />}
      {keys.data?.length === 0 && <p className="quiet">No meter keys yet.</p>}
      {keys.data?.length > 0 && (
        <ul className="list">
          {keys.data.map(k => (
            <li key={k.id} className="list-row">
              <span><span className="mono">{k.prefix}…</span> {k.name}<span className="quiet"> · {k.lastUsedAt ? `last reading ${fmtAgo(k.lastUsedAt)}` : 'not used yet'}</span></span>
              <button className="btn btn-small btn-ghost" disabled={busy} onClick={() => run(() => api(`/homes/${home.id}/load/keys/${k.id}`, { method: 'DELETE' }), 'Meter key revoked').then(r => r && keys.reload())}>Revoke</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Reading the building meter from Huawei FusionSolar: pick the home's grid meter
function FusionMeter({ v, setF, fusionSolar, fusionStatus, onSave, busy }) {
  const [meters, setMeters] = useState(null);
  const [run, finding] = useAction();
  const set = k => e => setF({ ...v, [k]: e.target.value });
  if (!fusionSolar?.configured) {
    return (
      <div className="panel-sub">
        <h3>From Huawei FusionSolar</h3>
        <p className="quiet">Not connected on this server. IT adds the company's FusionSolar account to the server settings; then each home picks its grid meter here.</p>
      </div>
    );
  }
  return (
    <form className="panel-sub" onSubmit={onSave}>
      <h3>From Huawei FusionSolar</h3>
      <div className="inline-form">
        <Field label="Grid meter device ID" hint="Empty: this home does not read FusionSolar">
          {id => <input id={id} value={v.fusionMeterId} onChange={set('fusionMeterId')} inputMode="numeric" pattern="[0-9]{0,20}" />}
        </Field>
        <button type="button" className="btn" disabled={finding} onClick={() => run(() => api('/fusionsolar/meters')).then(r => r && setMeters(r))}>Find meters</button>
      </div>
      {meters && (meters.length ? (
        <ul className="list">
          {meters.map(m => (
            <li key={m.devId} className="list-row">
              <span>{m.stationName} · {m.devName} <span className="quiet mono">{m.devId} (type {m.devTypeId})</span></span>
              <button type="button" className="btn btn-small" onClick={() => setF({ ...v, fusionMeterId: m.devId, fusionDevTypeId: String(m.devTypeId) })}>Use this meter</button>
            </li>
          ))}
        </ul>
      ) : <p className="quiet">The account sees no grid meter or power sensor.</p>)}
      <div className="row-3">
        <Field label="Device type">{id => <select id={id} value={v.fusionDevTypeId} onChange={set('fusionDevTypeId')}><option value="17">Grid meter (type 17)</option><option value="47">Power sensor (type 47)</option></select>}</Field>
        <Field label="Unit of the meter's reading" hint="Huawei says kW; many meters send W">{id => <select id={id} value={v.fusionUnit} onChange={set('fusionUnit')}><option value="W">W</option><option value="kW">kW</option></select>}</Field>
        <Field label="A positive reading means">{id => <select id={id} value={String(v.fusionExportPositive)} onChange={set('fusionExportPositive')}><option value="true">Export to the grid (Huawei)</option><option value="false">Import from the grid</option></select>}</Field>
      </div>
      {fusionStatus && (
        <p className={fusionStatus.error ? 'form-error' : 'quiet'}>
          {fusionStatus.error ? `Last read failed: ${fusionStatus.error}`
            : `Last read ${fmtAgo(fusionStatus.at)}: the meter showed ${fusionStatus.raw} ${v.fusionUnit}, so grid import is ${fmtKw(fusionStatus.kw)} kW. While the house draws from the grid this must be positive.`}
        </p>
      )}
      <div className="actions-left"><button className="btn" disabled={busy}>Save meter</button></div>
    </form>
  );
}

export default function Load({ home, user }) {
  const load = useResource(() => api(`/homes/${home.id}/load`), [home.id]);
  const [f, setF] = useState(null);
  const [reading, setReading] = useState({ kw: '', minutesAgo: '5' });
  const [run, busy] = useAction();
  const admin = can(user, 'load.manage');

  // The controller runs every 30 s; follow it
  useEffect(() => {
    const t = setInterval(() => load.reload(), 10_000);
    return () => clearInterval(t);
  }, [home.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (load.error && !load.data) return <ErrorBox error={load.error} retry={load.reload} />;
  if (!load.data) return <Loading what="site limit" />;
  const { config, status } = load.data;
  const v = f || Object.fromEntries(Object.entries(config).map(([k, x]) => [k, typeof x === 'boolean' ? x : String(x)]));
  const set = k => e => setF({ ...v, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  async function save(e) {
    e.preventDefault();
    const body = {
      ...v, siteLimitKw: Number(v.siteLimitKw), fallbackKw: Number(v.fallbackKw), minCushionKw: Number(v.minCushionKw), staleAfterMin: Number(v.staleAfterMin),
      fusionDevTypeId: Number(v.fusionDevTypeId), fusionExportPositive: v.fusionExportPositive === true || v.fusionExportPositive === 'true',
    };
    const r = await run(() => api(`/homes/${home.id}/load`, { method: 'POST', body }), body.enabled ? 'Site limit saved and on' : 'Site limit saved');
    if (r) { setF(null); load.setData(r); }
  }

  async function sendReading(e) {
    e.preventDefault();
    const body = { kw: Number(reading.kw), minutesAgo: Number(reading.minutesAgo) };
    const r = await run(() => api(`/homes/${home.id}/load/reading`, { method: 'POST', body }), `Meter reading ${reading.kw} kW added`);
    if (r) { setReading({ ...reading, kw: '' }); load.setData(r); }
  }

  return (
    <div className="stack-lg">
      <Status config={config} status={status} admin={admin} />

      {admin ? (
        <form className="panel" onSubmit={save} aria-labelledby="h-limits">
          <h2 id="h-limits" className="section-title">Limits</h2>
          <label className="check">
            <input type="checkbox" checked={v.enabled} onChange={set('enabled')} />
            <span>Keep this home under its limit<span className="hint"> The charger gets what the building leaves, minus a safety cushion (several chargers share it). A lower session limit on a charger still applies.</span></span>
          </label>
          <div className="row-2">
            <Field label="Site limit (kW)" hint="The most the whole home may draw, e.g. its main supply">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.siteLimitKw} onChange={set('siteLimitKw')} required />}
            </Field>
            <Field label="Safe fallback (kW, all chargers together)" hint="Used without a recent meter reading, and left on the chargers if the server stops">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.fallbackKw} onChange={set('fallbackKw')} required />}
            </Field>
            <Field label="Smallest safety cushion (kW)" hint="Grows on its own to the building's biggest 5-minute jump">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.minCushionKw} onChange={set('minCushionKw')} required />}
            </Field>
            <Field label="A meter reading is too old after (minutes)">
              {id => <input id={id} type="number" min="5" max="60" step="1" value={v.staleAfterMin} onChange={set('staleAfterMin')} required />}
            </Field>
          </div>
          <div className="actions-left"><button className="btn btn-primary" disabled={busy}>Save limits</button></div>
        </form>
      ) : (
        <section className="panel" aria-labelledby="h-limits">
          <h2 id="h-limits" className="section-title">Limits</h2>
          <dl className="facts-grid">
            <div><dt>Site limit</dt><dd>{fmtKw(config.siteLimitKw)} kW</dd></div>
            <div><dt>Safe fallback</dt><dd>{fmtKw(config.fallbackKw)} kW</dd></div>
            <div><dt>Smallest cushion</dt><dd>{fmtKw(config.minCushionKw)} kW</dd></div>
          </dl>
        </section>
      )}

      {admin && (
        <section className="panel" aria-labelledby="h-readings">
          <h2 id="h-readings" className="section-title">Building meter readings</h2>
          <p className="hint">The site limit needs the home's total grid import every few minutes. It can come from any of these.</p>
          <FusionMeter v={v} setF={setF} fusionSolar={load.data.fusionSolar} fusionStatus={config.fusionMeterId ? status.fusion : null} onSave={save} busy={busy} />
          <MeterKeys home={home} />
          {config.enabled && (
            <form className="panel-sub" onSubmit={sendReading}>
              <h3>Typed in (for testing)</h3>
              <div className="inline-form">
                <Field label="Meter now (kW)">
                  {id => <input id={id} type="number" min="-10000" max="10000" step="0.1" value={reading.kw} onChange={e => setReading({ ...reading, kw: e.target.value })} required />}
                </Field>
                <Field label="Taken (minutes ago)">
                  {id => <input id={id} type="number" min="0" max="60" step="1" value={reading.minutesAgo} onChange={e => setReading({ ...reading, minutesAgo: e.target.value })} required />}
                </Field>
                <button className="btn" disabled={busy}>Add reading</button>
              </div>
              <p className="hint">Grid import with the chargers included, negative while exporting. Meters often report about 5 minutes late.</p>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
