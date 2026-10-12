import { useEffect, useState } from 'react';
import { getSession, signIn, signOut } from './api';
import { LiveContext, useLiveSocket, useRoute } from './hooks';
import { Field, ToastHost } from './ui';
import Fleet from './pages/Fleet';
import Home from './pages/Home';
import Charger from './pages/Charger';
import Pis from './pages/Pis';
import Users from './pages/Users';
import Setup from './pages/Setup';
import Activity from './pages/Activity';

function SignIn({ onSignedIn }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSignedIn(await signIn(username.trim(), password));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <h1 className="signin-brand">Charger CPMS</h1>
        <p className="quiet">Sign in with the account the operator gave you.</p>
        <Field label="Username">
          {id => <input id={id} autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required autoFocus />}
        </Field>
        <Field label="Password">
          {id => <input id={id} type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required />}
        </Field>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn btn-primary btn-wide" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </main>
  );
}

function Shell({ session, onSignOut, liveState, children }) {
  const { parts } = useRoute();
  const user = session.user;
  const staff = user.role !== 'driver';
  const links = [
    { href: '#/', label: staff ? 'Fleet' : 'My home', on: !parts[0] || parts[0] === 'homes' || parts[0] === 'chargers' },
    ...(staff ? [{ href: '#/pis', label: 'Pis', on: parts[0] === 'pis' }] : []),
    ...(user.role === 'admin' ? [{ href: '#/users', label: 'Users', on: parts[0] === 'users' }] : []),
    ...(staff ? [{ href: '#/activity', label: 'Activity', on: parts[0] === 'activity' }] : []),
    ...(user.role === 'admin' ? [{ href: '#/setup', label: 'Setup', on: parts[0] === 'setup' }] : []),
  ];
  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/">Charger CPMS</a>
        <nav className="nav" aria-label="Main">
          {links.map(l => <a key={l.href} href={l.href} className={`nav-link${l.on ? ' nav-on' : ''}`} aria-current={l.on ? 'page' : undefined}>{l.label}</a>)}
        </nav>
        <div className="who">
          {liveState !== 'connected' && <span className="live-warn" role="status">Live updates {liveState}</span>}
          <span className="who-name">{user.username}<span className="who-role">{user.role === 'read' ? 'support' : user.role}</span></span>
          <button className="btn btn-ghost btn-small" onClick={onSignOut}>Sign out</button>
        </div>
      </header>
      <main className="page">{children}</main>
    </div>
  );
}

function Router({ user }) {
  const { parts } = useRoute();
  const [section, id, tab] = parts;
  if (section === 'homes' && id) return <Home id={Number(id)} tab={tab || 'chargers'} user={user} />;
  if (section === 'chargers' && id) return <Charger id={decodeURIComponent(id)} user={user} />;
  if (section === 'pis' && user.role !== 'driver') return <Pis user={user} />;
  if (section === 'users' && user.role === 'admin') return <Users user={user} />;
  if (section === 'setup' && user.role === 'admin') return <Setup />;
  if (section === 'activity' && user.role !== 'driver') return <Activity />;
  return <Fleet user={user} />;
}

export default function App() {
  const [session, setSession] = useState(getSession);
  const live = useLiveSocket(session);

  useEffect(() => {
    const out = () => setSession(null);
    window.addEventListener('cpms:signed-out', out);
    return () => window.removeEventListener('cpms:signed-out', out);
  }, []);

  if (!session) return <ToastHost><SignIn onSignedIn={setSession} /></ToastHost>;
  return (
    <ToastHost>
      <LiveContext.Provider value={live}>
        <Shell session={session} liveState={live.state} onSignOut={() => signOut().then(() => setSession(null))}>
          <Router user={session.user} />
        </Shell>
      </LiveContext.Provider>
    </ToastHost>
  );
}
