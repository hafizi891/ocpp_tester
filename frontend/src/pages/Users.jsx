import { useState } from 'react';
import { api } from '../api';
import { useResource } from '../hooks';
import { Confirm, Dialog, Empty, ErrorBox, Field, Loading, OneTimeSecret, useAction } from '../ui';

const ROLES = { admin: 'Admin: everything', read: 'Support: sees every home, changes nothing', driver: 'Driver: their home, their own card' };

function UserForm({ user, homes, onClose, onSaved }) {
  const [f, setF] = useState({ username: user?.username || '', role: user?.role || 'driver', idTag: user?.idTag || '', homes: user?.homes || [] });
  const [run, busy] = useAction();
  const set = k => e => setF({ ...f, [k]: e.target.value });
  const toggleHome = id => setF({ ...f, homes: f.homes.includes(id) ? f.homes.filter(x => x !== id) : [...f.homes, id] });

  async function submit(e) {
    e.preventDefault();
    const body = { role: f.role, idTag: f.idTag.trim(), homes: f.homes };
    const r = await run(() => (user
      ? api(`/users/${encodeURIComponent(user.username)}`, { method: 'PATCH', body })
      : api('/users', { method: 'POST', body: { ...body, username: f.username.trim() } })), user ? 'User saved' : null);
    if (r) onSaved(r);
  }

  return (
    <Dialog title={user ? `Edit ${user.username}` : 'Add a user'} open onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        {!user && <Field label="Username" hint="2-32 letters, digits, dot, dash or underscore">{id => <input id={id} value={f.username} onChange={set('username')} required pattern="[A-Za-z0-9._\-]{2,32}" />}</Field>}
        <Field label="Role">{id => <select id={id} value={f.role} onChange={set('role')}>{Object.entries(ROLES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>}</Field>
        <Field label="Charging card ID" hint={f.role === 'driver' ? 'Required: the card the driver charges with' : 'Optional'}>
          {id => <input id={id} value={f.idTag} onChange={set('idTag')} maxLength={20} required={f.role === 'driver'} />}
        </Field>
        {f.role === 'driver' && (
          <fieldset className="field">
            <legend>Homes</legend>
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
  const [editing, setEditing] = useState(null);   // user, or {} for new
  const [password, setPassword] = useState(null); // { username, password }
  const [resetting, setResetting] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [run, busy] = useAction();

  if (users.error && !users.data) return <ErrorBox error={users.error} retry={users.reload} />;
  if (!users.data || !homes.data) return <Loading what="users" />;
  const homeNames = ids => ids.map(id => homes.data.find(h => h.id === id)?.name).filter(Boolean).join(', ');

  return (
    <div className="stack-lg">
      <div className="page-head">
        <h1>Users</h1>
        <button className="btn btn-primary" onClick={() => setEditing({})}>Add user</button>
      </div>
      {users.data.length === 0 ? <Empty title="No users" /> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">User</th><th scope="col">Role</th><th scope="col">Card</th><th scope="col">Homes</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {users.data.map(u => (
                <tr key={u.username}>
                  <td><strong>{u.username}</strong>{u.username === me.username && <span className="quiet"> (you)</span>}</td>
                  <td>{u.role === 'read' ? 'Support' : u.role === 'admin' ? 'Admin' : 'Driver'}</td>
                  <td className="mono">{u.idTag || '-'}</td>
                  <td>{u.role === 'driver' ? homeNames(u.homes) || 'none' : 'All homes'}</td>
                  <td className="row-actions">
                    <button className="btn btn-small btn-ghost" onClick={() => setEditing(u)}>Edit</button>
                    <button className="btn btn-small btn-ghost" onClick={() => setResetting(u)}>New password</button>
                    {u.username !== me.username && <button className="btn btn-small btn-ghost" onClick={() => setRemoving(u)}>Remove</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <UserForm user={editing.username ? editing : null} homes={homes.data} onClose={() => setEditing(null)}
          onSaved={r => { setEditing(null); users.reload(); if (r.password) setPassword({ username: r.user.username, password: r.password }); }} />
      )}
      <Dialog title={`Password for ${password?.username}`} open={Boolean(password)} onClose={() => setPassword(null)}>
        {password && (
          <div className="stack">
            <p>Give this to {password.username}. It is shown only once.</p>
            <OneTimeSecret label="Password" value={password.password} />
            <div className="actions"><button className="btn btn-primary" onClick={() => setPassword(null)}>Done</button></div>
          </div>
        )}
      </Dialog>
      <Confirm open={Boolean(resetting)} title={`New password for ${resetting?.username}?`} confirmLabel="Make new password" busy={busy}
        onClose={() => setResetting(null)}
        onConfirm={async () => {
          const r = await run(() => api(`/users/${encodeURIComponent(resetting.username)}/password`, { method: 'POST' }));
          if (r) setPassword({ username: resetting.username, password: r.password });
          setResetting(null);
        }}>
        <p>The old password stops working and {resetting?.username} is signed out everywhere.</p>
      </Confirm>
      <Confirm open={Boolean(removing)} title={`Remove ${removing?.username}?`} confirmLabel="Remove user" danger busy={busy}
        onClose={() => setRemoving(null)}
        onConfirm={async () => { await run(() => api(`/users/${encodeURIComponent(removing.username)}`, { method: 'DELETE' }), 'User removed'); setRemoving(null); users.reload(); }}>
        <p>Their sessions end now. Passes already on their phone keep working on the Pis until they expire.</p>
      </Confirm>
    </div>
  );
}
