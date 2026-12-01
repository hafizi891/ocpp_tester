import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useLiveEvent, usePlotWidth, useResource } from '../../hooks';
import { Empty, ErrorBox, Field, fmtAgo, fmtDateTime, fmtKw, fmtKwh, Loading } from '../../ui';

// One charger of this home: its measured power over the last hours and its live meter
// (voltage and current per phase), next to the home's grid import. Staff only: the power
// history comes from the operations API.

const time = (at, zone) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: zone });
function PowerChart({ charger, home, refreshAt }) {
  const [plotRef, width] = usePlotWidth();
  const [hours, setHours] = useState(1);
  const series = useResource(() => api(`/operations/power?chargerId=${encodeURIComponent(charger.id)}&hours=${hours}`), [charger.id, hours]);
  useEffect(() => { series.reload(); }, [refreshAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const points = series.data?.samples || [];
  const max = Math.max(1, ...points.map(p => Number(p.kw)));
  const start = points.length ? Date.parse(points[0].at) : 0;
  const end = points.length ? Date.parse(points.at(-1).at) : 1;
  const x = p => 48 + (Date.parse(p.at) - start) / Math.max(1, end - start) * (width - 64);
  const y = p => 180 - Number(p.kw) / max * 145;
  const segments = [];
  for (const p of points) {
    if (!segments.length || Date.parse(p.at) - Date.parse(segments.at(-1).at(-1).at) > home.load.config.chargerStaleAfterS * 1000) segments.push([]);
    segments.at(-1).push(p);
  }
  return <section className="panel ops-chart" aria-label="Charger power graph">
    <div className="panel-head"><div><h2>Measured charger power</h2><p className="hint">{charger.id}, {home.timezone}</p></div>
      <div className="seg" role="group" aria-label="Power graph period">{[1, 6, 24].map(h => <button key={h} className={`seg-btn${hours === h ? ' seg-on' : ''}`} aria-pressed={hours === h} onClick={() => setHours(h)}>{h} h</button>)}</div>
    </div>
    {series.error && <ErrorBox error={series.error} retry={series.reload} />}
    {!series.data && series.loading ? <Loading what="power history" /> : points.length === 0 ? <Empty title="No recorded power readings in this period">Fresh readings are saved while the server runs. They appear here after the next refresh.</Empty> : <>
      <svg ref={plotRef} className="ops-line-chart" viewBox={`0 0 ${width} 215`} role="img" aria-label={`${charger.id} measured power, ${points.length} recorded points, maximum ${fmtKw(max)} kW`}>
        {[0, 0.5, 1].map(n => <g key={n}><line x1="48" x2={width - 16} y1={180 - n * 145} y2={180 - n * 145} className="ops-axis" /><text x="40" y={184 - n * 145} textAnchor="end">{fmtKw(max * n)}</text></g>)}
        <text x="48" y="18">kW</text>
        {segments.map((segment, i) => <g key={i}><polyline className="ops-power-line" points={segment.map(p => `${x(p)},${y(p)}`).join(' ')} />{segment.length === 1 && <circle cx={x(segment[0])} cy={y(segment[0])} r="4" className="ops-power-point" />}</g>)}
        <text x="48" y="205">{time(points[0].at, home.timezone)}</text><text x={width - 16} y="205" textAnchor="end">{time(points.at(-1).at, home.timezone)}</text>
      </svg>
      <p className="hint">Measured power, not the charging limit. A gap means no reading.</p>
      <details className="ops-data"><summary>View power readings ({points.length})</summary><div className="table-wrap"><table className="table"><thead><tr><th scope="col">Measured at</th><th scope="col">kW</th></tr></thead><tbody>{points.slice().reverse().map(p => <tr key={p.at}><td>{fmtDateTime(p.at)}</td><td>{fmtKw(p.kw)}</td></tr>)}</tbody></table></div></details>
    </>}
  </section>;
}

function Meter({ charger, home }) {
  const m = charger.meter;
  const age = Date.now() - Date.parse(charger.powerAt || '');
  const fresh = charger.connectionState === 'connected' && Number.isFinite(age) && age <= home.load.config.chargerStaleAfterS * 1000;
  const raw = home.load.status.reading;
  const staleGrid = raw && Date.now() - Date.parse(raw.at) > home.load.config.staleAfterMin * 60_000;
  const amps = charger.maxKw * 1000 / (230 * (charger.phases || 3));
  return <section className="panel" aria-label="Meter readings">
    <div className="panel-head"><h2>Meter readings</h2><a href={`#/chargers/${encodeURIComponent(charger.id)}`}>Open {charger.id}</a></div>
    <div className="ops-meter-grid">
      <div><p className="limit-label">Charger power</p><p className="ops-meter-number">{charger.powerAt ? fmtKw(charger.kw) : '-'} <span>kW</span></p><p className={fresh ? 'quiet' : 'ops-warning'}>{fresh ? 'Recent reading' : charger.powerAt ? 'Last known reading; not live' : 'No power reading yet'}{charger.powerAt && ` · ${fmtAgo(charger.powerAt)}`}</p></div>
      <div><p className="limit-label">Grid import at the home</p><p className="ops-meter-number">{raw ? fmtKw(raw.kw) : '-'} <span>kW</span></p><p className={staleGrid ? 'ops-warning' : 'quiet'}>{raw ? `${staleGrid ? 'Old reading' : 'Measured'} ${fmtAgo(raw.at)} · negative means export` : 'No building-meter reading supplied'}</p></div>
      <div><p className="limit-label">Energy register</p><p className="ops-meter-number">{fmtKwh(m?.total?.energy_kwh)} <span>kWh</span></p><p className="quiet">Cumulative charger meter, not session energy</p></div>
    </div>
    {!m ? <p className="quiet">Voltage and current appear when the charger sends MeterValues.</p> : <>
      <p className="hint">Measured {fmtAgo(m.at)}.</p>
      <div className="ops-phase-grid">{(Object.keys(m.phases || {}).length ? Object.entries(m.phases) : [['Total', m.total || {}]]).map(([phase, values]) => <div key={phase} className="ops-phase">
        <h3>{phase}</h3><dl><div><dt>Voltage</dt><dd>{values.voltage == null ? 'Not reported' : `${fmtKw(values.voltage)} V`}</dd></div><div><dt>Current</dt><dd>{values.current == null ? 'Not reported' : `${fmtKw(values.current)} A`}</dd></div></dl>
        {values.current != null && <><label className="hint" htmlFor={`phase-meter-${phase}`}>Current against configured {fmtKw(amps)} A circuit limit</label><meter id={`phase-meter-${phase}`} min="0" max={amps} value={values.current}>{fmtKw(values.current)} A</meter>{values.current > amps && <p className="ops-warning">Above configured circuit limit</p>}</>}
      </div>)}</div>
    </>}
    <a href={`#/homes/${home.id}/load`}>View site sharing and its accepted limits</a>
  </section>;
}

export default function ChargerPower({ home }) {
  const list = useResource(() => api(`/chargers?homeId=${home.id}`), [home.id]);
  const load = useResource(() => api(`/homes/${home.id}/load`), [home.id]);
  const [selected, setSelected] = useState('');
  const [refreshAt, setRefreshAt] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => { list.reload(); load.reload(); setRefreshAt(Date.now()); }, 15_000);
    return () => clearInterval(timer);
  }, [list.reload, load.reload]); // eslint-disable-line react-hooks/exhaustive-deps
  useLiveEvent('charger', c => c.homeId === home.id && list.setData(d => d && d.map(x => (x.id === c.id ? c : x))));

  const error = (list.error && !list.data && list) || (load.error && !load.data && load);
  if (error) return <ErrorBox error={error.error} retry={error.reload} />;
  if (!list.data || !load.data) return <Loading what="charger power" />;
  if (!list.data.length) return <section className="panel"><Empty title="Add a charger to start collecting power history" /></section>;
  const charger = list.data.find(c => c.id === selected) || list.data[0];
  const h = { ...home, load: load.data };
  return <div className="stack">
    <h2 className="section-title">Charger power and meter</h2>
    {list.data.length > 1 && <div className="ops-picker"><Field label="Charger for graph and meter">{id => <select id={id} value={charger.id} onChange={e => setSelected(e.target.value)}>{list.data.map(c => <option key={c.id} value={c.id}>{c.name && c.name !== c.id ? `${c.name} (${c.id})` : c.id}</option>)}</select>}</Field></div>}
    <PowerChart charger={charger} home={h} refreshAt={refreshAt} />
    <Meter charger={charger} home={h} />
  </div>;
}
