import { useState } from 'react';
import { api } from '../../api';
import { useResource } from '../../hooks';
import { Confirm, ErrorBox, useAction, useToast } from '../../ui';
import { can } from '../../perm';

// The code homeowners type in the EV Charging app to make their own account for this home.
// Technicians read it out at installation; staff can replace it or turn sign-up off.
export default function JoinCode({ home, user }) {
  const code = useResource(() => api(`/homes/${home.id}/join-code`), [home.id]);
  const [asking, setAsking] = useState(null);   // 'new' | 'off'
  const [run, busy] = useAction();
  const toast = useToast();
  const manage = can(user, 'homes.manage');

  // Loading: nothing yet (it is a small band); a failure says so instead of the band silently missing
  if (code.error && !code.data) return <ErrorBox error={code.error} retry={code.reload} />;
  if (!code.data) return null;
  const value = code.data.joinCode;
  const change = async off => {
    const r = await run(() => api(`/homes/${home.id}/join-code`, { method: 'POST', body: off ? { off: true } : {} }),
      off ? 'Sign-up turned off' : 'New join code made');
    setAsking(null);
    if (r) code.reload();
  };
  const copy = () => navigator.clipboard?.writeText(value).then(() => toast('Join code copied'), () => toast('Copy failed: select the text instead', 'error'));

  // One line under the home's name, not a band above every tab: it matters at installation, not daily
  return (
    <div className="join-line">
      {value ? (
        <>
          <span className="quiet">Homeowner sign-up code (EV Charging app)</span>
          <code className="join-code-value" aria-label="Join code">{value}</code>
          <button className="btn btn-small" onClick={copy}>Copy</button>
          {manage && <button className="btn btn-small btn-ghost" onClick={() => setAsking('new')}>New code</button>}
          {manage && <button className="btn btn-small btn-ghost" onClick={() => setAsking('off')}>Turn off</button>}
        </>
      ) : (
        <>
          <span className="quiet">Homeowner sign-up is off: staff add homeowners on the Users page.</span>
          {manage && <button className="btn btn-small" disabled={busy} onClick={() => change(false)}>Turn on</button>}
        </>
      )}

      <Confirm open={asking === 'new'} title="Make a new join code?" confirmLabel="Make new code" busy={busy}
        onClose={() => setAsking(null)} onConfirm={() => change(false)}>
        <p>The current code {value} stops working. Accounts already made with it keep working.</p>
      </Confirm>
      <Confirm open={asking === 'off'} title="Turn off homeowner sign-up?" confirmLabel="Turn off" busy={busy}
        onClose={() => setAsking(null)} onConfirm={() => change(true)}>
        <p>Nobody can make a new account for {home.name} in the app until you turn it on again, which makes a new code. Existing accounts keep working.</p>
      </Confirm>
    </div>
  );
}
