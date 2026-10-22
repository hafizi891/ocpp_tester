'use strict';

// The command set the Charger Setup and EV Charging apps send to a site
// (POST /api/sites/:serial/commands). Names, arguments, access levels and messages match
// ble_wifi/ocpp_bridge.py, so the apps behave the same online as over Bluetooth.
// ocpp.*, cpms.* and driver.* run here, where the charger connections are;
// pi.*, wifi.* and load.* are forwarded to the home's Pi over MQTT.

const sessionsDb     = require('../db/sessions');
const tagsDb         = require('../db/tags');
const homesDb        = require('../db/homes');
const { buildList }  = require('../ocpp/cardSync');
const profilesDb     = require('../db/profiles');
const reservationsDb = require('../db/reservations');
const ocppDb         = require('../db/ocpp');
const { audit }      = require('../db/misc');
const P              = require('../ocpp/profiles');
const L              = require('../ocpp/limits');
const { FIELDS: SOLAR_FIELDS } = require('../ocpp/solar');
const { can, piRole } = require('../auth/permissions');

class CommandError extends Error {}

// Each command needs one permission (auth/permissions.js)
const COMMANDS = {};
function command(name, permission, fn, { confirm = false } = {}) { COMMANDS[name] = { fn, permission, confirm }; }

const REFUSED = { Rejected: 'refused the request', NotSupported: 'does not support this', NotImplemented: 'does not support this' };
const PROFILE_FAIL = { Rejected: 'rejected the charging limit', NotSupported: 'does not support charging limits' };
const TRIGGERABLE = ['StatusNotification', 'BootNotification', 'Heartbeat', 'MeterValues'];
const ACTIONS = ['RemoteStartTransaction', 'RemoteStopTransaction', 'Reset', 'UnlockConnector', 'ChangeAvailability',
  'ChangeConfiguration', 'GetConfiguration', 'ClearCache', 'DataTransfer', 'TriggerMessage', 'GetDiagnostics',
  'UpdateFirmware', 'GetLocalListVersion', 'SendLocalList', 'ReserveNow', 'CancelReservation',
  'SetChargingProfile', 'ClearChargingProfile', 'GetCompositeSchedule'];
const TAG_STATUSES = ['Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx'];
const URL_SCHEMES = /^(https?|ftps?):\/\//;
const DEFAULT_ID_TAG = 'GUEST';

// ------------------------------------------------------------- helpers

function intArg(req, name, dflt) {
  const v = req[name] ?? dflt;
  if (!Number.isInteger(v)) throw new CommandError(`${name} must be an integer`);
  return v;
}
function numArg(req, name) {
  const v = req[name];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new CommandError(`${name} must be a number`);
  return v;
}
const cpArg = req => String(req.charge_point ?? '').trim();

function find(ctx, id) {
  const points = ctx.hub.list([ctx.home.id]);
  if (!id) {
    if (points.length === 1) return points[0];
    throw new CommandError(points.length ? 'say which charge point (more than one is known)' : 'no charge point has been added to this home yet');
  }
  const p = points.find(x => x.id === id);
  if (!p) throw new CommandError(`unknown charge point '${id}'`);
  return p;
}

async function send(ctx, id, action, payload) {
  const point = find(ctx, id);
  if (point.connectionState !== 'connected') {
    throw new CommandError(`${point.id} is offline, so nothing was sent (it would otherwise run whenever the charger reconnects)`);
  }
  try {
    const { reply } = await ctx.hub.request(point.id, action, payload, { requestedBy: ctx.user.username });
    return { cp: point.id, reply: reply || {} };
  } catch (err) {
    throw new CommandError(err.message);
  }
}

function expect(result, ok, failures) {
  const status = String(result.reply.status ?? '');
  if (ok[status] !== undefined) return ok[status].replace('{cp}', result.cp);
  throw new CommandError(`${result.cp} ${failures[status] || `answered ${status || 'with no status'}`}`);
}

const activeSession = (ctx, chargerId) => {
  const list = ctx.hub.activeSessions(chargerId);
  return list.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0] || null;
};

const iso = t => (t ? new Date(t).toISOString() : null);

// ------------------------------------------------------------- read

