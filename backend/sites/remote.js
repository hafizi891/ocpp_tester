'use strict';

// MQTT link to the Pis (see ble_wifi/mqtt_link.py for the Pi side). Publishes signed command
// envelopes to site/<serial>/cmd over MQTT v5 with a message expiry, and waits for each
// reply on this server's own response topic. Tracks which Pis are online from their
// retained presence messages (the Pi's Last Will).

const crypto = require('crypto');
const EventEmitter = require('events');
const mqtt = require('mqtt');
const signing = require('../auth/signing');

function startRemote({ url, username, password }, log = console.log) {
  const events = new EventEmitter();
  const instance = crypto.randomBytes(6).toString('hex');
  const replyTopic = `cloud/${instance}/reply`;
  const presence = new Map();   // serial -> { online, since, name }
  const waiting = new Map();    // jti -> { resolve, timer }

  const client = mqtt.connect(url, {
    protocolVersion: 5,
    clientId: `cpms-${instance}`,
    username: username || undefined,
    password: password || undefined,
    reconnectPeriod: 2000,
  });
  client.on('connect', () => {
    client.subscribe([replyTopic, 'site/+/presence'], { qos: 1 });
    log(`remote: connected to ${url}`);
  });
  client.on('error', e => log(`remote: MQTT error: ${e.message}`));

  client.on('message', (topic, payload, packet) => {
    if (topic === replyTopic) {
      const jti = packet.properties?.correlationData?.toString();
      const w = waiting.get(jti);
      if (!w) return;
      waiting.delete(jti);
      clearTimeout(w.timer);
      try {
        w.resolve({ status: 200, body: JSON.parse(payload.toString()) });
      } catch {
        w.resolve({ status: 502, body: { error: 'the site sent an unreadable reply' } });
      }
      return;
    }
    const m = /^site\/([^/]+)\/presence$/.exec(topic);
    if (!m) return;
    let p = {};
    try { p = JSON.parse(payload.toString()); } catch { /* treated as offline */ }
    const prev = presence.get(m[1]);
    const online = p.online === true;
    const since = prev && prev.online === online ? prev.since : (p.ts ? new Date(p.ts * 1000) : new Date()).toISOString();
    presence.set(m[1], { online, since, name: p.name || prev?.name || '' });
    if (!prev || prev.online !== online) events.emit('presence', m[1], presence.get(m[1]));
  });

  // caller = { user, role, id_tag }; the Pi enforces the role, the server decides which sites a user may reach
  function command(serial, caller, cmd, { lifetime = 60, wait = 75_000 } = {}) {
    const p = presence.get(serial);
    if (!p || !p.online) return Promise.resolve({ status: 503, body: { error: 'site offline', since: p?.since || null } });
    const jti = crypto.randomBytes(12).toString('hex');
    const now = Math.floor(Date.now() / 1000);
    const body = Buffer.from(JSON.stringify({ v: 1, site: serial, jti, exp: now + lifetime, caller, cmd }));
    const envelope = JSON.stringify({ body: body.toString('base64'), sig: signing.sign(body).toString('base64') });
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        waiting.delete(jti);
        resolve({ status: 504, body: { error: 'the site did not answer in time' } });
      }, wait);
      waiting.set(jti, { resolve, timer });
      client.publish(`site/${serial}/cmd`, envelope, {
        qos: 1,
        properties: { messageExpiryInterval: lifetime, responseTopic: replyTopic, correlationData: Buffer.from(jti) },
      }, err => {
        if (!err) return;
        clearTimeout(timer);
        waiting.delete(jti);
        resolve({ status: 502, body: { error: `could not publish: ${err.message}` } });
      });
    });
  }

  return {
    command,
    on: (...a) => events.on(...a),
    presence: serial => presence.get(serial) || null,
    connected: () => client.connected,
    state: () => (client.connected ? 'connected' : 'connecting'),
    close: () => client.end(true),
  };
}

module.exports = { startRemote };
