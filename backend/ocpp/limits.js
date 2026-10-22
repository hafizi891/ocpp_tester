'use strict';

// A charging limit goes out twice: as the TxDefaultProfile for sessions that start later, and as a
// TxProfile for each session charging now on that charger, which a TxDefaultProfile does not reach
// (ocpp/profiles.js forSession). Used by the session limit, car profiles and solar.

const { forSession } = require('./profiles');

// Waits for the charger's answers. running: 'none' (no session), 'limited', or 'refused: <status>'
async function applyLimit(hub, chargerId, payload, { requestedBy = '' } = {}) {
  const { reply } = await hub.request(chargerId, 'SetChargingProfile', payload, { requestedBy });
  const status = String(reply?.status ?? '');
  if (status !== 'Accepted') return { status, running: 'none' };
  let running = 'none';
  for (const s of hub.activeSessions(chargerId)) {
    const r = await hub.request(chargerId, 'SetChargingProfile', forSession(payload, s.transactionId, s.connectorId || 1), { requestedBy });
    const st = String(r.reply?.status ?? '');
    running = st === 'Accepted' && !running.startsWith('refused') ? 'limited' : `refused: ${st || 'no answer'}`;
  }
  return { status, running };
}

// For automatic senders (solar): queued without waiting, and not saved for re-sending after a reboot
function pushLimit(hub, chargerId, payload, { requestedBy = '' } = {}) {
  hub.send(chargerId, 'SetChargingProfile', payload, { requestedBy, auto: true });
  for (const s of hub.activeSessions(chargerId)) {
    hub.send(chargerId, 'SetChargingProfile', forSession(payload, s.transactionId, s.connectorId || 1), { requestedBy, auto: true });
  }
}

// The part of a reply message about the session charging now
function runningText(running) {
  if (running === 'limited') return ' The session charging now is limited too, within a few seconds.';
  if (running === 'none') return ' It applies from the next charging session.';
  return ` The session charging now refused it (${running.replace(/^refused: /, '')}), so it applies from the next session.`;
}

module.exports = { applyLimit, pushLimit, runningText };
