import { useState } from 'react';
import { api } from '../api';
import { useResource } from '../hooks';
import { Confirm, Dialog, Empty, ErrorBox, Field, Loading, OneTimeSecret, useAction } from '../ui';

// What each role is for, shown next to the role picker (the server decides who may give which role)
const ROLE_HINTS = {
  superadmin: 'everything, including users and server setup',
  staff: 'runs homes day to day, manages homeowners and technicians',
  technician: 'hands-on charger work, only on assigned homes',
  viewer: 'sees every home, changes nothing',
  driver: 'their own home and charging card',
};

// Roles limited to some homes need homes picked
const needsHomes = (roles, role) => !roles.find(r => r.role === role)?.allHomes;

function UserForm({ user, homes, roles, onClose, onSaved }) {
  const choices = roles.filter(r => r.canManage || r.role === user?.role);
  const firstRole = choices.find(r => r.role === 'driver')?.role || choices[0]?.role || 'driver';
  const [f, setF] = useState({ username: user?.username || '', email: user?.email || '', role: user?.role || firstRole, homes: user?.homes || [] });
  const [run, busy] = useAction();
  const set = k => e => setF({ ...f, [k]: e.target.value });
  const toggleHome = id => setF({ ...f, homes: f.homes.includes(id) ? f.homes.filter(x => x !== id) : [...f.homes, id] });

  async function submit(e) {
    e.preventDefault();
    // No card here: each person adds their own charging card in the EV Charging app
    const body = { role: f.role, homes: f.homes, email: f.email.trim() };
    const r = await run(() => (user
      ? api(`/users/${encodeURIComponent(user.username)}`, { method: 'PATCH', body })
      : api('/users', { method: 'POST', body: { ...body, username: f.username.trim() } })), user ? 'User saved' : null);
    if (r) onSaved(r);
  }

  return (
    <Dialog title={user ? `Edit ${user.username}` : 'Add a user'} open onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        {!user && <Field label="Username" hint="2-32 letters, digits, dot, dash or underscore">{id => <input id={id} value={f.username} onChange={set('username')} required pattern="[A-Za-z0-9._\-]{2,32}" />}</Field>}
        <Field label="Email (optional)" hint={user ? 'New passwords are emailed here' : 'The username and password are emailed here when the server has email set up'}>
          {id => <input id={id} type="email" value={f.email} onChange={set('email')} autoComplete="off" maxLength={254} />}
        </Field>
        <Field label="Role" hint={ROLE_HINTS[f.role]}>
          {id => (
            <select id={id} value={f.role} onChange={set('role')}>
              {choices.map(r => <option key={r.role} value={r.role} disabled={!r.canManage}>{r.label}</option>)}
            </select>
          )}
        </Field>
        {needsHomes(roles, f.role) && (
          <fieldset className="field">
            <legend>{f.role === 'technician' ? 'Homes this technician works on' : 'Homes'}</legend>
            {homes.length === 0 && <p className="hint">Add a home first.</p>}
            <div className="check-list">
              {homes.map(h => (
                <label key={h.id} className="check"><input type="checkbox" checked={f.homes.includes(h.id)} onChange={() => toggleHome(h.id)} /><span>{h.name}</span></label>
              ))}
            </div>
          </fieldset>
        )}
        <div className="actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{user ? 'Save user' : 'Add user'}</button>
        </div>
      </form>
    </Dialog>
  );
}

