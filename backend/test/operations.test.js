'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, until } = require('./helpers');
const { SimCharger } = require('../tools/sim-charger');
const { category } = require('../operations');

let srv, admin, tech, viewer, driver, homeA, homeB, sim;
test.before(async () => {
  srv = await startServer();
  admin = await srv.login('boss', 'boss-password-123');
  homeA = (await srv.api('POST', '/api/homes', { name: 'Operations A' }, admin)).data;
  homeB = (await srv.api('POST', '/api/homes', { name: 'Operations B' }, admin)).data;
  const a = await srv.api('POST', '/api/chargers', { id: 'OPS-A', homeId: homeA.id, maxKw: 22 }, admin);
  await srv.api('POST', '/api/chargers', { id: 'OPS-B', homeId: homeB.id, maxKw: 7.4 }, admin);
  for (const [username, role, homes] of [['ops-tech', 'technician', [homeA.id]], ['ops-other', 'technician', [homeB.id]],
    ['ops-view', 'viewer', []], ['ops-driver', 'driver', [homeA.id]]]) {
    const result = await srv.api('POST', '/api/users', { username, role, homes, password: 'operations-password' }, admin);
    assert.equal(result.status, 201, JSON.stringify(result.data));
  }
  tech = await srv.login('ops-tech', 'operations-password');
  viewer = await srv.login('ops-view', 'operations-password');
  driver = await srv.login('ops-driver', 'operations-password');
  sim = new SimCharger({ url: srv.ocppUrl, id: 'OPS-A', password: a.data.password });
  await sim.connect();
});
test.after(async () => { await sim?.close(); await srv?.stop(); });
const snapshot = token => srv.api('GET', '/api/operations', undefined, token || admin);

test('connector suspension is paused, while a connected idle charger is available', () => {
  const base = { connectionState: 'connected', status: 'active', connectors: { 1: { status: 'SuspendedEVSE' } } };
  assert.equal(category(base), 'paused');
  assert.equal(category({ ...base, connectionState: 'disconnected' }), 'offline');
  assert.equal(category({ ...base, status: 'idle', connectors: { 1: { status: 'Available' } } }), 'available');
});

test('operations counts and incidents include visible chargers without leaking another home', async () => {
  const all = await snapshot();
  assert.equal(all.status, 200, JSON.stringify(all.data));
  assert.equal(all.data.counts.offline, 1);
  assert.equal(all.data.counts.available, 1);
  assert.ok(all.data.alerts.some(a => a.charger_id === 'OPS-B' && a.code === 'offline' && !a.resolved_at));
  const scoped = await snapshot(tech);
  assert.deepEqual(scoped.data.homes.map(h => h.id), [homeA.id]);
  assert.deepEqual(scoped.data.chargers.map(c => c.id), ['OPS-A']);
  assert.ok(scoped.data.alerts.every(a => a.home_id === homeA.id));
  assert.ok(scoped.data.assignees.every(p => p.homes.every(id => id === homeA.id)));
});

test('fresh measured power persists for graphs, and a scoped reader cannot fetch another charger', async () => {
  await sim.startSession();
  await sim.meter(1000, 3600);
  const d = (await snapshot()).data;
  assert.equal(d.power.kw, 3.6);
  assert.equal(d.power.reporting, 1);
  assert.equal(d.totals.active, 1);
  const graph = await srv.api('GET', '/api/operations/power?chargerId=OPS-A&hours=1', undefined, tech);
  assert.equal(graph.status, 200, JSON.stringify(graph.data));
  assert.ok(graph.data.samples.some(s => s.kw === 3.6));
  assert.equal((await srv.api('GET', '/api/operations/power?chargerId=OPS-B', undefined, tech)).status, 404);
  assert.equal((await srv.api('GET', '/api/operations/power?chargerId=OPS-A&hours=999', undefined, tech)).status, 400);
  await snapshot();
  const again = await srv.api('GET', '/api/operations/power?chargerId=OPS-A&hours=1', undefined, tech);
  assert.equal(again.data.samples.length, graph.data.samples.length, 'refresh must not duplicate a meter timestamp');
});

test('an incident can be acknowledged and assigned only by an authorised person in scope', async () => {
  await sim.status(1, 'Faulted', 'GroundFailure');
  const incident = (await snapshot()).data.alerts.find(a => a.charger_id === 'OPS-A' && a.code === 'fault' && !a.resolved_at);
  assert.ok(incident);
  assert.match(incident.message, /GroundFailure/);
  const url = `/api/operations/alerts/${incident.id}`;
  assert.equal((await srv.api('POST', url, { acknowledge: true }, viewer)).status, 403);
  assert.equal((await srv.api('POST', url, { assignedTo: 'ops-other' }, tech)).status, 400);
  assert.equal((await srv.api('POST', url, { assignedTo: 'ops-driver' }, tech)).status, 400);
  const ack = await srv.api('POST', url, { acknowledge: true, assignedTo: 'ops-tech' }, tech);
  assert.equal(ack.status, 200, JSON.stringify(ack.data));
  assert.equal(ack.data.acknowledged_by, 'ops-tech');
  assert.equal(ack.data.assigned_to, 'ops-tech');
  const refreshed = (await snapshot()).data.alerts.find(a => a.id === incident.id);
  assert.equal(refreshed.first_seen, incident.first_seen);
  assert.equal(refreshed.assigned_to, 'ops-tech');
  const other = (await snapshot()).data.alerts.find(a => a.charger_id === 'OPS-B' && !a.resolved_at);
  assert.equal((await srv.api('POST', `/api/operations/alerts/${other.id}`, { acknowledge: true }, tech)).status, 404);
});

test('recovery closes an incident and recurrence starts a fresh unacknowledged occurrence', async () => {
  await sim.status(1, 'Charging');
  let incident = (await snapshot()).data.alerts.find(a => a.charger_id === 'OPS-A' && a.code === 'fault');
  assert.ok(incident.resolved_at);
  assert.equal((await srv.api('POST', `/api/operations/alerts/${incident.id}`, { acknowledge: true }, tech)).status, 409);
  await sim.status(1, 'Faulted', 'GroundFailure');
  incident = (await snapshot()).data.alerts.find(a => a.charger_id === 'OPS-A' && a.code === 'fault');
  assert.equal(incident.resolved_at, null);
  assert.equal(incident.acknowledged_by, null);
  assert.equal(incident.assigned_to, null);
  await sim.status(1, 'Charging');
});

test('homeowner and meter keys cannot open staff operations or read graphs', async () => {
  assert.equal((await snapshot(driver)).status, 403);
  const key = (await srv.api('POST', `/api/homes/${homeA.id}/load/keys`, {}, admin)).data.key;
  assert.equal((await snapshot(key)).status, 403);
  assert.equal((await srv.api('GET', '/api/operations/power?chargerId=OPS-A', undefined, driver)).status, 403);
});

test('load control warnings surface centrally even while the charger stays connected', async () => {
  const result = await srv.api('POST', `/api/homes/${homeA.id}/load`, { enabled: true, siteLimitKw: 40 }, admin);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  await until(async () => (await snapshot()).data.alerts.some(a => a.home_id === homeA.id && a.code === 'meter' && !a.resolved_at));
  const d = (await snapshot()).data;
  assert.equal(d.chargers.find(c => c.id === 'OPS-A').connectionState, 'connected');
  assert.ok(d.alerts.some(a => a.code === 'load:no reading'));
});