command('ocpp.overview', 'chargers.view', async ctx => {
  const points = ctx.hub.list([ctx.home.id]);
  const charge_points = points.map(p => {
    const s = activeSession(ctx, p.id);
    return {
      id: p.id, identity: p.id, station: p.name, connection: p.connectionState, status: p.status, kw: p.kw,
      max_kw: p.maxKw, last_seen: p.lastSeen, last_boot: p.lastBoot, pending_commands: p.pendingCommands,
      session: s && { transaction_id: s.transactionId, connector: s.connectorId, id_tag: s.idTag, started_at: iso(s.startedAt), energy_kwh: s.energyKwh },
    };
  });
  const n = charge_points.length;
  return [`${n} charge point${n === 1 ? '' : 's'}`, {
    cpms: 'running', cpms_url: ctx.publicUrl, connect_url: `${ctx.ocppUrl}/<charger-id>`, charge_points,
  }];
});

command('ocpp.sessions', 'chargers.view', async (ctx, req) => {
  const limit = Math.max(1, Math.min(50, intArg(req, 'limit', 10)));
  const chargerId = cpArg(req) ? find(ctx, cpArg(req)).id : undefined;
  const rows = await sessionsDb.list({ homeIds: [ctx.home.id], chargerId, limit });
  return ['', { sessions: rows.map(r => ({
    id: r.id, chargerId: r.chargerId, startedAt: iso(r.startedAt), energyKwh: r.energyKwh, amount: r.amount, status: r.status,
    transactionId: r.transactionId, idTag: r.idTag, connectorId: r.connectorId, stopReason: r.stopReason,
  })) }];
});

// The last meter reading, per phase (ocpp/meter.js); the Pi answers the same over Bluetooth
command('ocpp.meter', 'chargers.view', async (ctx, req) => {
  const id = find(ctx, cpArg(req)).id;
  const reading = ctx.hub.get(id)?.meter || null;
  return [reading ? '' : 'no reading yet', { charge_point: id, reading }];
});

command('ocpp.messages', 'chargers.view', async (ctx, req) => {
  const limit = Math.max(1, Math.min(50, intArg(req, 'limit', 30)));
  const ids = cpArg(req) ? [find(ctx, cpArg(req)).id] : ctx.hub.list([ctx.home.id]).map(p => p.id);
  const rows = ids.length ? await ocppDb.listMessages(ids, limit) : [];
  return ['', { messages: rows.map(r => ({
    ts: iso(r.ts), charge_point: r.chargePointId, direction: r.direction, action: r.action,
    payload: JSON.stringify(r.payload).slice(0, 240),
  })) }];
});

command('ocpp.get_config', 'chargers.view', async (ctx, req) => {
  const keys = req.keys || [];
  if (!Array.isArray(keys) || !keys.every(k => typeof k === 'string')) throw new CommandError('keys must be a list of names');
  const r = await send(ctx, cpArg(req), 'GetConfiguration', keys.length ? { key: keys } : {});
  const data = {
    charge_point: r.cp,
    keys: (r.reply.configurationKey || []).map(k => ({ key: k.key, value: k.value, readonly: Boolean(k.readonly) })),
    unknown: r.reply.unknownKey || [],
  };
  return [`${data.keys.length} settings`, data];
});

command('ocpp.trigger', 'chargers.view', async (ctx, req) => {
  const message = String(req.message ?? 'StatusNotification');
  if (!TRIGGERABLE.includes(message)) throw new CommandError(`message must be one of ${TRIGGERABLE.join(', ')}`);
  const r = await send(ctx, cpArg(req), 'TriggerMessage', { requestedMessage: message });
  return [expect(r, { Accepted: `{cp} will send its ${message} now` }, REFUSED), null];
});

// ------------------------------------------------------------- control

async function start(ctx, id, connector, idTag) {
  const r = await send(ctx, id, 'RemoteStartTransaction', { connectorId: connector, idTag: idTag || DEFAULT_ID_TAG });
  return expect(r, { Accepted: `{cp} accepted the start on connector ${connector}. Charging begins once a car is plugged in.` },
    { Rejected: 'refused to start (is a car plugged in and the connector free?)' });
}

async function stop(ctx, id) {
  const point = find(ctx, id);
  const s = activeSession(ctx, point.id);
  if (!s) throw new CommandError(`${point.id} has no active charging session`);
  const r = await send(ctx, point.id, 'RemoteStopTransaction', { transactionId: s.transactionId });
  return expect(r, { Accepted: '{cp} is stopping the session' }, REFUSED);
}

