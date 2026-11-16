import { useEffect, useState } from 'react';
import { api, getSession, signIn, signOut, refreshUser } from './api';
import { LiveContext, useLiveSocket, useRoute } from './hooks';
import { Dialog, Field, Icon, LogoMark, ToastHost, Wordmark, useAction } from './ui';
import Fleet from './pages/Fleet';
import Home from './pages/Home';
import Charger from './pages/Charger';
import Users from './pages/Users';
import Setup from './pages/Setup';
import Activity from './pages/Activity';
import { can, isHomeowner, managesUsers } from './perm';
import Operations from './pages/Operations';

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
      <div className="signin-panel">
        <div className="signin-brand"><LogoMark size={36} /><Wordmark /></div>
        <form className="signin-card" onSubmit={submit} aria-labelledby="signin-title">
          <div className="stack-sm">
            <h1 id="signin-title" className="signin-title">Sign in to your account</h1>
            <p className="quiet">Charge point management for homes.</p>
          </div>
          <Field label="Username">
            {id => <input id={id} autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required autoFocus />}
          </Field>
          <Field label="Password">
            {id => <input id={id} type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required />}
          </Field>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn btn-primary btn-wide" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
          <p className="hint">No account? Ask your SolGrid administrator.</p>
        </form>
        <p className="signin-foot tiny">© {new Date().getFullYear()} SolGrid</p>
      </div>
    </main>
  );
}

// Any signed-in person, the admin included; other sign-ins end, this one stays
function ChangePassword({ open, onClose }) {
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [run, busy] = useAction();
  const mismatch = again && again !== password;

  async function submit(e) {
    e.preventDefault();
    if (mismatch) return;
    const r = await run(() => api('/me/password', { method: 'POST', body: { current, password } }), 'Password changed. Other sign-ins have ended.');
    if (r) { setCurrent(''); setPassword(''); setAgain(''); onClose(); }
  }

  return (
    <Dialog title="Change password" open={open} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label="Current password">
          {id => <input id={id} type="password" autoComplete="current-password" value={current} onChange={e => setCurrent(e.target.value)} required />}
        </Field>
        <Field label="New password" hint="At least 10 characters">
          {id => <input id={id} type="password" autoComplete="new-password" minLength={10} value={password} onChange={e => setPassword(e.target.value)} required />}
        </Field>
        <Field label="New password again">
          {id => <input id={id} type="password" autoComplete="new-password" value={again} onChange={e => setAgain(e.target.value)} required aria-invalid={mismatch || undefined} />}
        </Field>
        {mismatch && <p className="form-error" role="alert">The two new passwords are different.</p>}
        <div className="actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || mismatch}>{busy ? 'Saving…' : 'Change password'}</button>
        </div>
      </form>
    </Dialog>
  );
}

const LIVE_LABEL = { connected: 'Live', connecting: 'Connecting', reconnecting: 'Reconnecting' };

function Shell({ session, onSignOut, liveState, children }) {
  const { parts } = useRoute();
  const user = session.user;
  const staff = !isHomeowner(user);
  const [changing, setChanging] = useState(false);
  const links = [
    ...(can(user, 'operations.view') ? [
      { href: '#/', label: 'Overview', icon: 'fleet', on: !parts[0] },
      { href: '#/chargers', label: 'Chargers', icon: 'setup', on: parts[0] === 'chargers' },
      { href: '#/alerts', label: 'Alerts', icon: 'activity', on: parts[0] === 'alerts' },
      { href: '#/homes', label: 'Homes', icon: 'fleet', on: parts[0] === 'homes' },
    ] : [{ href: '#/', label: staff ? 'Fleet' : 'My home', icon: 'fleet', on: !parts[0] || parts[0] === 'homes' || parts[0] === 'chargers' }]),
    ...(managesUsers(user) ? [{ href: '#/users', label: 'Users', icon: 'users', on: parts[0] === 'users' }] : []),
    ...(can(user, 'audit.view') ? [{ href: '#/activity', label: 'Activity', icon: 'activity', on: parts[0] === 'activity' }] : []),
    ...(can(user, 'setup.manage') ? [{ href: '#/setup', label: 'Setup', icon: 'setup', on: parts[0] === 'setup' }] : []),
  ];
  const live = liveState === 'connected' ? 'ok' : 'warn';
  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#/"><LogoMark /><Wordmark /></a>
        <nav className="side-nav" aria-label="Main">
          {links.map(l => (
            <a key={l.href} href={l.href} className={`side-link${l.on ? ' side-on' : ''}`} aria-current={l.on ? 'page' : undefined}>
              <Icon name={l.icon} />{l.label}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <span className={`live live-${live}`} role="status"><span className="live-dot" aria-hidden="true" />{LIVE_LABEL[liveState] || liveState}</span>
          <div className="who">
            <span className="avatar" aria-hidden="true">{user.username.slice(0, 1).toUpperCase()}</span>
            <span className="who-name">{user.username}<span className="who-role">{user.roleLabel || user.role}</span></span>
          </div>
          {!user.apiKey && <button className="btn btn-small side-signout" onClick={() => setChanging(true)}>Change password</button>}
          <button className="btn btn-small side-signout" onClick={onSignOut}>Sign out</button>
        </div>
      </aside>
      <ChangePassword open={changing} onClose={() => setChanging(false)} />
      <main className="page">{children}</main>
    </div>
  );
}

function Router({ user }) {
  const { parts } = useRoute();
  const [section, id, tab] = parts;
  return <div key={`${section || 'fleet'}/${id || ''}`} className="view-in"><Page section={section} id={id} tab={tab} user={user} /></div>;
}

function Page({ section, id, tab, user }) {
  if (section === 'homes' && id) return <Home id={Number(id)} tab={tab || 'chargers'} user={user} />;
  if (section === 'chargers' && id) return <Charger id={decodeURIComponent(id)} user={user} />;
  if (section === 'users' && managesUsers(user)) return <Users user={user} />;
  if (section === 'setup' && can(user, 'setup.manage')) return <Setup user={user} />;
  if (section === 'activity' && can(user, 'audit.view')) return <Activity />;
  if (can(user, 'operations.view') && !section) return <Operations user={user} />;
  if (can(user, 'operations.view') && section === 'chargers') return <Operations user={user} view="chargers" />;
  if (can(user, 'operations.view') && section === 'alerts') return <Operations user={user} view="alerts" />;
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

  // Pick up role or permission changes made since this tab signed in
  useEffect(() => {
    if (session) refreshUser().then(s => s && setSession(s)).catch(() => {});
  }, [session?.token]); // eslint-disable-line react-hooks/exhaustive-deps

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
