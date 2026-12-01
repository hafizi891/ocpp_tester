// REST client and the signed-in session. The token lives in localStorage until it expires
// (the server ends it after SESSION_HOURS); a 401 from any call signs the user out.

const KEY = 'cpms-session';

export function getSession() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && new Date(s.expiresAt) > new Date()) return s;
  } catch { /* storage blocked or corrupt */ }
  return null;
}

function setSession(s) {
  try { s ? localStorage.setItem(KEY, JSON.stringify(s)) : localStorage.removeItem(KEY); } catch { /* private mode */ }
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  const session = getSession();
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && path !== '/login') {
    setSession(null);
    window.dispatchEvent(new Event('cpms:signed-out'));
    throw new ApiError(401, 'Your session ended. Sign in again.');
  }
  if (!res.ok) throw new ApiError(res.status, data?.error || `Server error ${res.status}`);
  return data;
}

export async function signIn(username, password) {
  const r = await api('/login', { method: 'POST', body: { username, password } });
  const s = { token: r.token, expiresAt: r.expires_at, user: r.user };
  setSession(s);
  return s;
}

// The account as the server sees it now (role and permissions can change while signed in)
export async function refreshUser() {
  const s = getSession();
  if (!s) return null;
  const { user } = await api('/me');
  const next = { ...s, user };
  setSession(next);
  return next;
}

export async function signOut() {
  try { await api('/logout', { method: 'POST' }); } catch { /* already gone */ }
  setSession(null);
}

// App command on a home (the same commands the phone apps use)
export async function siteCommand(home, body) {
  const r = await api(`/sites/${encodeURIComponent(home.code)}/commands`, { method: 'POST', body });
  if (r && r.ok === false) throw new ApiError(400, r.msg || 'The command failed');
  return r;
}