command('ocpp.start', 'chargers.control', async (ctx, req) => [await start(ctx, cpArg(req), intArg(req, 'connector', 1), String(req.id_tag ?? '').trim()), null]);
command('ocpp.stop', 'chargers.control', async (ctx, req) => [await stop(ctx, cpArg(req)), null]);

command('ocpp.unlock', 'chargers.maintain', async (ctx, req) => {
  const connector = intArg(req, 'connector', 1);
  const r = await send(ctx, cpArg(req), 'UnlockConnector', { connectorId: connector });
  return [expect(r, { Unlocked: `{cp} unlocked connector ${connector}` },
    { UnlockFailed: 'could not unlock the connector', NotSupported: 'has no connector lock' }), null];
});

command('ocpp.availability', 'chargers.maintain', async (ctx, req) => {
  if (typeof req.available !== 'boolean') throw new CommandError('available must be true or false');
  const word = req.available ? 'available' : 'out of service';
  const r = await send(ctx, cpArg(req), 'ChangeAvailability', { connectorId: intArg(req, 'connector', 0), type: req.available ? 'Operative' : 'Inoperative' });
  return [expect(r, { Accepted: `{cp} is now ${word}`, Scheduled: `{cp} will be ${word} when the current session ends` }, REFUSED), null];
});

command('ocpp.set_config', 'chargers.maintain', async (ctx, req) => {
  const key = String(req.key ?? '').trim();
  if (!key) throw new CommandError('key is required');
  const r = await send(ctx, cpArg(req), 'ChangeConfiguration', { key, value: String(req.value ?? '') });
  return [expect(r, { Accepted: `{cp} saved ${key}`, RebootRequired: `{cp} saved ${key}; it applies after a restart` },
    { Rejected: `rejected the value for ${key}`, NotSupported: `does not know the key ${key}` }), null];
});

command('ocpp.reset', 'chargers.maintain', async (ctx, req) => {
  const kind = String(req.type ?? 'Soft');
  if (!['Soft', 'Hard'].includes(kind)) throw new CommandError("type must be 'Soft' or 'Hard'");
  const r = await send(ctx, cpArg(req), 'Reset', { type: kind });
  return [expect(r, { Accepted: `{cp} is restarting (${kind.toLowerCase()}). It reconnects in a minute or two.` }, REFUSED), null];
}, { confirm: true });

// ------------------------------------------------------------- charging limits

command('ocpp.schedule', 'chargers.view', async (ctx, req) => {
  const duration = Math.max(60, Math.min(86400, intArg(req, 'duration', 3600)));
  const r = await send(ctx, cpArg(req), 'GetCompositeSchedule', { connectorId: intArg(req, 'connector', 1), duration, chargingRateUnit: 'W' });
  if (r.reply.status !== 'Accepted') return ['no limit', { charge_point: r.cp, limited: false, status: r.reply.status }];
  const sched = r.reply.chargingSchedule || {};
  const periods = sched.chargingSchedulePeriod || [];
  return [periods.length ? 'limit active' : 'no limit', {
    charge_point: r.cp, limited: periods.length > 0, unit: sched.chargingRateUnit || 'W', start: r.reply.scheduleStart,
    periods: periods.slice(0, 24).map(p => ({ start_s: p.startPeriod, limit: p.limit, phases: p.numberPhases })),
  }];
});

// The limit goes in amps per phase, both for new sessions (TxDefaultProfile) and for the session
// running now (TxProfile), which a TxDefaultProfile does not reach (ocpp/profiles.js).
// The phases come from the charger's last meter reading when it shows them, else from the app.
command('ocpp.set_limit', 'chargers.control', async (ctx, req) => {
  const point = find(ctx, cpArg(req));
  const kw = numArg(req, 'kw');
  const phases = P.phasesFromMeter(ctx.hub.get(point.id)?.meter) || intArg(req, 'phases', 3);
  if (!(kw > 0 && kw <= 350)) throw new CommandError('kW must be between 0 and 350');
  if (![1, 3].includes(phases)) throw new CommandError('phases must be 1 or 3');
  const min = P.minKw(phases);
  if (P.ampsFor(kw, phases) < P.MIN_AMPS) {
    throw new CommandError(`${point.id} is ${phases}-phase, so the lowest limit is ${min} kW (${P.MIN_AMPS} A per phase); `
      + 'set at least that, or stop charging instead');
  }
  const amps = P.ampsFor(kw, phases);
  const { running } = await sendLimit(ctx, point.id, P.limitPayload(kw, phases));
  return [`${point.id} now limits charging to ${kw} kW (${amps} A per phase, ${phases}-phase).${L.runningText(running)}`,
    { kw, amps, phases, session: running }];
});

