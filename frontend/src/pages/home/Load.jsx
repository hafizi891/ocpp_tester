import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useResource } from '../../hooks';
import { ErrorBox, Field, fmtAgo, fmtKw, Loading, useAction, useToast } from '../../ui';
import { can } from '../../perm';

const MODE = {
  off: 'Off',
  active: 'Sharing the spare power',
  'no reading': 'No meter reading yet: chargers share the fallback',
  stale: 'Meter reading too old: chargers share the fallback',
};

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
    <section className="stack" aria-labelledby="h-meter">
      <div className="section-head">
        <h2 id="h-meter" className="section-title">Connect a meter</h2>
        <div className="actions-left">
          <button className="btn" disabled={busy} onClick={() => run(() => api(`/homes/${home.id}/load/keys`, { method: 'POST', body: {} }), 'Meter key made').then(r => { if (r) { setMade(r); keys.reload(); } })}>Make a meter key</button>
        </div>
      </div>
      <p className="hint">
        The gateway, or a script that reads the inverter's API, sends the site's total power (grid import, chargers included) every few minutes
        as <span className="mono">watts</span> or <span className="mono">kw</span>, with the meter's own time in <span className="mono">at</span>.
        A meter key can only send this home's readings.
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
        <ul className="stack">
          {keys.data.map(k => (
            <li key={k.id}>
              <span className="mono">{k.prefix}…</span> {k.name}
              <span className="quiet"> · {k.lastUsedAt ? `last reading ${fmtAgo(k.lastUsedAt)}` : 'not used yet'}</span>{' '}
              <button className="btn btn-small btn-ghost" disabled={busy} onClick={() => run(() => api(`/homes/${home.id}/load/keys/${k.id}`, { method: 'DELETE' }), 'Meter key revoked').then(r => r && keys.reload())}>Revoke</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Reading the building meter from Huawei FusionSolar: pick the home's grid meter
function FusionMeter({ v, setF, fusionSolar }) {
  const [meters, setMeters] = useState(null);
  const [run, busy] = useAction();
  const set = k => e => setF({ ...v, [k]: e.target.value });
  if (!fusionSolar?.configured) {
    return <p className="hint">FusionSolar is not set up on this server (FUSIONSOLAR_URL, FUSIONSOLAR_USER, FUSIONSOLAR_SYSTEM_CODE in .env). Readings come from a meter key or are typed in.</p>;
  }
  return (
    <fieldset className="stack">
      <legend>Read the building meter from FusionSolar</legend>
      <div className="inline-form">
        <Field label="Meter device ID" hint="Empty: not from FusionSolar">
          {id => <input id={id} value={v.fusionMeterId} onChange={set('fusionMeterId')} inputMode="numeric" pattern="[0-9]{0,20}" />}
        </Field>
        <button type="button" className="btn" disabled={busy} onClick={() => run(() => api('/fusionsolar/meters')).then(r => r && setMeters(r))}>Find meters</button>
      </div>
      {meters && (meters.length ? (
        <ul className="stack">
          {meters.map(m => (
            <li key={m.devId}>
              <button type="button" className="btn btn-small" onClick={() => setF({ ...v, fusionMeterId: m.devId, fusionDevTypeId: String(m.devTypeId) })}>Use</button>{' '}
              {m.stationName} · {m.devName} <span className="quiet mono">{m.devId} (type {m.devTypeId})</span>
            </li>
          ))}
        </ul>
      ) : <p className="quiet">The account sees no grid meter or power sensor.</p>)}
      <div className="row-3">
        <Field label="Device type">{id => <select id={id} value={v.fusionDevTypeId} onChange={set('fusionDevTypeId')}><option value="17">Grid meter (type 17)</option><option value="47">Power sensor (type 47)</option></select>}</Field>
        <Field label="Unit of the meter's power reading" hint="Huawei says kW; many meters send W">{id => <select id={id} value={v.fusionUnit} onChange={set('fusionUnit')}><option value="W">W</option><option value="kW">kW</option></select>}</Field>
        <Field label="Positive means">{id => <select id={id} value={String(v.fusionExportPositive)} onChange={set('fusionExportPositive')}><option value="true">Export to grid (Huawei)</option><option value="false">Import from grid</option></select>}</Field>
      </div>
      <p className="hint">Check once against the meter: while the house draws from the grid, "grid import" above must be positive.</p>
    </fieldset>
  );
}

// Site load management: keeps the home under its site limit using the chargers' live power and a
// late building meter reading (typed in here until a meter feeds it)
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
    const r = await run(() => api(`/homes/${home.id}/load`, { method: 'POST', body }), body.enabled ? 'Site limit is on' : 'Site limit settings saved');
    if (r) { setF(null); load.setData(r); }
  }

  async function sendReading(e) {
    e.preventDefault();
    const body = { kw: Number(reading.kw), minutesAgo: Number(reading.minutesAgo) };
    const r = await run(() => api(`/homes/${home.id}/load/reading`, { method: 'POST', body }), `Meter reading ${reading.kw} kW added`);
    if (r) { setReading({ ...reading, kw: '' }); load.setData(r); }
  }

  return (
    <section className="stack-lg">
      <div className={`solar-now${config.enabled ? ' limit-on' : ''}`}>
        <p className="solar-label">{config.enabled ? `Site limit ${fmtKw(config.siteLimitKw)} kW · ${MODE[status.mode] || status.mode}` : 'Site limit is off'}</p>
        {config.enabled && status.lastRun && (
          <>
            <p>
              <span className="readout-value solar-value">{fmtKw(status.spareKw)}<span className="readout-unit">kW</span></span>
              <span className="quiet"> for the cars now (charging {fmtKw(status.carsKw)} kW), checked {fmtAgo(status.lastRun)}</span>
            </p>
            <dl className="facts">
              <div><dt>Building load</dt><dd>{status.buildingKw == null ? '-' : `${fmtKw(status.buildingKw)} kW`}{status.reading && <span className="quiet"> (meter {fmtKw(status.reading.kw)} kW, {fmtAgo(status.reading.at)})</span>}</dd></div>
              <div><dt>Safety cushion</dt><dd>{status.cushionKw == null ? '-' : `${fmtKw(status.cushionKw)} kW`}</dd></div>
              <div><dt>Safe floor per charger</dt><dd>{fmtKw(status.floorKw)} kW</dd></div>
              {config.fusionMeterId && (
                <div><dt>FusionSolar meter</dt><dd>{!status.fusion ? 'no reading yet'
                  : status.fusion.error ? <span className="form-error">{status.fusion.error}</span>
                    : <>meter reads {status.fusion.raw} {config.fusionUnit}, so grid import is {fmtKw(status.fusion.kw)} kW <span className="quiet">({fmtAgo(status.fusion.at)})</span></>}</dd></div>
              )}
            </dl>
            {status.chargers?.length > 0 && (
              <ul className="stack">
                {status.chargers.map(c => (
                  <li key={c.id}>
                    {c.name}{c.name !== c.id && <span className="quiet"> ({c.id})</span>}: limit {fmtKw(c.limitKw)} kW
                    <span className="quiet">{c.paused ? ' · paused, not enough spare power' : c.charging ? ` · drawing ${fmtKw(c.nowKw)} kW` : ' · no car charging'}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {admin && config.enabled && (
        <form className="inline-form" onSubmit={sendReading}>
          <Field label="Building meter now (kW)" hint="The whole site's total, chargers included">
            {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={reading.kw} onChange={e => setReading({ ...reading, kw: e.target.value })} required />}
          </Field>
          <Field label="Taken (minutes ago)" hint="Meters often report about 5 minutes late">
            {id => <input id={id} type="number" min="0" max="60" step="1" value={reading.minutesAgo} onChange={e => setReading({ ...reading, minutesAgo: e.target.value })} required />}
          </Field>
          <button className="btn" disabled={busy}>Add reading</button>
        </form>
      )}

      {admin && <MeterKeys home={home} />}

      {admin ? (
        <form className="stack" onSubmit={save}>
          <label className="check">
            <input type="checkbox" checked={v.enabled} onChange={set('enabled')} />
            <span>Keep this site under its limit<span className="hint"> The chargers with a car share what the building leaves, minus a safety cushion. They obey the lower of this and any solar or session limit.</span></span>
          </label>
          <div className="row-2">
            <Field label="Site limit (kW)" hint="Most the whole site may draw, e.g. the main supply">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.siteLimitKw} onChange={set('siteLimitKw')} required />}
            </Field>
            <Field label="Safe fallback (kW, all chargers)" hint="Used with no recent meter reading, and left on the chargers if the server stops">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.fallbackKw} onChange={set('fallbackKw')} required />}
            </Field>
          </div>
          <div className="row-2">
            <Field label="Smallest cushion (kW)" hint="Grows on its own to the biggest 5-minute jump of the building load">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.minCushionKw} onChange={set('minCushionKw')} required />}
            </Field>
            <Field label="Reading too old after (minutes)">
              {id => <input id={id} type="number" min="5" max="60" step="1" value={v.staleAfterMin} onChange={set('staleAfterMin')} required />}
            </Field>
          </div>
          <FusionMeter v={v} setF={setF} fusionSolar={load.data.fusionSolar} />
          <div className="actions-left"><button className="btn btn-primary" disabled={busy}>Save site limit</button></div>
        </form>
      ) : (
        <p className="quiet">Site limit {config.siteLimitKw} kW · fallback {config.fallbackKw} kW · cushion at least {config.minCushionKw} kW</p>
      )}
    </section>
  );
}
