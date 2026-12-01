'use strict';

// OCPP command and message history

const { pool } = require('./pool');

function rowToCommand(r) {
  return {
    id:            r.id,
    ocppMessageId: r.ocpp_message_id,
    chargePointId: r.charger_id,
    action:        r.action,
    payload:       r.payload,
    status:        r.status,
    requestedBy:   r.requested_by,
    createdAt:     r.created_at,
    sentAt:        r.sent_at,
    responseAt:    r.response_at,
    response:      r.response,
  };
}

function rowToMessage(r) {
  return {
    id:            r.id,
    ts:            r.ts,
    chargePointId: r.charger_id,
    direction:     r.direction,
    action:        r.action,
    payload:       r.payload,
  };
}

async function insertCommand(c) {
  await pool.query(
    `INSERT INTO ocpp_commands (id, ocpp_message_id, charger_id, action, payload, status, requested_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [c.id, c.ocppMessageId, c.chargePointId, c.action, c.payload, c.status, c.requestedBy || '', c.createdAt]);
}

async function markSent(id, sentAt) {
  await pool.query("UPDATE ocpp_commands SET status = 'sent', sent_at = $2 WHERE id = $1", [id, sentAt]);
}

async function markResult(id, status, responseAt, response) {
  await pool.query('UPDATE ocpp_commands SET status = $2, response_at = $3, response = $4 WHERE id = $1',
    [id, status, responseAt, response]);
}

// Commands still pending from before a restart can no longer be delivered
async function failUnfinished() {
  await pool.query(
    `UPDATE ocpp_commands SET status = 'failed', response_at = now(),
       response = '{"error":"server restarted before the charger answered"}'
     WHERE status IN ('pending', 'sent')`);
}

async function listCommands(chargerIds, limit = 80) {
  const { rows } = await pool.query(
    `SELECT * FROM ocpp_commands WHERE charger_id = ANY($1) ORDER BY created_at DESC LIMIT $2`,
    [chargerIds, Math.max(1, Math.min(500, limit))]);
  return rows.map(rowToCommand);
}

async function insertMessage(m) {
  await pool.query(
    'INSERT INTO ocpp_messages (ts, charger_id, direction, action, payload) VALUES ($1, $2, $3, $4, $5)',
    [m.ts, m.chargePointId, m.direction, m.action, m.payload ?? {}]);
}

async function listMessages(chargerIds, limit = 80) {
  const { rows } = await pool.query(
    `SELECT * FROM ocpp_messages WHERE charger_id = ANY($1) ORDER BY ts DESC, id DESC LIMIT $2`,
    [chargerIds, Math.max(1, Math.min(500, limit))]);
  return rows.map(rowToMessage);
}

async function prune(retentionDays) {
  const m = await pool.query(`DELETE FROM ocpp_messages WHERE ts < now() - make_interval(days => $1)`, [retentionDays]);
  const c = await pool.query(`DELETE FROM ocpp_commands WHERE created_at < now() - make_interval(days => $1)`, [retentionDays * 4]);
  return m.rowCount + c.rowCount;
}

module.exports = { insertCommand, markSent, markResult, failUnfinished, listCommands, insertMessage, listMessages, prune };