// A limit for new sessions and for the session charging now (ocpp/limits.js), as a command answer
async function sendLimit(ctx, chargerId, payload) {
  const point = find(ctx, chargerId);
  if (point.connectionState !== 'connected') {
    throw new CommandError(`${point.id} is offline, so nothing was sent (it would otherwise run whenever the charger reconnects)`);
  }
  let result;
  try {
    result = await L.applyLimit(ctx.hub, point.id, payload, { requestedBy: ctx.user.username });
  } catch (err) {
    throw new CommandError(err.message);
  }
  expect({ cp: point.id, reply: { status: result.status } }, { Accepted: '' }, PROFILE_FAIL);
  return result;
}

command('ocpp.set_max_current', 'chargers.control', async (ctx, req) => {
  const amps = numArg(req, 'amps'), phases = intArg(req, 'phases', 3);
  if (!(amps >= 6 && amps <= 80)) throw new CommandError('amps must be between 6 and 80');
  if (![1, 3].includes(phases)) throw new CommandError('phases must be 1 or 3');
  const r = await send(ctx, cpArg(req), 'SetChargingProfile', P.maxCurrentPayload(amps, phases));
  return [expect(r, { Accepted: `{cp} maximum set to ${amps} A (${phases}-phase)` }, PROFILE_FAIL), null];
});

command('ocpp.clear_limit', 'chargers.control', async (ctx, req) => {
  const payloads = { session: { id: P.SESSION_PROFILE_ID }, max: { chargingProfilePurpose: 'ChargePointMaxProfile' }, all: {} };
  const names = { session: 'session limit', max: 'maximum', all: 'charging limits' };
  const which = String(req.which ?? 'session');
  if (!payloads[which]) throw new CommandError("which must be 'session', 'max' or 'all'");
  const r = await send(ctx, cpArg(req), 'ClearChargingProfile', payloads[which]);
  // The session limit also sits on the running session (ocpp.set_limit); clear that one too
  if (which === 'session') {
    const t = await send(ctx, r.cp, 'ClearChargingProfile', { id: P.SESSION_TX_PROFILE_ID });
    if (t.reply.status === 'Accepted') return [`${r.cp} cleared its session limit`, null];
  }
  return [expect(r, { Accepted: `{cp} cleared its ${names[which]}` }, { Unknown: `had no ${names[which]} to clear` }), null];
});

// ------------------------------------------------------------- reservations

async function reservations(ctx, id = '') {
  const chargerId = id ? find(ctx, id).id : null;
  const rows = await reservationsDb.active({ homeIds: [ctx.home.id], chargerId });
  return rows.map(r => ({ reservation_id: r.reservationId, charge_point: r.chargerId, connector: r.connectorId, id_tag: r.idTag, expires: iso(r.expiryDate) }));
}

async function reserve(ctx, id, connector, idTag, minutes) {
  if (!idTag) throw new CommandError('id_tag is required: the card that may use the reservation');
  if (!(minutes >= 1 && minutes <= 1440)) throw new CommandError('minutes must be between 1 and 1440');
  const reservationId = await reservationsDb.nextId();
  const expiryDate = new Date(Date.now() + minutes * 60e3).toISOString().replace(/\.\d+Z$/, 'Z');
  const r = await send(ctx, id, 'ReserveNow', { connectorId: connector, expiryDate, idTag, reservationId });
  return expect(r, { Accepted: `{cp} reserved connector ${connector} for ${idTag} for ${minutes} min (reservation ${reservationId})` },
    { Occupied: 'is in use, so it cannot be reserved', Faulted: 'is faulted', Unavailable: 'is out of service', Rejected: 'does not accept reservations' });
}

async function cancelReservation(ctx, id, reservationId) {
  const r = await send(ctx, id, 'CancelReservation', { reservationId });
  return expect(r, { Accepted: `{cp} cancelled reservation ${reservationId}` }, { Rejected: `has no reservation ${reservationId}` });
}

command('ocpp.reservations', 'chargers.view', async (ctx, req) => ['', { reservations: await reservations(ctx, cpArg(req)) }]);
command('ocpp.reserve', 'chargers.control', async (ctx, req) => [await reserve(ctx, cpArg(req), intArg(req, 'connector', 1), String(req.id_tag ?? '').trim(), intArg(req, 'minutes', 30)), null]);
command('ocpp.cancel_reservation', 'chargers.control', async (ctx, req) => [await cancelReservation(ctx, cpArg(req), intArg(req, 'reservation_id', 0)), null]);

