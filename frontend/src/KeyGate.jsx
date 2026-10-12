import React, { useState } from 'react';
import { checkApiKey, getApiKey, setApiKey } from './api';

// Asks once per device for the CPMS API key (backend/data/api-key on the Pi),
// then renders the dashboard. A key the backend later rejects brings this back.
export default function KeyGate({ children }) {
  const [ready, setReady] = useState(() => Boolean(getApiKey()));
  const [key, setKey]     = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy]   = useState(false);

  if (ready) return children;

  document.getElementById('splash')?.remove();

  async function submit(e) {
    e.preventDefault();
    const value = key.trim();
    if (!value) return setError('Enter the API key');
    setBusy(true);
    setError('');
    try {
      if (await checkApiKey(value)) {
        setApiKey(value);
        setReady(true);
      } else {
        setError('That key was not accepted');
      }
    } catch (err) {
      setError(`Cannot reach the CPMS backend (${err.message})`);
    }
    setBusy(false);
  }

  return (
    <main className="keygate">
      <form className="keygate-card" onSubmit={submit} noValidate>
        <h1>CPMS</h1>
        <p className="keygate-help">
          Enter the API key for this charger site. On the Pi it is in <code>backend/data/api-key</code>.
        </p>
        <label htmlFor="keygate-key">API key</label>
        <input id="keygate-key" type="password" autoComplete="current-password" value={key}
               onChange={e => setKey(e.target.value)} autoFocus />
        {error && <p className="keygate-error" role="alert">{error}</p>}
        <button type="submit" disabled={busy}>{busy ? 'Checking…' : 'Open dashboard'}</button>
      </form>
    </main>
  );
}
