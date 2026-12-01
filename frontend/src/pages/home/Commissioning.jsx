import { useEffect, useState } from 'react';
import { api, getSession } from '../../api';
import { useResource } from '../../hooks';
import { ErrorBox, fmtAgo, fmtDateTime, fmtKw, Loading, useAction } from '../../ui';
import { can } from '../../perm';

// Commissioning a home, in the order the test plan runs it (docs/TEST_PLAN.md): first every
// OCPP command against each charger, then whether load balancing has what it needs. Each line
// is a pass / warn / fail with the number behind it, so the sheet can be filled in from here.

const VERDICT = { pass: ['state-idle', 'Pass'], warn: ['state-ready', 'Check'], fail: ['state-fault', 'Fail'] };

function Verdict({ v }) {
  const [cls, text] = VERDICT[v] || ['state-offline', v];
  return <span className={`state ${cls}`}><span className="state-dot" aria-hidden="true" />{text}</span>;
}

function Summary({ s }) {
  return <span className="tiny">{s.pass} pass, {s.warn} to check, {s.fail} fail</span>;
}

const kwOrDash = kw => (kw == null ? '-' : fmtKw(kw));

// Step 1: one charger, one run, every command and what came back
function OcppChecks({ charger, canRun }) {
  const [report, setReport] = useState(null);
  const [run, busy] = useAction();
  const online = charger.connectionState === 'connected';
  async function start() {
    const r = await run(() => api(`/chargers/${charger.id}/commissioning`, { method: 'POST' }));
    if (r) setReport(r);
  }
  return (
    <section className="panel" aria-labelledby={`h-ocpp-${charger.id}`}>
      <div className="panel-head">
        <h3 id={`h-ocpp-${charger.id}`} className="section-title"><span className="mono">{charger.id}</span>{charger.name ? ` ${charger.name}` : ''}</h3>
        {canRun
          ? <button type="button" className="btn" onClick={start} disabled={busy || !online} aria-busy={busy}>{busy ? 'Running, about 30 s' : report ? 'Run again' : 'Run OCPP checks'}</button>
          : <span className="tiny">Technicians and admins can run this</span>}
      </div>
      {!online && <p className="quiet">The charger is offline. Nothing can be sent until it connects.</p>}
      {report?.error && <p className="form-error">{report.error}</p>}
      {report && !report.error && (
        <>
          <p className="quiet">Ran {fmtAgo(report.ranAt)}. <Summary s={report.summary} /></p>
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">OCPP commands sent to {charger.id} and their replies</caption>
              <thead><tr><th scope="col">Command</th><th scope="col">Result</th><th scope="col">Sent</th><th scope="col">Reply</th><th scope="col" className="num">Time</th></tr></thead>
              <tbody>
                {report.steps.map((s, i) => (
                  <tr key={i}>
                    <td className="mono">{s.action}</td>
                    <td><Verdict v={s.verdict} /></td>
                    <td>{s.detail}</td>
                    <td>{s.reply ? <details className="reply"><summary>{s.note}</summary><pre className="log-payload">{JSON.stringify(s.reply, null, 2)}</pre></details> : s.note}</td>
                    <td className="num">{s.ms} ms</td>
                  </tr>
                ))}
                {report.inbound.map(m => (
                  <tr key={`in-${m.action}`}>
                    <td className="mono">{m.action}</td>
                    <td><Verdict v={m.verdict} /></td>
                    <td>from the charger</td>
                    <td>{m.note}</td>
                    <td className="num">{m.at ? new Date(m.at).toLocaleTimeString() : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

// Step 2: the load balancing checks, refreshed with the controller
function LoadChecks({ home }) {
  const check = useResource(() => api(`/homes/${home.id}/load/check`), [home.id]);
  const [run, busy] = useAction();
  useEffect(() => {
    const t = setInterval(() => check.reload(), 10_000);
    return () => clearInterval(t);
  }, [home.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function download() {
    await run(async () => {
      const res = await fetch(`/api/homes/${home.id}/load/history?format=csv&limit=1000`, { headers: { Authorization: `Bearer ${getSession()?.token}` } });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: url, download: `load-rounds-home-${home.id}.csv` });
      a.click();
      URL.revokeObjectURL(url);
    }, 'Rounds CSV downloaded');
  }

  if (check.error && !check.data) return <ErrorBox error={check.error} retry={check.reload} />;
  if (!check.data) return <Loading what="load balancing checks" />;
  const { checks, values: v, chargers, summary, at } = check.data;
  const p = v.predictive;
  return (
    <>
      <section className="panel" aria-labelledby="h-load-checks">
        <div className="panel-head">
          <h3 id="h-load-checks" className="section-title">Checks</h3>
          <span className="tiny">refreshed {fmtAgo(at)}, every 10 s. <Summary s={summary} /></span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Load balancing checks for this home</caption>
            <thead><tr><th scope="col">Check</th><th scope="col">Detail</th><th scope="col">Result</th></tr></thead>
            <tbody>
              {checks.map(c => <tr key={c.id}><td>{c.label}</td><td>{c.note}</td><td><Verdict v={c.verdict} /></td></tr>)}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel" aria-labelledby="h-load-values">
        <div className="panel-head">
          <h3 id="h-load-values" className="section-title">Values this round</h3>
          <button type="button" className="btn" onClick={download} disabled={busy}>Download rounds CSV</button>
        </div>
        <dl className="facts-grid">
          <div><dt>Mode</dt><dd>{v.mode}</dd></div>
          <div><dt>Site limit</dt><dd>{kwOrDash(v.siteLimitKw)} kW</dd></div>
          <div><dt>Meter reading</dt><dd>{v.readingKw == null ? 'none' : `${fmtKw(v.readingKw)} kW, ${v.readingAgeMin} min old`}</dd></div>
          <div><dt>Building load</dt><dd>{kwOrDash(v.buildingKw)} kW</dd></div>
          <div><dt>Cushion</dt><dd>{kwOrDash(v.cushionKw)} kW (min {v.minCushionKw})</dd></div>
          <div><dt>Spare</dt><dd>{kwOrDash(v.spareKw)} kW</dd></div>
          <div><dt>Reserved for offline</dt><dd>{kwOrDash(v.reserveKw)} kW</dd></div>
          <div><dt>Cars now</dt><dd>{kwOrDash(v.carsKw)} kW</dd></div>
          <div><dt>Floor per charger</dt><dd>{kwOrDash(v.floorKw)} kW (fallback {v.fallbackKw})</dd></div>
          <div><dt>Last round</dt><dd>{v.lastRun ? fmtAgo(v.lastRun) : 'not yet'}</dd></div>
        </dl>
        {chargers.length === 0 ? <p className="quiet">This home has no chargers yet. Add one on the Chargers tab.</p> : (
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">Each charger's limit and power</caption>
              <thead><tr><th scope="col">Charger</th><th scope="col">State</th><th scope="col" className="num">Now kW</th><th scope="col" className="num">Asked kW</th><th scope="col" className="num">Limit kW</th><th scope="col">Limit until</th><th scope="col" className="num">Predicted kW</th></tr></thead>
              <tbody>
                {chargers.map(c => (
                  <tr key={c.id}>
                    <td className="mono">{c.id}</td>
                    <td>{!c.online ? 'offline' : c.paused ? 'paused' : c.charging ? 'charging' : 'idle'}</td>
                    <td className="num">{kwOrDash(c.nowKw)}</td>
                    <td className="num">{kwOrDash(c.requestedKw)}</td>
                    <td className="num">{kwOrDash(c.limitKw)}</td>
                    <td>{c.expiresAt ? fmtDateTime(c.expiresAt) : 'floor'}</td>
                    <td className="num">{kwOrDash(c.predictedKw)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {p && (
        <section className="panel" aria-labelledby="h-load-pred">
          <div className="panel-head">
            <h3 id="h-load-pred" className="section-title">Predictive check</h3>
            <span className="tiny">{p.state}, shadow mode</span>
          </div>
          {p.reasons?.length > 0 && <p className="quiet">{p.reasons.join('. ')}.</p>}
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">Predictive check values in kilowatts</caption>
              <thead><tr><th scope="col">kW</th><th scope="col" className="num">Total</th>{['L1', 'L2', 'L3'].map(ph => <th key={ph} scope="col" className="num">{ph}</th>)}</tr></thead>
              <tbody>
                {[['Grid import', p.grid], ['Chargers at that time', p.ev], ['Building', p.nonEv], ['Reserve', p.reserve], ['Budget for the cars', p.budget]].map(([label, x]) => (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    <td className="num">{kwOrDash(x?.kw)}</td>
                    {['L1', 'L2', 'L3'].map(ph => <td key={ph} className="num">{kwOrDash(x?.phaseKw?.[ph])}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="tiny">Reading age {p.ageS == null ? '-' : `${p.ageS} s`}. History {p.history?.readings || 0} readings{p.history?.from ? ` since ${fmtDateTime(p.history.from)}` : ''}.</p>
        </section>
      )}
    </>
  );
}

export default function Commissioning({ home, user }) {
  const chargers = useResource(() => api(`/chargers?homeId=${home.id}`), [home.id]);
  if (chargers.error && !chargers.data) return <ErrorBox error={chargers.error} retry={chargers.reload} />;
  if (!chargers.data) return <Loading what="chargers" />;
  return (
    <div className="stack-lg">
      <section className="stack" aria-labelledby="h-step1">
        <h2 id="h-step1" className="section-title">Step 1: OCPP commands</h2>
        <p className="hint">Sends every command SolGrid relies on and shows each reply. A test limit is set and cleared again; nothing else on the charger changes.</p>
        {chargers.data.length === 0 ? <p className="quiet">No chargers on this home yet. Add one on the Chargers tab, then come back.</p>
          : chargers.data.map(c => <OcppChecks key={c.id} charger={c} canRun={can(user, 'chargers.maintain')} />)}
      </section>
      <section className="stack" aria-labelledby="h-step2">
        <h2 id="h-step2" className="section-title">Step 2: Load balancing</h2>
        <p className="hint">What the controller sees and sends right now, judged against the test plan. Leave a car charging while you watch it.</p>
        <LoadChecks home={home} />
      </section>
    </div>
  );
}