// ------------------------------------------------------------- maintenance

command('ocpp.update_firmware', 'chargers.maintain', async (ctx, req) => {
  const location = String(req.location ?? '').trim();
  if (!URL_SCHEMES.test(location)) throw new CommandError('location must be an http(s) or ftp(s) URL of the firmware file');
  const r = await send(ctx, cpArg(req), 'UpdateFirmware', { location, retrieveDate: new Date().toISOString(), retries: intArg(req, 'retries', 3) });
  return [`${r.cp} is downloading the firmware. Progress appears in the OCPP log (FirmwareStatusNotification).`, null];
}, { confirm: true });

command('ocpp.get_diagnostics', 'chargers.maintain', async (ctx, req) => {
  const location = String(req.location ?? '').trim();
  if (!URL_SCHEMES.test(location)) throw new CommandError('location must be an http(s) or ftp(s) URL to upload to');
  const r = await send(ctx, cpArg(req), 'GetDiagnostics', { location, retries: 3 });
  if (!r.reply.fileName) throw new CommandError(`${r.cp} has no diagnostics to upload`);
  return [`${r.cp} is uploading ${r.reply.fileName}`, null];
});

async function localListVersion(ctx, id) {
  const r = await send(ctx, id, 'GetLocalListVersion', {});
  const version = r.reply.listVersion;
  if (version == null) throw new CommandError(`${r.cp} did not report a list version`);
  const text = version === -1 ? 'does not support a local list' : version === 0 ? 'has an empty local list' : `has local list version ${version}`;
  return [`${r.cp} ${text}`, { version }];
}

command('ocpp.local_list_version', 'chargers.view', async (ctx, req) => localListVersion(ctx, cpArg(req)));

// The same list the automatic card sync sends (ocpp/cardSync.js): listed cards and homeowners'
// own cards. Normally not needed; this sends it now, even if the charger reports the same version.
command('ocpp.send_local_list', 'chargers.maintain', async (ctx, req) => {
  const point = find(ctx, cpArg(req));
  if (point.connectionState !== 'connected') throw new CommandError(`${point.id} is offline, so nothing was sent`);
  let result;
  try {
    result = await ctx.cardSync.syncCharger(point.id, { force: true });
  } catch (err) {
    throw new CommandError(err.message);
  }
  if (result === 'unsupported') throw new CommandError(`${point.id} does not support a local list`);
  if (result !== 'sent') throw new CommandError(`${point.id} ${result}`);
  const count = (await buildList(ctx.home.id)).length;
  return [`${point.id} now has ${count} card${count === 1 ? '' : 's'} in its local list (version ${await homesDb.cardListVersion(ctx.home.id)})`, null];
}, { confirm: true });

command('ocpp.clear_cache', 'chargers.maintain', async (ctx, req) => {
  const r = await send(ctx, cpArg(req), 'ClearCache', {});
  return [expect(r, { Accepted: '{cp} cleared its authorization cache' }, REFUSED), null];
});

command('ocpp.data_transfer', 'chargers.maintain', async (ctx, req) => {
  const vendorId = String(req.vendor_id ?? '').trim();
  const messageId = String(req.message_id ?? '').trim();
  if (!vendorId) throw new CommandError('vendor_id is required');
  const payload = { vendorId, ...(messageId ? { messageId } : {}), ...(req.data ? { data: String(req.data) } : {}) };
  const r = await send(ctx, cpArg(req), 'DataTransfer', payload);
  return [expect(r, { Accepted: '{cp} accepted the data transfer' }, {
    Rejected: 'rejected the data transfer', UnknownVendorId: `does not know vendor ${vendorId}`, UnknownMessageId: `does not know message ${messageId}`,
  }), { data: r.reply.data }];
});

command('ocpp.command', 'chargers.maintain', async (ctx, req) => {
  const action = String(req.action ?? '');
  if (!ACTIONS.includes(action)) throw new CommandError(`unknown action '${action}'`);
  if (!req.payload || typeof req.payload !== 'object' || Array.isArray(req.payload)) throw new CommandError('payload must be a JSON object');
  const r = await send(ctx, cpArg(req), action, req.payload);
  return [`${r.cp} answered ${action}`, { reply: r.reply }];
}, { confirm: true });