export default function Users({ user: me }) {
  const users = useResource(() => api('/users'), []);
  const homes = useResource(() => api('/homes'), []);
  const roles = useResource(() => api('/roles'), []);
  const [editing, setEditing] = useState(null);   // user, or {} for new
  const [password, setPassword] = useState(null); // { username, password, email, emailed, emailError }
  const [resetting, setResetting] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [run, busy] = useAction();

  // Any of the three failing shows its error with a retry, never an endless "Loading"
  for (const r of [users, homes, roles]) if (r.error && !r.data) return <ErrorBox error={r.error} retry={r.reload} />;
  if (!users.data || !homes.data || !roles.data) return <Loading what="users" />;
  const homeNames = ids => ids.map(id => homes.data.find(h => h.id === id)?.name).filter(Boolean).join(', ');
  const manages = role => Boolean(roles.data.find(r => r.role === role)?.canManage);

  return (
    <div className="stack-lg">
      <div className="page-head">
        <h1>Users</h1>
        {roles.data.some(r => r.canManage) && <button className="btn btn-primary" onClick={() => setEditing({})}>Add user</button>}
      </div>
      {users.data.length === 0 ? <Empty title="No users" /> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">User</th><th scope="col">Role</th><th scope="col">Card</th><th scope="col">Homes</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {users.data.map(u => (
                <tr key={u.username}>
                  <td>
                    <strong>{u.username}</strong>{u.username === me.username && <span className="quiet"> (you)</span>}
                    {u.email && <div className="quiet">{u.email}</div>}
                  </td>
                  <td>{u.roleLabel || u.role}</td>
                  <td>{u.idTag ? <span className="mono">{u.idTag}</span> : <span className="quiet">not added yet</span>}</td>
                  <td>{needsHomes(roles.data, u.role) ? homeNames(u.homes) || 'none yet' : 'All homes'}</td>
                  <td className="row-actions">
                    {manages(u.role) && <button className="btn btn-small btn-ghost" onClick={() => setEditing(u)}>Edit</button>}
                    {manages(u.role) && <button className="btn btn-small btn-ghost" onClick={() => setResetting(u)}>New password</button>}
                    {manages(u.role) && u.username !== me.username && <button className="btn btn-small btn-ghost" onClick={() => setRemoving(u)}>Remove</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <UserForm user={editing.username ? editing : null} homes={homes.data} roles={roles.data} onClose={() => setEditing(null)}
          onSaved={r => { setEditing(null); users.reload(); if (r.password) setPassword({ username: r.user.username, password: r.password, email: r.user.email, emailed: r.emailed, emailError: r.emailError }); }} />
      )}
      <Dialog title={`Password for ${password?.username}`} open={Boolean(password)} onClose={() => setPassword(null)}>
        {password && (
          <div className="stack">
            {password.emailed
              ? <p className="notice">Sent to {password.email}. It is also shown here once, in case the email does not arrive.</p>
              : <p>Give this to {password.username}. It is shown only once.</p>}
            {password.emailError && <p className="notice notice-error">Not emailed: {password.emailError}</p>}
            <OneTimeSecret label="Password" value={password.password} />
            <div className="actions"><button className="btn btn-primary" onClick={() => setPassword(null)}>Done</button></div>
          </div>
        )}
      </Dialog>
      <Confirm open={Boolean(resetting)} title={`New password for ${resetting?.username}?`} confirmLabel="Make new password" busy={busy}
        onClose={() => setResetting(null)}
        onConfirm={async () => {
          const r = await run(() => api(`/users/${encodeURIComponent(resetting.username)}/password`, { method: 'POST' }));
          if (r) setPassword({ username: resetting.username, password: r.password, email: resetting.email, emailed: r.emailed, emailError: r.emailError });
          setResetting(null);
        }}>
        <p>The old password stops working and {resetting?.username} is signed out everywhere.{resetting?.email ? ` The new one is emailed to ${resetting.email}.` : ''}</p>
      </Confirm>
      <Confirm open={Boolean(removing)} title={`Remove ${removing?.username}?`} confirmLabel="Remove user" danger busy={busy}
        onClose={() => setRemoving(null)}
        onConfirm={async () => { await run(() => api(`/users/${encodeURIComponent(removing.username)}`, { method: 'DELETE' }), 'User removed'); setRemoving(null); users.reload(); }}>
        <p>Their sessions end now.</p>
      </Confirm>
    </div>
  );
}
