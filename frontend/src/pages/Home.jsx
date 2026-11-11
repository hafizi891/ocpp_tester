import { useState } from 'react';
import { api } from '../api';
import { useResource } from '../hooks';
import { ErrorBox, Loading, Tabs } from '../ui';
import { HomeForm } from './HomeForm';
import Chargers from './home/Chargers';
import Sessions from './home/Sessions';
import Energy from './home/Energy';
import Cards from './home/Cards';
import CarProfiles from './home/CarProfiles';
import Load from './home/Load';
import Commissioning from './home/Commissioning';
import JoinCode from './home/JoinCode';
import Activity from './Activity';
import { can } from '../perm';

export default function Home({ id, tab, user }) {
  const home = useResource(() => api(`/homes/${id}`), [id]);
  const [editing, setEditing] = useState(false);
  const staff = user.role !== 'driver';
  const admin = can(user, 'homes.manage');

  if (home.error && !home.data) return <ErrorBox error={home.error} retry={home.reload} />;
  if (!home.data) return <Loading what="home" />;
  const h = home.data;

  const tabs = [
    { key: 'chargers', label: 'Chargers' },
    { key: 'sessions', label: staff ? 'Sessions' : 'My sessions' },
    { key: 'energy', label: 'Energy' },
    ...(staff ? [
      { key: 'cards', label: 'Cards' },
      { key: 'profiles', label: 'Car profiles' },
      ...(can(user, 'load.view') ? [{ key: 'load', label: 'Site limit' }, { key: 'commissioning', label: 'Commissioning' }] : []),
      { key: 'activity', label: 'Activity' },
    ] : []),
  ];
  const current = tabs.some(t => t.key === tab) ? tab : 'chargers';

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          {staff && <a className="crumb" href="#/homes">Homes</a>}
          <h1>{h.name}</h1>
          <p className="quiet">
            {[h.address, h.stationCode && `station ${h.stationCode}`, `RM ${Number(h.tariffPerKwh).toFixed(2)} per kWh`]
              .filter(Boolean).join(' · ')}
          </p>
          {can(user, 'homes.join_code') && <JoinCode home={h} user={user} />}
        </div>
        {admin && <button className="btn" onClick={() => setEditing(true)}>Edit home</button>}
      </div>
      <Tabs tabs={tabs} current={current} base={`#/homes/${h.id}`} />
      <div key={current} className="view-in">
        {current === 'chargers' && <Chargers home={h} user={user} />}
        {current === 'sessions' && <Sessions home={h} user={user} />}
        {current === 'energy' && <Energy home={h} user={user} />}
        {current === 'cards' && <Cards home={h} user={user} />}
        {current === 'profiles' && <CarProfiles home={h} user={user} />}
        {current === 'load' && <Load home={h} user={user} />}
        {current === 'commissioning' && <Commissioning home={h} user={user} />}
        {current === 'activity' && <Activity homeId={h.id} embedded />}
      </div>
      <HomeForm open={editing} home={h} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); home.reload(); }} />
    </div>
  );
}