command('ocpp.force_close', 'sessions.fix', async (ctx, req) => {
  const s = await sessionsDb.get(Number(req.session_id));
  if (!s || s.homeId !== ctx.home.id) throw new CommandError(`unknown session ${req.session_id}`);
  try { await ctx.hub.forceClose(s.id); } catch (err) { throw new CommandError(err.message); }
  return [`Session ${s.id} marked as completed in SolGrid (nothing was sent to the charger)`, null];
}, { confirm: true });

// ------------------------------------------------------------- CPMS data

command('cpms.summary', 'chargers.view', async ctx => {
  const midnight = new Date(P.localMidnightIso(ctx.home.timezone));
  const t = await sessionsDb.totals([ctx.home.id], midnight);
  return ['', {
    active_sessions: t.active, energy_kwh_today: +t.kwh_since.toFixed(1), revenue_today: +t.amount_since.toFixed(2),
    energy_kwh_all_time: +t.kwh_all.toFixed(1), revenue_all_time: +t.amount_all.toFixed(2),
  }];
});

command('cpms.tags', 'chargers.view', async (ctx, req) => {
  const rows = await tagsDb.list(ctx.home.id);
  return [`${rows.length} cards`, { total: rows.length, tags: rows.slice(0, intArg(req, 'limit', 200)).map(t => ({
    idTag: t.idTag, status: t.status, expiryDate: iso(t.expiryDate), parentIdTag: t.parentIdTag, note: t.note,
  })) }];
});

command('cpms.tag_save', 'cards.manage', async (ctx, req) => {
  const idTag = String(req.id_tag ?? '').trim();
  const status = String(req.status ?? 'Accepted');
  if (!idTag || idTag.length > 20) throw new CommandError('card ID must be 1-20 characters (OCPP limit)');
  if (!TAG_STATUSES.includes(status)) throw new CommandError(`status must be one of ${TAG_STATUSES.join(', ')}`);
  await tagsDb.upsert(ctx.home.id, { idTag, status, expiryDate: req.expiry_date || null, parentIdTag: req.parent_id_tag || null, note: req.note || '' });
  await ctx.cardSync?.homeChanged(ctx.home.id);
  return [`Card ${idTag} saved (${status})`, null];
});

command('cpms.tag_delete', 'cards.manage', async (ctx, req) => {
  const idTag = String(req.id_tag ?? '').trim();
  await tagsDb.remove(ctx.home.id, idTag);
  await ctx.cardSync?.homeChanged(ctx.home.id);
  return [`Card ${idTag} removed`, null];
});

command('cpms.car_profiles', 'chargers.view', async ctx => ['', { profiles: await profilesDb.listCar(ctx.home.id) }]);

function carProfileBody(profile) {
  const name = String(profile.name ?? '').trim();
  const maxKw = Number(profile.maxKw);
  if (!name) throw new CommandError('name is required');
  if (!(maxKw > 0 && maxKw <= 350)) throw new CommandError('maxKw must be between 0 and 350');
  const schedule = profile.schedule || { type: 'always' };
  if (typeof schedule !== 'object' || !['always', 'daily', 'once'].includes(schedule.type)) {
    throw new CommandError("schedule type must be 'always', 'daily' or 'once'");
  }
  return { name, maxKw, phases: profile.phases === 1 ? 1 : 3, color: profile.color || null, schedule };
}

command('cpms.car_profile_save', 'profiles.manage', async (ctx, req) => {
  if (!req.profile || typeof req.profile !== 'object') throw new CommandError('profile must be an object');
  const body = carProfileBody(req.profile);
  if (req.profile.id) {
    const existing = await profilesDb.getCar(Number(req.profile.id));
    if (!existing || existing.homeId !== ctx.home.id) throw new CommandError(`unknown car profile ${req.profile.id}`);
    await profilesDb.updateCar(existing.id, body);
  } else {
    await profilesDb.insertCar(ctx.home.id, body);
  }
  return [`Car profile "${body.name}" saved`, null];
});

command('cpms.car_profile_delete', 'profiles.manage', async (ctx, req) => {
  const p = await profilesDb.getCar(Number(req.id));
  if (p && p.homeId === ctx.home.id) await profilesDb.deleteCar(p.id);
  return ['Car profile deleted', null];
});

