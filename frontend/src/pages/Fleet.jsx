import { useEffect, useState } from 'react';
import { api } from '../api';
import { useLiveEvent, useResource, useTick } from '../hooks';
import { ChargeFlow, chargerState, Empty, ErrorBox, fmtAgo, fmtKw, fmtKwh, Loading, StateMark } from '../ui';
import { HomeForm } from './HomeForm';
import PendingChargers from './PendingChargers';
import { can } from '../perm';

// The fleet: which homes need someone to look at them. Faults and offline chargers first.

function needsAttention(h) {
  return h.chargers.some(c => c.status === 'fault' || c.connectionState !== 'connected');
}

// The whole fleet at a glance, above the list
function Summary({ homes, attention }) {
  const chargers = homes.flatMap(h => h.chargers);
  const online = chargers.filter(c => c.connectionState === 'connected').length;
  const charging = chargers.filter(c => c.connectionState === 'connected' && c.status === 'active');
  const kw = charging.reduce((sum, c) => sum + (Number(c.kw) || 0), 0);
  return (
    <dl className="kpis">
      {/* Needs attention first: it is the figure staff act on */}
      <div className={`kpi${attention ? ' kpi-alert' : ''}`}><dt>Homes needing attention</dt><dd className="kpi-value">{attention}</dd></div>
      <div className="kpi"><dt>Chargers online</dt><dd className="kpi-value">{online}<span className="kpi-of"> / {chargers.length}</span></dd></div>
      <div className="kpi kpi-grid"><dt>Charging now</dt><dd className="kpi-value">{charging.length}</dd><dd className="kpi-sub">{fmtKw(kw)} kW total</dd></div>
      <div className="kpi"><dt>Homes</dt><dd className="kpi-value">{homes.length}</dd></div>
    </dl>
  );
}

// The usual home: one charger, shown with its picture, state and latest charge
function OneCharger({ c }) {
  const st = chargerState(c);
  const last = c.lastSession;
  return (
    <a className="home-charger" href={`#/chargers/${encodeURIComponent(c.id)}`}>
      <ChargeFlow state={st} />
      <span className="home-charger-text">
        <StateMark state={st} />
        <span className="chip-detail">
          {st.key === 'charging' ? <span className="meter">{st.detail}</span> : st.detail}
          {last && st.key !== 'charging' && <span className="quiet">{st.detail ? '. ' : ''}Last charge {fmtAgo(last.startedAt)}, {fmtKwh(last.energyKwh)} kWh</span>}
        </span>
        <span className="tiny mono">{c.id}</span>
      </span>
    </a>
  );
}

