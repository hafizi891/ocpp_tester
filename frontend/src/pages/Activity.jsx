import { api } from '../api';
import { useResource } from '../hooks';
import { Empty, ErrorBox, fmtDateTime, Loading } from '../ui';

// Who did what: the server's audit log, for all homes or one
function detail(d) {
  return Object.entries(d || {}).filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');
}

export default function Activity({ homeId, embedded }) {
  const rows = useResource(() => api(`/audit?limit=200${homeId ? `&homeId=${homeId}` : ''}`), [homeId]);
  const body = (() => {
    if (rows.error && !rows.data) return <ErrorBox error={rows.error} retry={rows.reload} />;
    if (!rows.data) return <Loading what="activity" />;
    if (!rows.data.length) return <Empty title="Nothing recorded yet">Sign-ins, changes and commands appear here.</Empty>;
    return (
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Details</th></tr></thead>
          <tbody>
            {rows.data.map(r => (
              <tr key={r.id}>
                <td>{fmtDateTime(r.ts)}</td>
                <td>{r.actor || 'system'}</td>
                <td className="mono">{r.action}</td>
                <td className="wrap">{detail(r.detail)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  })();
  if (embedded) return <section>{body}</section>;
  return <div className="stack-lg"><h1>Activity</h1>{body}</div>;
}