command('cpms.car_profile_apply', 'profiles.apply', async (ctx, req) => {
  const profile = await profilesDb.getCar(Number(req.id));
  if (!profile || profile.homeId !== ctx.home.id) throw new CommandError(`unknown car profile ${req.id}`);
  const problem = P.carProfileProblem(profile);
  if (problem) throw new CommandError(problem);
  const point = find(ctx, cpArg(req));
  const { running } = await sendLimit(ctx, point.id, P.carProfilePayload(profile, ctx.home.timezone));
  return [`${point.id} now uses car profile "${profile.name}" (${profile.maxKw} kW).${L.runningText(running)}`, { session: running }];
});

command('cpms.solar', 'chargers.view', async ctx => ['', ctx.solar.get(ctx.home.id)]);

command('cpms.solar_set', 'solar.manage', async (ctx, req) => {
  if (!req.config || typeof req.config !== 'object') throw new CommandError('config must be an object');
  const changes = Object.fromEntries(Object.entries(req.config).filter(([k]) => SOLAR_FIELDS.includes(k)));
  if (!Object.keys(changes).length) throw new CommandError(`nothing to change; fields: ${SOLAR_FIELDS.join(', ')}`);
  try { await ctx.solar.update(ctx.home.id, changes); } catch (err) { throw new CommandError(err.message); }
  return ['Solar settings saved', null];
});

command('cpms.solar_manual', 'solar.manage', async (ctx, req) => {
  const kw = numArg(req, 'kw');
  try { await ctx.solar.setManual(ctx.home.id, kw); } catch (err) { throw new CommandError(err.message); }
  return [`Solar output set to ${kw} kW`, null];
});

command('cpms.solar_clear', 'solar.manage', async ctx => {
  await ctx.solar.clear(ctx.home.id);
  return ['Solar limit cleared and solar control turned off', null];
});

// The server keeps an audit log instead of a process log file
command('cpms.server_log', 'chargers.view', async (ctx, req) => {
  const lines = Math.max(10, Math.min(150, intArg(req, 'lines', 60)));
  const { auditList } = require('../db/misc');
  const rows = await auditList({ homeIds: [ctx.home.id], limit: lines });
  return ['', { out: rows.reverse().map(r => `${iso(r.ts)} ${r.actor} ${r.action} ${JSON.stringify(r.detail)}`.slice(0, 200)), err: [] }];
});

// ------------------------------------------------------------- drivers
// A driver acts only with the card on their account, never one the phone sends.

function requireTag(ctx) {
  if (!ctx.user.idTag) throw new CommandError('no charging card on your account yet: add the card that came with your charger in the EV Charging app, Account tab');
  return ctx.user.idTag;
}

// Works without a card: the homeowner still sees whether the charger is free, busy or offline;
// only their own session and holds need one (has_card tells the app)
command('driver.status', 'charge.own', async ctx => {
  const tag = ctx.user.idTag || null;
  const held = await reservations(ctx);
  const charge_points = ctx.hub.list([ctx.home.id]).map(p => {
    const s = activeSession(ctx, p.id);
    const mine = Boolean(tag) && Boolean(s) && s.idTag === tag;
    const res = held.filter(r => r.charge_point === p.id);
    const myRes = tag ? res.find(r => r.id_tag === tag) : undefined;
    const state = p.connectionState !== 'connected' ? 'offline' : mine ? 'charging_you' : s ? 'busy'
      : p.status === 'fault' ? 'fault' : myRes ? 'reserved_you' : res.length ? 'reserved' : 'available';
    return {
      id: p.id, identity: p.id, name: p.name, state, kw: mine ? p.kw : null,
      session: mine ? { energy_kwh: s.energyKwh, started_at: iso(s.startedAt), connector: s.connectorId } : null,
      reservation: myRes ? { reservation_id: myRes.reservation_id, connector: myRes.connector, expires: myRes.expires } : null,
    };
  });
  return ['', { charge_points, has_card: Boolean(tag) }];
});

command('driver.start', 'charge.own', async (ctx, req) => {
  const tag = requireTag(ctx);
  const point = find(ctx, cpArg(req));
  if (activeSession(ctx, point.id)) throw new CommandError(`${point.id} is already charging another car`);
  return [await start(ctx, point.id, intArg(req, 'connector', 1), tag), null];
});

