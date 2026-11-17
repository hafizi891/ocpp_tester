import { useState } from 'react';
import { api } from '../api';
import { useResource } from '../hooks';
import { ErrorBox, Field, Loading, useAction } from '../ui';

export default function Setup({ user }) {
  const setup = useResource(() => api('/setup'), []);
  const [testTo, setTestTo] = useState(null);
  const [run, busy] = useAction();

  if (setup.error && !setup.data) return <ErrorBox error={setup.error} retry={setup.reload} />;
  if (!setup.data) return <Loading what="setup" />;
  const s = setup.data;

  return (
    <div className="stack-lg">
      <h1>Setup</h1>

      <section className="panel" aria-labelledby="h-server">
        <h2 id="h-server" className="section-title">Server</h2>
        <dl className="facts-grid">
          <div><dt>Dashboard and apps</dt><dd className="mono">{s.publicUrl}</dd></div>
          <div><dt>OCPP server URL (chargers)</dt><dd className="mono">{s.ocppUrl}</dd></div>
        </dl>
        <p className="hint">In each charger's OCPP settings: this server URL, the charger's ID as username, and its password from the charger's page (Security Profile 2).</p>
      </section>

      <section className="panel" aria-labelledby="h-testing">
        <h2 id="h-testing" className="section-title">Testing tools</h2>
        <label className="check">
          <input type="checkbox" checked={s.meterTestTools} disabled={busy}
            onChange={e => { const on = e.target.checked; run(() => api('/setup', { method: 'PATCH', body: { meterTestTools: on } }), on ? 'Meter testing tools shown' : 'Meter testing tools hidden').then(r => r && setup.setData(d => ({ ...d, ...r }))); }} />
          <span>Show meter keys and typed-in meter readings on the Site limit tab</span>
        </label>
        <p className="hint">For commissioning and tests. Meter keys already made keep working while this is off.</p>
      </section>

      <section className="panel" aria-labelledby="h-email">
        <h2 id="h-email" className="section-title">Email</h2>
        {s.mail?.configured ? (
          <>
            <p>Account emails go out through <span className="mono">{s.mail.host}:{s.mail.port}</span> from <span className="mono">{s.mail.from || '(no sender address set)'}</span>.</p>
            <form className="inline-form" onSubmit={e => { e.preventDefault(); const to = (testTo ?? user?.email ?? '').trim(); run(() => api('/setup/test-email', { method: 'POST', body: { to } }), r => `Test email sent to ${r.to}`); }}>
              <Field label="Send a test email to" hint="Checks the settings before account emails rely on them">
                {id => <input id={id} type="email" required value={testTo ?? user?.email ?? ''} onChange={e => setTestTo(e.target.value)} />}
              </Field>
              <button className="btn" disabled={busy}>Send test</button>
            </form>
          </>
        ) : (
          <p className="quiet">Not set up, so new accounts and password resets are not emailed: passwords are shown on screen instead. IT adds the mail server to the server settings.</p>
        )}
      </section>
    </div>
  );
}
