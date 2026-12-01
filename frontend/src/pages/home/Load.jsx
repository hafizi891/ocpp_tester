import { useEffect, useState } from 'react';
import { api } from '../../api';
import { usePlotWidth, useResource } from '../../hooks';
import { ErrorBox, Field, fmtAgo, fmtDateTime, fmtKw, Loading, useAction, useToast } from '../../ui';
import { can } from '../../perm';

// Site limit (dynamic load balancing): keeps the home under its supply limit using the chargers'
// live power and a late building meter reading. The page reads top to bottom as the job goes:
// what is happening now, the limits, then where the meter reading comes from.

const MODE = {
  active: 'Sharing the available power using the latest meter data',
  'no reading': 'No meter reading yet, so the chargers share the safe fallback',
  stale: 'The last meter reading is too old, so the chargers share the safe fallback',
  'missing history': 'Charger history does not cover the meter timestamp; using the fallback',
  'stale chargers': 'Charger power readings are missing or old; using the fallback',
};

// What the controller is doing now: the one number that matters (power left for the cars), then why
function Status({ config, status, admin }) {
  if (!config.enabled) {
    return (
      <section className="panel" aria-label="Site limit status">
        <p className="limit-label">Site limit is off</p>
        <p className="quiet">{status.cleanupPending?.length ? `Waiting to remove old limits from: ${status.cleanupPending.join(', ')}.` : 'Site sharing is off; other charger limits still apply.'} {admin ? 'Set the limits below and tick "Keep this home under its limit" to turn it on.' : 'Staff can turn it on.'}</p>
        <Alerts alerts={status.alerts} />
      </section>
    );
  }
  return (
    <section className="panel limit-on" aria-label="Site limit status">
      <div className="panel-head">
        <p className="limit-label">Site limit {fmtKw(config.siteLimitKw)} kW</p>
        {status.lastRun && <span className="tiny">checked {fmtAgo(status.lastRun)}</span>}
      </div>
      {!status.lastRun ? <p className="quiet">Starting: the first check runs within 30 seconds.</p> : (
        <>
          <p>
            <span className="readout-value limit-value">{fmtKw(status.spareKw)}<span className="readout-unit">kW</span></span>
            <span className="quiet"> {status.chargers?.length === 1 ? 'for the charger now' : 'for the cars now'}. {MODE[status.mode] || status.mode}.</span>
          </p>
          <dl className="facts-grid">
            <div><dt>Cars drawing now</dt><dd>{fmtKw(status.carsKw)} kW</dd></div>
            <div><dt>Building load</dt><dd>{status.buildingKw == null ? 'no reading' : `${fmtKw(status.buildingKw)} kW`}</dd></div>
            <div><dt>Safety cushion</dt><dd>{status.cushionKw == null ? '-' : `${fmtKw(status.cushionKw)} kW`}</dd></div>
            <div><dt>Last meter reading</dt><dd>{status.reading ? `${fmtKw(status.reading.kw)} kW, ${fmtAgo(status.reading.at)}` : 'none yet'}</dd></div>
            <div><dt>Safe floor per charger</dt><dd>{fmtKw(status.floorKw)} kW</dd></div>
            {!!status.reserveKw && <div><dt>Reserved for offline chargers</dt><dd>{fmtKw(status.reserveKw)} kW</dd></div>}
            {!!status.forecastKw && <div><dt>Extra trend reserve</dt><dd>{fmtKw(status.forecastKw)} kW</dd></div>}
          </dl>
          <Alerts alerts={status.alerts} />
          {status.chargers?.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <caption className="sr-only">Requested and accepted charger limits in kilowatts</caption>
                <thead><tr><th scope="col">Charger</th><th scope="col" className="num">Requested kW</th><th scope="col" className="num">Accepted kW</th><th scope="col">State</th></tr></thead>
                <tbody>
                  {status.chargers.map(c => (
                    <tr key={c.id}>
                      <td className="mono">{c.id}</td>
                      <td className="num">{fmtKw(c.requestedKw)}</td>
                      <td className="num">{c.limitKw == null ? 'Unconfirmed' : fmtKw(c.limitKw)}</td>
                      <td>{c.limitKw == null ? 'Waiting for acceptance' : c.paused ? 'Paused' : c.charging ? `${fmtKw(c.nowKw)} kW measured` : 'No active session'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

const PREDICTIVE_STATE = {
  PREDICTIVE: 'It would share the budget below.',
  DEGRADED: 'It would hold every limit where it is: the meter reading is getting old.',
  FALLBACK: 'It would use the safe fallback.',
  DISABLED: 'It would not run.',
  ERROR: 'It could not work this round out.',
};

const kwOrDash = kw => (kw == null ? '-' : fmtKw(kw));

// Shadow mode: what a per-phase predictive controller would do, next to what the live one did.
// Nothing here is sent to the chargers.
function Predictive({ p }) {
  const phased = Boolean(p.budget?.phaseKw || p.grid?.phaseKw);
  const rows = [
    ['Grid import', p.grid], ['Chargers at that time', p.ev], ['Building (without chargers)', p.nonEv],
    ['Reserve', p.reserve], ['Budget for the cars', p.budget],
  ];
  return (
    <section className="panel" aria-labelledby="h-predictive">
      <div className="panel-head">
        <h2 id="h-predictive" className="section-title">Predictive check</h2>
        <span className="tiny">{p.state}, not controlling</span>
      </div>
      <p className="hint">
        Works out what a per-phase predictive controller would allow, using up to 14 days of meter history. It sends nothing
        to the chargers. Compare its limits with the live ones before relying on it.
      </p>
      <p>{PREDICTIVE_STATE[p.state] || p.state}</p>
      {/* Red only when something keeps it from predicting; otherwise the notes are information */}
      {p.state === 'PREDICTIVE' ? p.reasons?.map(r => <p key={r} className="hint">{r}.</p>)
        : p.reasons?.length > 0 && <ul className="load-alerts" aria-label="Predictive check notes">{p.reasons.map(r => <li key={r}>{r}</li>)}</ul>}
      {p.measuredAt && (
        <dl className="facts-grid">
          <div><dt>Meter reading used</dt><dd>{fmtAgo(p.measuredAt)}</dd></div>
          <div><dt>Building load</dt><dd>{kwOrDash(p.nonEv?.kw)} kW</dd></div>
          <div><dt>Reserve</dt><dd>{kwOrDash(p.reserve?.kw)} kW</dd></div>
          <div><dt>Budget for the cars</dt><dd>{kwOrDash(p.budget?.kw)} kW</dd></div>
          <div><dt>History used</dt><dd>{p.history?.from ? `${p.history.readings} reading${p.history.readings === 1 ? '' : 's'} since ${fmtDateTime(p.history.from)}` : 'none yet'}</dd></div>
        </dl>
      )}
      {p.historyFeed?.error && <p className="form-error">Meter history: {p.historyFeed.error}. The reserve uses the last hour only.</p>}
      {phased && p.measuredAt && (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Predictive check per supply phase, in kilowatts</caption>
            <thead><tr><th scope="col">kW</th><th scope="col" className="num">Total</th>{['L1', 'L2', 'L3'].map(ph => <th key={ph} scope="col" className="num">{ph}</th>)}</tr></thead>
            <tbody>
              {rows.map(([label, v]) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td className="num">{kwOrDash(v?.kw)}</td>
                  {['L1', 'L2', 'L3'].map(ph => <td key={ph} className="num">{kwOrDash(v?.phaseKw?.[ph])}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {p.chargers?.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Predicted and live charger limits</caption>
            <thead><tr><th scope="col">Charger</th><th scope="col" className="num">Predicted kW</th><th scope="col" className="num">Predicted A</th><th scope="col" className="num">Live kW</th></tr></thead>
            <tbody>
              {p.chargers.map(c => (
                <tr key={c.id}>
                  <td className="mono">{c.id}</td>
                  <td className="num">{c.kw == null ? '-' : c.kw === 0 ? 'Paused' : fmtKw(c.kw)}</td>
                  <td className="num">{c.amps == null || c.kw === 0 ? '-' : `${c.amps} A × ${c.phases}`}</td>
                  <td className="num">{kwOrDash(c.liveKw)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {p.measuredAt && !p.chargers?.length && <p className="quiet">No car is charging, so there is nothing to share.</p>}
    </section>
  );
}

function Alerts({ alerts }) {
  if (!alerts?.length) return null;
  return <ul className="load-alerts" aria-label="Load control warnings" aria-live="polite">
    {alerts.map((alert, i) => <li key={`${alert.code}-${alert.chargerId || ''}-${i}`}>{alert.message}</li>)}
  </ul>;
}

// The limit each charger accepted in every control round, against the power it measured then:
// the measured line staying under the limit line is the charger and car following SolGrid
function LimitChart({ rounds }) {
  const [plotRef, width] = usePlotWidth();
  const [picked, setPicked] = useState('');
  const [hover, setHover] = useState(null);
  const ids = [...new Set(rounds.flatMap(r => (r.status.chargers || []).map(c => c.id)))];
  const id = ids.includes(picked) ? picked : ids[0];
  const points = rounds.slice().reverse()
    .map(r => ({ at: Date.parse(r.at), c: (r.status.chargers || []).find(c => c.id === id) }))
    .filter(p => p.c && (p.c.limitKw != null || p.c.nowKw != null));
  if (!points.length) return null;

  const H = 230, L = 48, R = 16, T = 16, B = 196;
  const max = Math.max(1, ...points.flatMap(p => [p.c.limitKw ?? 0, p.c.nowKw ?? 0])) * 1.1;
  const start = points[0].at, end = Math.max(start + 1, points.at(-1).at);
  const x = at => L + (at - start) / (end - start) * (width - L - R);
  const y = kw => B - kw / max * (B - T);
  // Each value holds until the next round; a missing value breaks the line
  const path = key => {
    let d = '', open = false;
    points.forEach((p, i) => {
      const kw = p.c[key];
      if (kw == null) { open = false; return; }
      const nextAt = points[i + 1]?.at ?? p.at;
      d += `${open ? 'L' : 'M'}${x(p.at)},${y(kw)} ${key === 'limitKw' ? `L${x(nextAt)},${y(kw)} ` : ''}`;
      open = true;
    });
    return d;
  };
  const over = points.filter(p => p.c.nowKw != null && p.c.limitKw != null && p.c.nowKw > p.c.limitKw + 0.5).length;
  const onMove = e => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = start + (e.clientX - box.left - L) / (width - L - R) * (end - start);
    setHover(points.reduce((a, b) => (Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a)));
  };
  const clock = at => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

  return <div className="limit-chart">
    <div className="panel-head">
      <h3>Limit and measured power</h3>
      {ids.length > 1 && <Field label="Charger">{fid => <select id={fid} value={id} onChange={e => setPicked(e.target.value)}>{ids.map(i => <option key={i}>{i}</option>)}</select>}</Field>}
    </div>
    <ul className="chart-legend" aria-hidden="true">
      <li><span className="swatch swatch-limit" />Limit accepted by the charger</li>
      <li><span className="swatch swatch-measured" />Measured charger power</li>
    </ul>
    <svg ref={plotRef} className="ops-line-chart limit-plot" viewBox={`0 0 ${width} ${H}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}
      role="img" aria-label={`${id}: accepted limit and measured power over ${points.length} control rounds; ${over ? `above the limit in ${over}` : 'never above the limit'}`}>
      {[0, 0.5, 1].map(n => <g key={n}><line x1={L} x2={width - R} y1={y(max * n)} y2={y(max * n)} className="ops-axis" /><text x={L - 8} y={y(max * n) + 4} textAnchor="end">{fmtKw(max * n)}</text></g>)}
      <text x={L} y={T - 4}>kW</text>
      <path d={path('limitKw')} className="limit-line" />
      <path d={path('nowKw')} className="measured-line" />
      <text x={L} y={H - 8}>{clock(start)}</text><text x={width - R} y={H - 8} textAnchor="end">{clock(end)}</text>
      {hover && <g className="chart-hover">
        <line x1={x(hover.at)} x2={x(hover.at)} y1={T} y2={B} />
        {hover.c.limitKw != null && <circle cx={x(hover.at)} cy={y(hover.c.limitKw)} r="5" className="limit-dot" />}
        {hover.c.nowKw != null && <circle cx={x(hover.at)} cy={y(hover.c.nowKw)} r="5" className="measured-dot" />}
      </g>}
    </svg>
    <p className="hint" aria-live="polite">{hover
      ? `${fmtDateTime(new Date(hover.at).toISOString())}: limit ${hover.c.limitKw == null ? 'none' : `${fmtKw(hover.c.limitKw)} kW`}, measured ${hover.c.nowKw == null ? 'no reading' : `${fmtKw(hover.c.nowKw)} kW`}`
      : over ? `Measured power was above the limit in ${over} of ${points.length} rounds: the charger or car did not follow.` : 'Measured power stayed at or under the limit in every round. A gap means no reading.'}</p>
    <details className="ops-data"><summary>View the numbers ({points.length})</summary><div className="table-wrap"><table className="table">
      <thead><tr><th scope="col">Time</th><th scope="col" className="num">Limit kW</th><th scope="col" className="num">Measured kW</th></tr></thead>
      <tbody>{points.slice().reverse().map(p => <tr key={p.at}><td>{fmtDateTime(new Date(p.at).toISOString())}</td><td className="num">{p.c.limitKw == null ? '-' : fmtKw(p.c.limitKw)}</td><td className="num">{p.c.nowKw == null ? '-' : fmtKw(p.c.nowKw)}</td></tr>)}</tbody>
    </table></div></details>
  </div>;
}

function History({ home }) {
  const history = useResource(() => api(`/homes/${home.id}/load/history?limit=240`), [home.id]);
  return <section className="panel" aria-label="Load control history">
    <div className="panel-head"><h2>Control history</h2><button className="btn btn-small" disabled={history.loading} onClick={history.reload}>Refresh history</button></div>
    <p className="hint">Latest 240 rounds. Records are kept for 14 days. Limits shown here were accepted by the charger.</p>
    {history.error && <ErrorBox error={history.error} retry={history.reload} />}
    {!history.data && history.loading && <Loading what="control history" />}
    {history.data?.length === 0 && <p className="quiet">No control rounds recorded yet.</p>}
    {history.data?.length > 0 && <LimitChart rounds={history.data} />}
    {history.data?.length > 0 && <div className="table-wrap"><table className="table">
      <caption className="sr-only">Recent load control rounds</caption>
      <thead><tr><th scope="col">Time</th><th scope="col">Mode</th><th scope="col" className="num">Available kW</th><th scope="col">Warnings</th></tr></thead>
      <tbody>{history.data.map((row, i) => <tr key={`${row.at}-${i}`}>
        <td>{fmtDateTime(row.at)}</td><td>{row.status.mode}</td><td className="num">{fmtKw(row.status.spareKw)}</td>
        <td>{row.status.alerts?.map(a => a.message).join('; ') || 'None'}</td>
      </tr>)}</tbody>
    </table></div>}
  </section>;
}

// A gateway, or a script reading the inverter's API, sends the meter readings with a meter key:
// it can only send this home's readings
function MeterKeys({ home }) {
  const keys = useResource(() => api(`/homes/${home.id}/load/keys`), [home.id]);
  const [made, setMade] = useState(null);
  const [run, busy] = useAction();
  const toast = useToast();
  const url = `${window.location.origin}/api/homes/${home.id}/load/reading`;
  const example = made && `curl -X POST ${url} \\\n  -H "Authorization: Bearer ${made.key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"watts": 18500, "at": "2026-11-05T14:05:00+08:00"}'`;

  return (
    <div className="panel-sub">
      <div className="panel-head">
        <h3>From a gateway or script (meter key)</h3>
        <button className="btn btn-small" disabled={busy} onClick={() => run(() => api(`/homes/${home.id}/load/keys`, { method: 'POST', body: {} }), 'Meter key made').then(r => { if (r) { setMade(r); keys.reload(); } })}>Make a meter key</button>
      </div>
      <p className="hint">
        It sends the site's total grid import, chargers included, every few minutes as <span className="mono">watts</span> or <span className="mono">kw</span>,
        with the meter's own time in <span className="mono">at</span>. A meter key can only send this home's readings.
      </p>
      {made && (
        <div className="stack">
          <p><strong>Copy the key now: it is not shown again.</strong></p>
          <pre className="log-payload">{example}</pre>
          <div className="actions-left">
            <button className="btn" onClick={() => navigator.clipboard?.writeText(made.key).then(() => toast('Key copied'), () => toast('Copy failed: select the text instead', 'error'))}>Copy key</button>
            <button className="btn btn-ghost" onClick={() => setMade(null)}>Done</button>
          </div>
        </div>
      )}
      {keys.error && !keys.data && <ErrorBox error={keys.error} retry={keys.reload} />}
      {!keys.data && !keys.error && <Loading what="meter keys" />}
      {keys.data?.length === 0 && <p className="quiet">No meter keys yet.</p>}
      {keys.data?.length > 0 && (
        <ul className="list">
          {keys.data.map(k => (
            <li key={k.id} className="list-row">
              <span><span className="mono">{k.prefix}…</span> {k.name}<span className="quiet"> · {k.lastUsedAt ? `last reading ${fmtAgo(k.lastUsedAt)}` : 'not used yet'}</span></span>
              <button className="btn btn-small btn-ghost" disabled={busy} onClick={() => run(() => api(`/homes/${home.id}/load/keys/${k.id}`, { method: 'DELETE' }), 'Meter key revoked').then(r => r && keys.reload())}>Revoke</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The home's smart meter: its FusionSolar station is set on the home (Edit home); readings come
// through the company's api_solar every minute. With two meters at the station, pick the grid one.
function SmartMeter({ home, v, setF, feed, feedStatus, onSave, busy }) {
  const title = <h3>Smart meter (Huawei FusionSolar, through api_solar)</h3>;
  if (!feed?.configured) {
    return <div className="panel-sub">{title}<p className="quiet">Not connected on this server. IT adds an api_solar service account to the server settings.</p></div>;
  }
  if (!home.stationCode) {
    return <div className="panel-sub">{title}<p className="quiet">This home is not linked to a FusionSolar station yet: Edit home, then pick its station.</p></div>;
  }
  const meters = feedStatus?.meters || [];
  // kw is grid import (negative = export); the meter itself counts export as positive, like Huawei's own page
  const sign = feedStatus?.exportPositive === false ? 1 : -1;
  const cols = feedStatus?.phaseKw ? [['Total', feedStatus.kw], ...['L1', 'L2', 'L3'].map(p => [p, feedStatus.phaseKw[p]])] : [['Total', feedStatus?.kw]];
  const flow = kw => (Math.abs(kw) < 0.05 ? 'None' : kw > 0 ? `Import ${fmtKw(kw)} kW` : `Export ${fmtKw(-kw)} kW`);
  return (
    <form className="panel-sub" onSubmit={onSave}>
      {title}
      <p>Station <span className="mono">{home.stationCode}</span>{feedStatus?.devId && <> · meter <span className="mono">{feedStatus.devId}</span></>}</p>
      {meters.length > 1 && (
        <div className="inline-form">
          <Field label="Grid meter" hint="This station has several meters: the one at the grid connection">
            {id => (
              <select id={id} value={v.apiSolarMeter} onChange={e => setF({ ...v, apiSolarMeter: e.target.value })}>
                <option value="">Choose…</option>
                {meters.map(m => <option key={m.devId} value={m.devId}>{m.name} ({m.devId})</option>)}
              </select>
            )}
          </Field>
          <button className="btn btn-primary" disabled={busy}>Save meter</button>
        </div>
      )}
      {!feedStatus ? <p className="quiet">Waiting for the first reading (within a minute).</p> : feedStatus.error ? (
        <p className="form-error">Last read: {feedStatus.error}</p>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">Smart meter reading per phase</caption>
              <thead><tr><th scope="col">Phase</th><th scope="col" className="num">Meter shows</th><th scope="col" className="num">Grid</th></tr></thead>
              <tbody>
                {cols.map(([c, kw]) => (
                  <tr key={c}><th scope="row">{c}</th><td className="num">{Math.round(kw * 1000 * sign)} W</td><td className="num">{flow(kw)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="hint">Measured {fmtAgo(feedStatus.meterAt)}, read {fmtAgo(feedStatus.at)}. Positive meter power is export (surplus to the grid).{feedStatus.phaseKw ? '' : ' No usable phase readings.'}</p>
        </>
      )}
    </form>
  );
}

export default function Load({ home, user }) {
  const load = useResource(() => api(`/homes/${home.id}/load`), [home.id]);
  const [f, setF] = useState(null);
  const [reading, setReading] = useState({ kw: '', minutesAgo: '5' });
  const [phaseReading, setPhaseReading] = useState({ L1: '', L2: '', L3: '' });
  const [showHistory, setShowHistory] = useState(false);
  const [run, busy] = useAction();
  const admin = can(user, 'load.manage');

  // The controller runs every 30 s; follow it
  useEffect(() => {
    const t = setInterval(() => load.reload(), 10_000);
    return () => clearInterval(t);
  }, [home.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (load.error && !load.data) return <ErrorBox error={load.error} retry={load.reload} />;
  if (!load.data) return <Loading what="site limit" />;
  const { config, status } = load.data;
  const v = f || config;
  const set = k => e => setF({ ...v, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  async function save(e) {
    e.preventDefault();
    const body = {
      ...v, siteLimitKw: Number(v.siteLimitKw), fallbackKw: Number(v.fallbackKw), minCushionKw: Number(v.minCushionKw), staleAfterMin: Number(v.staleAfterMin),
      chargerStaleAfterS: Number(v.chargerStaleAfterS), rotationMin: Number(v.rotationMin),
      phaseLimitsKw: v.phaseLimitsKw ? Object.fromEntries(Object.entries(v.phaseLimitsKw).map(([p, kw]) => [p, Number(kw)])) : null,
    };
    const r = await run(() => api(`/homes/${home.id}/load`, { method: 'POST', body }), body.enabled ? 'Site limit saved and on' : 'Site limit saved');
    if (r) { setF(null); load.setData(r); }
  }

  async function sendReading(e) {
    e.preventDefault();
    const body = { kw: Number(reading.kw), minutesAgo: Number(reading.minutesAgo) };
    if (config.phaseLimitsKw) body.phaseKw = Object.fromEntries(Object.entries(phaseReading).map(([p, kw]) => [p, Number(kw)]));
    const r = await run(() => api(`/homes/${home.id}/load/reading`, { method: 'POST', body }), `Meter reading ${reading.kw} kW added`);
    if (r) { setReading({ ...reading, kw: '' }); load.setData(r); }
  }

  return (
    <div className="stack-lg">
      <Status config={config} status={status} admin={admin} />
      {config.enabled && status.predictive && <Predictive p={status.predictive} />}

      {admin ? (
        <form className="panel" onSubmit={save} aria-labelledby="h-limits">
          <h2 id="h-limits" className="section-title">Limits</h2>
          <label className="check">
            <input type="checkbox" checked={v.enabled} onChange={set('enabled')} />
            <span>Keep this home under its limit<span className="hint"> The charger gets what the building leaves, minus a safety cushion (several chargers share it). A lower session limit on a charger still applies.</span></span>
          </label>
          <div className="row-2">
            <Field label="Site limit (kW)" hint="The most the whole home may draw, e.g. its main supply">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.siteLimitKw} onChange={set('siteLimitKw')} required />}
            </Field>
            <Field label="Safe fallback (kW, all chargers together)" hint="Used without a recent meter reading, and left on the chargers if the server stops">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.fallbackKw} onChange={set('fallbackKw')} required />}
            </Field>
            <Field label="Smallest safety cushion (kW)" hint="Grows on its own to the building's biggest 5-minute jump">
              {id => <input id={id} type="number" min="0" max="10000" step="0.1" value={v.minCushionKw} onChange={set('minCushionKw')} required />}
            </Field>
            <Field label="A meter reading is too old after (minutes)">
              {id => <input id={id} type="number" min="5" max="60" step="1" value={v.staleAfterMin} onChange={set('staleAfterMin')} required />}
            </Field>
          </div>
          <details className="panel-sub load-advanced">
            <summary>Data freshness, sharing and phase limits</summary>
            <div className="stack">
              <div className="row-2">
                <Field label="Charger power reading expires after (seconds)" hint="An old power reading restricts charging to the fallback budget.">
                  {id => <input id={id} type="number" min="30" max="600" value={v.chargerStaleAfterS} onChange={set('chargerStaleAfterS')} required />}
                </Field>
                <Field label="Sharing turn (minutes)" hint="When cars must wait, a running car moves behind them after its turn.">
                  {id => <input id={id} type="number" min="1" max="60" value={v.rotationMin} onChange={set('rotationMin')} required />}
                </Field>
              </div>
              <label className="check"><input type="checkbox" checked={v.predictBuilding} onChange={set('predictBuilding')} /><span>Reserve extra power for a rising building-load trend<span className="hint">Uses the recent upward trend during the meter delay. A falling trend never increases the budget.</span></span></label>
              <label className="check"><input type="checkbox" checked={Boolean(v.phaseLimitsKw)} onChange={e => setF({ ...v, phaseLimitsKw: e.target.checked ? { L1: '', L2: '', L3: '' } : null })} /><span>Limit each supply phase<span className="hint">Requires L1/L2/L3 grid readings (api_solar sends them when the three add up to the total, or a gateway) and the supply phase of each single-phase car. Missing phase data pauses charging.</span></span></label>
              {v.phaseLimitsKw && <>
                <div className="row-2">{['L1', 'L2', 'L3'].map(p => <Field key={p} label={`${p} supply limit (kW)`}>
                  {id => <input id={id} type="number" min="0.1" max="10000" step="0.1" required value={v.phaseLimitsKw[p]} onChange={e => setF({ ...v, phaseLimitsKw: { ...v.phaseLimitsKw, [p]: e.target.value } })} />}
                </Field>)}</div>
                {(status.chargers || []).map(c => <Field key={c.id} label={`${c.name || c.id}: supply phase for a single-phase car`}>
                  {id => <select id={id} value={v.chargerPhaseMap?.[c.id] || ''} onChange={e => {
                    const map = { ...v.chargerPhaseMap }; if (e.target.value) map[c.id] = e.target.value; else delete map[c.id];
                    setF({ ...v, chargerPhaseMap: map });
                  }}><option value="">Not configured</option>{['L1', 'L2', 'L3'].map(p => <option key={p}>{p}</option>)}</select>}
                </Field>)}
              </>}
            </div>
          </details>
          <div className="actions-left"><button className="btn btn-primary" disabled={busy}>Save limits</button></div>
        </form>
      ) : (
        <section className="panel" aria-labelledby="h-limits">
          <h2 id="h-limits" className="section-title">Limits</h2>
          <dl className="facts-grid">
            <div><dt>Site limit</dt><dd>{fmtKw(config.siteLimitKw)} kW</dd></div>
            <div><dt>Safe fallback</dt><dd>{fmtKw(config.fallbackKw)} kW</dd></div>
            <div><dt>Smallest cushion</dt><dd>{fmtKw(config.minCushionKw)} kW</dd></div>
          </dl>
        </section>
      )}

      <div><button className="btn" aria-expanded={showHistory} aria-controls="load-history" onClick={() => setShowHistory(!showHistory)}>{showHistory ? 'Hide control history' : 'Show control history'}</button></div>
      {showHistory && <div id="load-history"><History home={home} /></div>}

      {admin && (
        <section className="panel" aria-labelledby="h-readings">
          <h2 id="h-readings" className="section-title">Building meter readings</h2>
          <p className="hint">The site limit needs the home's total grid import every few minutes.{load.data.meterTestTools ? ' It can come from any of these.' : ''}</p>
          <SmartMeter home={home} v={v} setF={setF} feed={load.data.feed} feedStatus={status.feed} onSave={save} busy={busy} />
          {load.data.meterTestTools && <MeterKeys home={home} />}
          {load.data.meterTestTools && config.enabled && (
            <form className="panel-sub" onSubmit={sendReading}>
              <h3>Typed in (for testing)</h3>
              <div className="inline-form">
                <Field label="Meter now (kW)">
                  {id => <input id={id} type="number" min="-10000" max="10000" step="0.1" value={reading.kw} onChange={e => setReading({ ...reading, kw: e.target.value })} required />}
                </Field>
                <Field label="Taken (minutes ago)">
                  {id => <input id={id} type="number" min="0" max="60" step="1" value={reading.minutesAgo} onChange={e => setReading({ ...reading, minutesAgo: e.target.value })} required />}
                </Field>
                <button className="btn" disabled={busy}>Add reading</button>
              </div>
              {config.phaseLimitsKw && <div className="row-2">{['L1', 'L2', 'L3'].map(p => <Field key={p} label={`${p} grid import (kW)`}>
                {id => <input id={id} type="number" min="-10000" max="10000" step="0.001" required value={phaseReading[p]} onChange={e => setPhaseReading({ ...phaseReading, [p]: e.target.value })} />}
              </Field>)}</div>}
              <p className="hint">Grid import with the chargers included, negative while exporting. Meters often report about 5 minutes late.</p>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
