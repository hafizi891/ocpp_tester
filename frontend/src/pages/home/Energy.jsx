import { useState } from 'react';
import { api } from '../../api';
import { useResource } from '../../hooks';
import { Empty, ErrorBox, fmtKwh, fmtRm, Loading } from '../../ui';
import { can } from '../../perm';
import ChargerPower from './ChargerPower';

// Energy charged per day: answers "how much did we charge, and roughly what did it cost?"
function DayBars({ days, span }) {
  const today = new Date();
  const series = [];
  for (let i = span - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const key = d.toLocaleDateString('en-CA');   // YYYY-MM-DD in local time
    series.push({ key, d, kwh: days.find(x => x.day === key)?.kwh || 0 });
  }
  const max = Math.max(1, ...series.map(s => s.kwh));
  const w = 100 / series.length;
  return (
    <figure className="bars">
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={`Energy per day, highest ${fmtKwh(max)} kWh`}>
        {series.map((s, i) => s.kwh > 0 && (
          <rect key={s.key} x={i * w + w * 0.15} width={w * 0.7} y={40 - (s.kwh / max) * 38} height={(s.kwh / max) * 38} className="bar">
            <title>{`${s.d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}: ${fmtKwh(s.kwh)} kWh`}</title>
          </rect>
        ))}
      </svg>
      <figcaption className="bars-axis">
        <span>{series[0].d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</span>
        <span>highest day {fmtKwh(max)} kWh</span>
        <span>today</span>
      </figcaption>
      {/* The bars' tooltips need a mouse: the same numbers, readable by tap, keyboard and screen readers */}
      <details className="bars-days">
        <summary>Each day</summary>
        <ul>
          {series.filter(s => s.kwh > 0).reverse().map(s => (
            <li key={s.key}><span>{s.d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}</span><span>{fmtKwh(s.kwh)} kWh</span></li>
          ))}
        </ul>
      </details>
    </figure>
  );
}

export default function Energy({ home, user }) {
  const [span, setSpan] = useState(30);
  const stats = useResource(() => api(`/homes/${home.id}/stats`), [home.id]);
  const energy = useResource(() => api(`/homes/${home.id}/energy?days=${span}`), [home.id, span]);

  if (stats.error && !stats.data) return <ErrorBox error={stats.error} retry={stats.reload} />;
  if (!stats.data) return <Loading what="energy" />;
  const s = stats.data;
  // The per-day figures load on their own (and again for each period): their error or loading
  // shows in the chart area, never as a stuck page
  const days = energy.data?.days || null;
  const total = days ? days.reduce((t, d) => t + d.kwh, 0) : null;
  const cost = days ? days.reduce((t, d) => t + d.amount, 0) : null;
  const own = user.role === 'driver' ? ' (your card)' : '';

  return (
    <section className="stack-lg">
      <dl className="figures">
        <div><dt>Today{own}</dt><dd><span className="meter">{fmtKwh(s.totalKwhToday)}</span> kWh<span className="quiet"> · {fmtRm(s.costToday)}</span></dd></div>
        <div><dt>Last {span} days{own}</dt><dd>{days ? <><span className="meter">{fmtKwh(total)}</span> kWh<span className="quiet"> · {fmtRm(cost)}</span></> : <span className="quiet">{energy.error ? 'not available' : 'loading'}</span>}</dd></div>
        <div><dt>All time{own}</dt><dd><span className="meter">{fmtKwh(s.totalKwhAllTime)}</span> kWh<span className="quiet"> · {fmtRm(s.costAllTime)}</span></dd></div>
      </dl>
      <p className="hint">Costs are estimates at RM {Number(home.tariffPerKwh).toFixed(2)} per kWh, the rate set for this home. They are not a bill.</p>

      <div className="stack">
        <div className="section-head">
          <h2 className="section-title">Energy charged per day</h2>
          <div className="seg" role="group" aria-label="Period">
            {[7, 30, 90].map(n => (
              <button key={n} className={`seg-btn${span === n ? ' seg-on' : ''}`} aria-pressed={span === n} onClick={() => setSpan(n)}>{n} days</button>
            ))}
          </div>
        </div>
        {energy.error && <ErrorBox error={energy.error} retry={energy.reload} />}
        {!days ? (!energy.error && <Loading what="energy per day" />)
          : days.length === 0
            ? <Empty title={`No charging in the last ${span} days`} />
            : <DayBars days={days} span={span} />}
      </div>
      {can(user, 'operations.view') && <ChargerPower home={home} />}
    </section>
  );
}
