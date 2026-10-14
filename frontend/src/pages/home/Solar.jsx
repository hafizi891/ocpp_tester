import { useState } from 'react';
import { api } from '../../api';
import { useResource } from '../../hooks';
import { ErrorBox, Field, fmtAgo, fmtKw, Loading, useAction } from '../../ui';
import { can } from '../../perm';

export default function Solar({ home, user }) {
  const solar = useResource(() => api(`/homes/${home.id}/solar`), [home.id]);
  const [f, setF] = useState(null);
  const [manual, setManual] = useState('');
  const [run, busy] = useAction();
  const admin = can(user, 'solar.manage');

  if (solar.error && !solar.data) return <ErrorBox error={solar.error} retry={solar.reload} />;
  if (!solar.data) return <Loading what="solar settings" />;
  const { config, status } = solar.data;
  const v = f || { ...config, manualKw: String(config.manualKw), houseKw: String(config.houseKw), autoInterval: String(config.autoInterval) };
  const set = k => e => setF({ ...v, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  async function save(e) {
    e.preventDefault();
    const body = { ...v, manualKw: Number(v.manualKw), houseKw: Number(v.houseKw), autoInterval: Number(v.autoInterval) };
    const r = await run(() => api(`/homes/${home.id}/solar`, { method: 'POST', body }), body.enabled ? 'Solar charging is on' : 'Solar settings saved');
    if (r) { setF(null); solar.setData(r); }
  }

  return (
    <section className="stack-lg">
      <div className={`solar-now${config.enabled ? ' solar-on' : ''}`}>
        <p className="solar-label">{config.enabled ? 'Solar charging is on' : 'Solar charging is off'}</p>
        {config.enabled && (
          <p>
            <span className="readout-value solar-value">{fmtKw(status.availableKw)}<span className="readout-unit">kW</span></span>
            <span className="quiet"> left for the car from {fmtKw(status.solarKw)} kW solar, updated {fmtAgo(status.lastUpdate)}</span>
          </p>
        )}
        {status.error && <p className="form-error" role="alert">Last reading failed: {status.error}</p>}
      </div>

      {admin ? (
        <form className="stack" onSubmit={save}>
          <label className="check">
            <input type="checkbox" checked={v.enabled} onChange={set('enabled')} />
            <span>Limit charging to the solar surplus<span className="hint"> The home's connected chargers share what is left after the house load.</span></span>
          </label>
          <div className="row-2">
            <Field label="Solar reading">
              {id => <select id={id} value={v.mode} onChange={set('mode')}><option value="manual">Typed in here</option><option value="auto">Read from an inverter URL</option></select>}
            </Field>
            <Field label="House load to keep (kW)" hint="Subtracted from the solar output">
              {id => <input id={id} type="number" min="0" max="100" step="0.1" value={v.houseKw} onChange={set('houseKw')} />}
            </Field>
          </div>
          {v.mode === 'auto' && (
            <>
              <Field label="Inverter URL" hint="A public https address returning JSON. Addresses on the home network cannot be reached from the server; the Pi proxy will read those.">
                {id => <input id={id} type="url" value={v.autoUrl} onChange={set('autoUrl')} placeholder="https://example.com/api/solar" required />}
              </Field>
              <div className="row-3">
                <Field label="JSON field" hint="Dots for nesting, e.g. data.power">{id => <input id={id} value={v.autoField} onChange={set('autoField')} />}</Field>
                <Field label="Unit">{id => <select id={id} value={v.autoUnit} onChange={set('autoUnit')}><option value="W">W</option><option value="kW">kW</option></select>}</Field>
                <Field label="Read every (s)">{id => <input id={id} type="number" min="30" max="3600" value={v.autoInterval} onChange={set('autoInterval')} />}</Field>
              </div>
            </>
          )}
          <div className="actions-left"><button className="btn btn-primary" disabled={busy}>Save solar settings</button></div>
        </form>
      ) : (
        <p className="quiet">Mode: {config.mode === 'auto' ? `read from ${config.autoUrl || '(no URL)'}` : 'typed in'} · house load {config.houseKw} kW</p>
      )}

      {admin && config.enabled && config.mode === 'manual' && (
        <form className="inline-form" onSubmit={e => { e.preventDefault(); run(() => api(`/homes/${home.id}/solar/manual`, { method: 'POST', body: { kw: Number(manual) } }), `Solar output set to ${manual} kW`).then(r => r && solar.setData(r)); }}>
          <Field label="Solar output now (kW)">{id => <input id={id} type="number" min="0" max="1000" step="0.1" value={manual} onChange={e => setManual(e.target.value)} required />}</Field>
          <button className="btn" disabled={busy}>Send to chargers</button>
        </form>
      )}
      {admin && config.enabled && (
        <div><button className="btn btn-ghost" disabled={busy} onClick={() => run(() => api(`/homes/${home.id}/solar/clear`, { method: 'POST' }), 'Solar limit removed').then(r => r && solar.setData(r))}>Turn off and remove the solar limit</button></div>
      )}
    </section>
  );
}
