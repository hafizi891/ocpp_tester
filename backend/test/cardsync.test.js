'use strict';

// Card list sync: a home's chargers keep their own card list the same as SolGrid's, so a blocked
// card stays blocked and a homeowner's card works while the Pi or the internet is down.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, until, sleep } = require('./helpers');
const { SimCharger } = require('../tools/sim-charger');

let srv, admin, home, other, pwC1, pwC2, pwC3, sim1;

// A charger that keeps its local list like a real one
function withList(sim, { supported = true } = {}) {
  sim.list = { version: 0, cards: new Map() };
  sim.sends = 0;
  sim.answers.GetLocalListVersion = () => ({ listVersion: supported ? sim.list.version : -1 });
  sim.answers.SendLocalList = p => {
    if (!supported) return { status: 'NotSupported' };
    sim.sends++;
    sim.list = { version: p.listVersion, cards: new Map(p.localAuthorizationList.map(e => [e.idTag, e.idTagInfo.status])) };
    return { status: 'Accepted' };
  };
  return sim;
}

const putCard = (idTag, status = 'Accepted', h = home) => srv.api('PUT', `/api/homes/${h.id}/id-tags/${idTag}`, { status }, admin);

test.before(async () => {
  srv = await startServer({ CARD_SYNC_DELAY_S: '1' });
  admin = await srv.login('boss', 'boss-password-123');
  home = (await srv.api('POST', '/api/homes', { name: 'Sync home' }, admin)).data;
  other = (await srv.api('POST', '/api/homes', { name: 'Other home' }, admin)).data;
  pwC1 = (await srv.api('POST', '/api/chargers', { id: 'C1', homeId: home.id }, admin)).data.password;
  pwC2 = (await srv.api('POST', '/api/chargers', { id: 'C2', homeId: home.id }, admin)).data.password;
  pwC3 = (await srv.api('POST', '/api/chargers', { id: 'C3', homeId: other.id }, admin)).data.password;
  sim1 = withList(new SimCharger({ url: srv.ocppUrl, id: 'C1', password: pwC1 }));
  await sim1.connect();
});

test.after(async () => {
  sim1?.ws?.close();
  await srv.stop();
});

test('a charger that connects gets the home\'s card list', async () => {
  await until(() => sim1.list.version >= 1, { timeout: 20000 });
  assert.equal(sim1.list.cards.size, 0);
});

test('a blocked card reaches the charger shortly after; several edits make one send', async () => {
  const before = sim1.sends;
  await putCard('CARD-A');
  await putCard('CARD-B');
  await putCard('CARD-A', 'Blocked');
  await until(() => sim1.list.cards.get('CARD-A') === 'Blocked' && sim1.list.cards.has('CARD-B'), { timeout: 10000 });
  await sleep(1500);
  assert.equal(sim1.sends - before, 1);
  // Removing a card takes it off the charger too
  await srv.api('DELETE', `/api/homes/${home.id}/id-tags/CARD-B`, undefined, admin);
  await until(() => !sim1.list.cards.has('CARD-B'), { timeout: 10000 });
});

test('a homeowner\'s own card is on the list, unless staff blocked it', async () => {
  const r = await srv.api('POST', '/api/users', { username: 'owner1', role: 'driver', homes: [home.id], password: 'owner1-password' }, admin);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const owner = await srv.login('owner1', 'owner1-password');
  assert.equal((await srv.api('POST', '/api/me/card', { idTag: 'OWNER-1' }, owner)).status, 200);
  await until(() => sim1.list.cards.get('OWNER-1') === 'Accepted', { timeout: 10000 });
  await putCard('OWNER-1', 'Blocked');
  await until(() => sim1.list.cards.get('OWNER-1') === 'Blocked', { timeout: 10000 });
  await srv.api('DELETE', `/api/homes/${home.id}/id-tags/OWNER-1`, undefined, admin);
  await until(() => sim1.list.cards.get('OWNER-1') === 'Accepted', { timeout: 10000 });
  // Removing their card from the account takes it off the charger
  await srv.api('POST', '/api/me/card', { idTag: '' }, owner);
  await until(() => !sim1.list.cards.has('OWNER-1'), { timeout: 10000 });
});

test('a charger that was offline gets the newer list when it comes back', async () => {
  const sim2 = withList(new SimCharger({ url: srv.ocppUrl, id: 'C2', password: pwC2 }));
  await putCard('LATE-1', 'Blocked');   // C2 is not connected yet
  await sim2.connect();
  await until(() => sim2.list.cards.get('LATE-1') === 'Blocked', { timeout: 20000 });
  assert.equal(sim2.list.cards.get('CARD-A'), 'Blocked');
  sim2.ws.close();
});

test('only the home\'s own chargers get its cards', async () => {
  const sim3 = withList(new SimCharger({ url: srv.ocppUrl, id: 'C3', password: pwC3 }));
  await sim3.connect();
  await until(() => sim3.list.version >= 1, { timeout: 20000 });
  assert.equal(sim3.list.cards.has('CARD-A'), false);
  await putCard('OTHER-1', 'Accepted', other);
  await until(() => sim3.list.cards.has('OTHER-1'), { timeout: 10000 });
  assert.equal(sim1.list.cards.has('OTHER-1'), false);
  sim3.ws.close();
});

test('the app\'s "Send local list" sends now, even when the charger is up to date', async () => {
  const before = sim1.sends;
  const r = await srv.api('POST', `/api/sites/${home.code}/commands`, { cmd: 'ocpp.send_local_list', charge_point: 'C1', confirm: true }, admin);
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  assert.match(r.data.msg, /C1 now has \d+ cards? in its local list \(version \d+\)/);
  assert.equal(sim1.sends - before, 1);
});

test('a charger without a local list is left alone, and the app says why', async () => {
  sim1.ws.close();
  await sleep(300);
  const plain = withList(new SimCharger({ url: srv.ocppUrl, id: 'C1', password: pwC1 }), { supported: false });
  await plain.connect();
  await sleep(6500);   // the boot check has run
  await putCard('CARD-C');
  await sleep(2500);
  assert.equal(plain.sends, 0);
  assert.ok(plain.received.every(x => x.action !== 'SendLocalList'));
  const r = await srv.api('POST', `/api/sites/${home.code}/commands`, { cmd: 'ocpp.send_local_list', charge_point: 'C1', confirm: true }, admin);
  assert.equal(r.data.ok, false);
  assert.match(r.data.msg, /does not support a local list/);
  sim1 = plain;
});