command('driver.stop', 'charge.own', async (ctx, req) => {
  const tag = requireTag(ctx);
  const point = find(ctx, cpArg(req));
  const s = activeSession(ctx, point.id);
  if (!s) throw new CommandError(`${point.id} has no charging session to stop`);
  if (s.idTag !== tag) throw new CommandError('this session was started with another card, so you cannot stop it');
  return [await stop(ctx, point.id), null];
});

command('driver.history', 'charge.own', async (ctx, req) => {
  const tag = requireTag(ctx);
  const rows = await sessionsDb.list({ homeIds: [ctx.home.id], idTag: tag, limit: Math.max(1, Math.min(50, intArg(req, 'limit', 20))) });
  return ['', { sessions: rows.map(r => ({
    chargerId: r.chargerId, startedAt: iso(r.startedAt), energyKwh: r.energyKwh, amount: r.amount, status: r.status, stopReason: r.stopReason,
  })) }];
});

command('driver.reserve', 'charge.own', async (ctx, req) => {
  const tag = requireTag(ctx);
  const minutes = intArg(req, 'minutes', 30);
  if (!(minutes >= 5 && minutes <= 60)) throw new CommandError('drivers can reserve for 5 to 60 minutes');
  const mine = (await reservations(ctx)).filter(r => r.id_tag === tag);
  if (mine.length) throw new CommandError(`you already hold a reservation on ${mine[0].charge_point}; cancel it first`);
  return [await reserve(ctx, cpArg(req), intArg(req, 'connector', 1), tag, minutes), null];
});

command('driver.cancel_reservation', 'charge.own', async (ctx, req) => {
  const tag = requireTag(ctx);
  const id = intArg(req, 'reservation_id', 0);
  const held = await reservations(ctx, cpArg(req));
  if (!held.some(r => r.reservation_id === id && r.id_tag === tag)) throw new CommandError('that reservation is not yours, or it has already ended');
  return [await cancelReservation(ctx, cpArg(req), id), null];
});

// ------------------------------------------------------------- dispatch

const FORWARDED = /^(pi|wifi|load)\./;
// Anyone who sees the chargers may ask why charging is at its speed (the homeowner's Charge tab);
// the Pi itself keeps load.set to technicians
const FORWARDED_TO_VIEWERS = new Set(['load.status']);

// ctx: { user, home, device, hub, solar, remote, publicUrl, ocppUrl }
// Returns { status, body } with the Pi's reply shape { cmd, ok, msg, data }.
async function run(ctx, req) {
  const name = typeof req.cmd === 'string' ? req.cmd : '';
  const result = { cmd: name.slice(0, 40), ok: false, msg: '' };
  if (Number.isInteger(req.id)) result.id = req.id;

  if (FORWARDED.test(name)) {
    if (!ctx.device) return { status: 200, body: { ...result, msg: 'this home has no Pi, so Pi and Wi-Fi commands are not available' } };
    if (!ctx.remote) return { status: 503, body: { error: 'remote link to the Pis is not set up on this server' } };
    // The Pi checks its own access levels; homeowners never reach pi.* or wifi.*
    const needs = FORWARDED_TO_VIEWERS.has(name) ? 'chargers.view' : 'pis.view';
    if (!can(ctx.user, needs)) return { status: 200, body: { ...result, msg: `your account is not allowed to use ${name}` } };
    const caller = { user: ctx.user.username, role: piRole(ctx.user.role), id_tag: ctx.user.idTag || '' };
    return ctx.remote.command(ctx.device.serial, caller, req);
  }

  let data = null;
  try {
    const entry = COMMANDS[name];
    if (!entry) throw new CommandError(`unknown cmd '${name}'`);
    if (!can(ctx.user, entry.permission)) throw new CommandError(`your account is not allowed to use ${name}`);
    if (entry.confirm && req.confirm !== true) throw new CommandError(`${name} needs "confirm": true`);
    [result.msg, data] = await entry.fn(ctx, req);
    result.ok = true;
    if (entry.permission !== 'chargers.view' && !['driver.status', 'driver.history'].includes(name)) {
      audit(ctx.user.username, name, { charge_point: req.charge_point || null }, ctx.home.id).catch(() => {});
    }
  } catch (err) {
    if (!(err instanceof CommandError)) {
      console.error(`command ${name} failed:`, err);
      result.msg = 'internal error';
    } else {
      result.msg = String(err.message).slice(0, 200);
    }
  }
  return { status: 200, body: { ...result, data } };
}

module.exports = { run, COMMANDS, CommandError };