function HomeRow({ home }) {
  const problems = [];
  const faults = home.chargers.filter(c => c.connectionState === 'connected' && c.status === 'fault');
  const offline = home.chargers.filter(c => c.connectionState !== 'connected');
  if (faults.length) problems.push(`${faults.length} charger${faults.length > 1 ? 's' : ''} with a fault`);
  if (offline.length) problems.push(`${offline.length} charger${offline.length > 1 ? 's' : ''} offline`);

  return (
    <li className="home-row">
      <div className="home-row-head">
        <a className="home-name" href={`#/homes/${home.id}`}>{home.name}</a>
        {home.address && <span className="quiet">{home.address}</span>}
        {home.stationCode && <span className="tiny mono">{home.stationCode}</span>}
      </div>
      {problems.length > 0 && <p className="home-problems">{problems.join(' · ')}</p>}
      {home.chargers.length === 0 ? (
        <p className="quiet">No charger added yet.</p>
      ) : home.chargers.length === 1 ? (
        <OneCharger c={home.chargers[0]} />
      ) : (
        <ul className="charger-strip">
          {home.chargers.map(c => {
            const st = chargerState(c);
            const last = c.lastSession;
            return (
              <li key={c.id}>
                <a className="charger-chip" href={`#/chargers/${encodeURIComponent(c.id)}`}>
                  <span className="chip-name mono">{c.id}</span>
                  <StateMark state={st} />
                  <span className="chip-detail">
                    {st.key === 'charging' ? <span className="meter">{st.detail}</span> : st.detail}
                    {last && st.key !== 'charging' && <span className="quiet"> Last charge {fmtAgo(last.startedAt)}, {fmtKwh(last.energyKwh)} kWh</span>}
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

export default function Fleet({ user }) {
  useTick();
  const fleet = useResource(() => api('/fleet'), []);
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState('');

  useLiveEvent('charger', c => fleet.setData(d => d && {
    ...d,
    homes: d.homes.map(h => (h.id !== c.homeId ? h : {
      ...h, chargers: h.chargers.some(x => x.id === c.id) ? h.chargers.map(x => (x.id === c.id ? { ...x, ...c } : x)) : [...h.chargers, c],
    })),
  }));

  // A driver with one home goes straight to it
  useEffect(() => {
    if (user.role === 'driver' && fleet.data?.homes.length === 1) window.location.replace(`#/homes/${fleet.data.homes[0].id}`);
  }, [user.role, fleet.data]);

  if (fleet.error && !fleet.data) return <ErrorBox error={fleet.error} retry={fleet.reload} />;
  if (!fleet.data) return <Loading what="homes" />;

  const q = filter.trim().toLowerCase();
  const homes = fleet.data.homes.filter(h => !q || h.name.toLowerCase().includes(q) || h.address.toLowerCase().includes(q)
    || h.chargers.some(c => c.id.toLowerCase().includes(q)));
  const attention = homes.filter(h => h.chargers.length && needsAttention(h));
  const unset = homes.filter(h => !h.chargers.length);
  const fine = homes.filter(h => h.chargers.length && !needsAttention(h));
  const total = fleet.data.homes.length;

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>{user.role === 'driver' ? 'My homes' : 'Homes'}</h1>
          {total > 0 && <p className="quiet">{total} home{total === 1 ? '' : 's'}{user.role !== 'driver' && `, ${attention.length} need${attention.length === 1 ? 's' : ''} attention`}</p>}
        </div>
        <div className="page-tools">
          {total > 6 && (
            <input className="search" type="search" placeholder="Find a home or charger" aria-label="Find a home or charger" value={filter} onChange={e => setFilter(e.target.value)} />
          )}
          {can(user, 'homes.manage') && <button className="btn btn-primary" onClick={() => setAdding(true)}>Add home</button>}
        </div>
      </div>

      {user.role !== 'driver' && <Summary homes={fleet.data.homes} attention={fleet.data.homes.filter(h => h.chargers.length && needsAttention(h)).length} />}

      {can(user, 'chargers.manage') && <PendingChargers homes={fleet.data.homes} onApproved={() => fleet.reload()} />}

      {total === 0 && (
        user.role === 'driver'
          ? <Empty title="Your account is not linked to a home yet">Ask the operator to link your account to your home.</Empty>
          : <Empty title="No homes yet">{can(user, 'homes.manage') ? 'Add the first home, then add its charger.' : 'No home is assigned to your account yet.'}</Empty>
      )}
      {total > 0 && homes.length === 0 && <Empty title={`Nothing matches "${filter}"`} />}

      {attention.length > 0 && (
        <section aria-labelledby="h-attn">
          <h2 id="h-attn" className="section-title section-alert">Needs attention</h2>
          <ul className="home-list">{attention.map(h => <HomeRow key={h.id} home={h} />)}</ul>
        </section>
      )}
      {unset.length > 0 && (
        <section aria-labelledby="h-unset">
          <h2 id="h-unset" className="section-title">Not set up yet</h2>
          <ul className="home-list">{unset.map(h => <HomeRow key={h.id} home={h} />)}</ul>
        </section>
      )}
      {fine.length > 0 && (
        <section aria-labelledby="h-fine">
          <h2 id="h-fine" className="section-title">{attention.length || unset.length ? 'Working' : 'All homes'}</h2>
          <ul className="home-list">{fine.map(h => <HomeRow key={h.id} home={h} />)}</ul>
        </section>
      )}

      <HomeForm open={adding} onClose={() => setAdding(false)} onSaved={h => { setAdding(false); window.location.hash = `#/homes/${h.id}`; }} />
    </div>
  );
}
