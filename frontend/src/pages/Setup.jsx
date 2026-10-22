import { useState } from 'react';
import { api } from '../api';
import { useResource } from '../hooks';
import { Confirm, ErrorBox, Field, Loading, useAction, useToast } from '../ui';

export default function Setup({ user }) {
  const setup = useResource(() => api('/setup'), []);
  const [testTo, setTestTo] = useState(null);
  const [hours, setHours] = useState(null);
  const [rotating, setRotating] = useState(false);
  const [run, busy] = useAction();
  const toast = useToast();

  if (setup.error && !setup.data) return <ErrorBox error={setup.error} retry={setup.reload} />;
  if (!setup.data) return <Loading what="setup" />;
  const s = setup.data;
  const copyEnv = () => navigator.clipboard?.writeText(s.backendEnv).then(() => toast('backend.env copied'), () => toast('Copy failed: select the text instead', 'error'));

  return (
    <div className="stack-lg">
      <h1>Setup</h1>
      <dl className="facts">
        <div><dt>Server address</dt><dd className="mono">{s.publicUrl}</dd></div>
        <div><dt>Chargers connect to</dt><dd className="mono">{s.ocppUrl}/&lt;charge point ID&gt;</dd></div>
        <div><dt>Remote link to Pis</dt><dd>{s.mqtt.state === 'off' ? 'Not set up (MQTT_URL)' : `${s.mqtt.url} (${s.mqtt.state})`}</dd></div>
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

      <form className="inline-form" onSubmit={e => { e.preventDefault(); run(() => api('/setup', { method: 'PATCH', body: { passHours: Number(hours) } }), 'Saved').then(r => r && setup.reload()); }}>
        <Field label="App passes last (hours)" hint="How long a phone can open Pis over Bluetooth without signing in again">
          {id => <input id={id} type="number" min="1" max="720" value={hours ?? s.passHours} onChange={e => setHours(e.target.value)} />}
        </Field>
        <button className="btn" disabled={busy}>Save</button>
      </form>

      <section className="stack" aria-labelledby="h-env">
        <div className="section-head">
          <h2 id="h-env" className="section-title">backend.env for the golden image</h2>
          <div className="actions-left">
            <button className="btn" onClick={copyEnv}>Copy</button>
            <button className="btn btn-ghost" onClick={() => setRotating(true)}>New registration token</button>
          </div>
        </div>
        <p className="hint">Copy next to ble_wifi/install.sh before making the golden image. It holds the registration token: treat it as a secret.</p>
        <pre className="log-payload">{s.backendEnv}</pre>
      </section>

      {s.terminal?.publicKey && (
        <section className="stack" aria-labelledby="h-terminal">
          <div className="section-head">
            <h2 id="h-terminal" className="section-title">Web terminal key</h2>
            <div className="actions-left">
              <button className="btn" onClick={() => navigator.clipboard?.writeText(s.terminal.publicKey).then(() => toast('Key copied'), () => toast('Copy failed: select the text instead', 'error'))}>Copy</button>
            </div>
          </div>
          <p className="hint">
            The Terminal button on the Pis page signs in to each Pi over the VPN as <span className="mono">{s.terminal.user}</span> (PI_SSH_USER) with this key.
            Add it to <span className="mono">~{s.terminal.user}/.ssh/authorized_keys</span> in the golden image. It is a public key, safe to copy.
          </p>
          <pre className="log-payload">{s.terminal.publicKey}</pre>
        </section>
      )}

      <Confirm open={rotating} title="Make a new registration token?" confirmLabel="Make new token" busy={busy}
        onClose={() => setRotating(false)}
        onConfirm={async () => { const r = await run(() => api('/setup/rotate-register-token', { method: 'POST' }), 'New token made'); setRotating(false); if (r) setup.reload(); }}>
        <p>Pis already registered keep working. SD cards made from the old golden image can no longer register: rebuild the image with the new backend.env.</p>
      </Confirm>
    </div>
  );
}
