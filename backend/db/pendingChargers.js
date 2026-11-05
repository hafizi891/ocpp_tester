'use strict';

const { pool } = require('./pool');

function rowToPending(r) {
  return {
    id: r.id, status: r.status, hasPassword: Boolean(r.password_hash), passwordConflict: r.password_conflict,
    vendor: r.vendor, model: r.model, serialNumber: r.serial_number, firmware: r.firmware,
    remoteAddress: r.remote_address, firstSeen: r.first_seen, lastSeen: r.last_seen,
  };
}

async function get(id) {
  const { rows } = await pool.query('SELECT * FROM pending_chargers WHERE id = $1', [id]);
  return rows[0] ? { ...rowToPending(rows[0]), passwordHash: rows[0].password_hash } : null;
}

async function listWaiting() {
  const { rows } = await pool.query("SELECT * FROM pending_chargers WHERE status = 'waiting' ORDER BY last_seen DESC");
  return rows.map(rowToPending);
}

async function countWaiting() {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM pending_chargers WHERE status = 'waiting'");
  return rows[0].n;
}

async function countWaitingFrom(remoteAddress) {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM pending_chargers WHERE status = 'waiting' AND remote_address = $1", [remoteAddress]);
  return rows[0].n;
}

// A connection from this ID: new row, or last_seen / address updated
async function seen(id, { passwordHash, remoteAddress }) {
  await pool.query(
    `INSERT INTO pending_chargers (id, password_hash, remote_address) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET last_seen = now(), remote_address = EXCLUDED.remote_address,
       password_hash = COALESCE(pending_chargers.password_hash, EXCLUDED.password_hash)`,
    [id, passwordHash, remoteAddress]);
}

async function markConflict(id) {
  await pool.query('UPDATE pending_chargers SET password_conflict = true WHERE id = $1', [id]);
}

async function saveBoot(id, { vendor, model, serialNumber, firmware }) {
  await pool.query(
    'UPDATE pending_chargers SET vendor = $2, model = $3, serial_number = $4, firmware = $5, last_seen = now() WHERE id = $1',
    [id, vendor, model, serialNumber, firmware]);
}

async function setStatus(id, status) {
  await pool.query('UPDATE pending_chargers SET status = $2 WHERE id = $1', [id, status]);
}

async function remove(id) {
  await pool.query('DELETE FROM pending_chargers WHERE id = $1', [id]);
}

// Waiting chargers not seen for 30 days are forgotten; rejected ones are kept, so they stay refused
async function prune() {
  await pool.query("DELETE FROM pending_chargers WHERE status = 'waiting' AND last_seen < now() - interval '30 days'");
}

module.exports = { get, listWaiting, countWaiting, countWaitingFrom, seen, markConflict, saveBoot, setStatus, remove, prune };
