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
      <dl className="facts">
        <div><dt>Server address</dt><dd className="mono">{s.publicUrl}</dd></div>
        <div><dt>Chargers connect to</dt><dd className="mono">{s.ocppUrl}/&lt;charge point ID&gt;</dd></div>
        <div><dt>Email</dt><dd>{s.mail?.configured ? <><span className="mono">{s.mail.host}:{s.mail.port}</span> from <span className="mono">{s.mail.from || '(no SMTP_FROM)'}</span></> : 'Not set up (SMTP_HOST)'}</dd></div>
      </dl>

      {s.mail?.configured && (
        <form className="inline-form" onSubmit={e => { e.preventDefault(); const to = (testTo ?? user?.email ?? '').trim(); run(() => api('/setup/test-email', { method: 'POST', body: { to } }), r => `Test email sent to ${r.to}`); }}>
          <Field label="Send a test email to" hint="Checks the SMTP settings before account emails rely on them">
            {id => <input id={id} type="email" required value={testTo ?? user?.email ?? ''} onChange={e => setTestTo(e.target.value)} />}
          </Field>
          <button className="btn" disabled={busy}>Send test</button>
        </form>
      )}
    </div>
  );
}
