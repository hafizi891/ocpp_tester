'use strict';

const { pool } = require('./pool');

function rowToDevice(r) {
  return {
    serial:      r.serial,
    homeId:      r.home_id,
    name:        r.name,
    publicKey:   r.public_key,
    fingerprint: r.fingerprint,
    model:       r.model,
    hostname:    r.hostname,
    appVersion:  r.app_version,
    status:      r.status,
    registered:  r.registered_at,
    lastSeen:    r.last_seen_at,
  };
}

async function list({ homeIds = null, status = null } = {}) {
  const where = [], args = [];
  if (homeIds) { args.push(homeIds); where.push(`home_id = ANY($${args.length})`); }
  if (status)  { args.push(status);  where.push(`status = $${args.length}`); }
  const { rows } = await pool.query(
    `SELECT * FROM devices ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY (status = 'pending') DESC, name, serial`, args);
  return rows.map(rowToDevice);
}

async function get(serial) {
  const { rows } = await pool.query('SELECT * FROM devices WHERE serial = $1', [serial]);
  return rows[0] ? rowToDevice(rows[0]) : null;
}

// Re-registration keeps status and home; a different key for a known serial is refused by the caller
async function upsert(d) {
  const { rows } = await pool.query(
    `INSERT INTO devices (serial, name, public_key, fingerprint, model, hostname, app_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (serial) DO UPDATE SET name = EXCLUDED.name, model = EXCLUDED.model,
       hostname = EXCLUDED.hostname, app_version = EXCLUDED.app_version, last_seen_at = now()
     RETURNING *, (xmax = 0) AS inserted`,
    [d.serial, d.name, d.publicKey, d.fingerprint, d.model, d.hostname, d.appVersion]);
  return { device: rowToDevice(rows[0]), inserted: rows[0].inserted };
}

async function approve(serials, homeId = undefined) {
  const { rows } = await pool.query(
    `UPDATE devices SET status = 'approved', home_id = COALESCE($2, home_id)
      WHERE serial = ANY($1) RETURNING serial`, [serials, homeId ?? null]);
  return rows.map(r => r.serial);
}

// A technician's claim: only a Pi that is still pending and in no home. db: a transaction client.
async function claim(serial, homeId, db = pool) {
  const { rowCount } = await db.query(
    `UPDATE devices SET status = 'approved', home_id = $2
      WHERE serial = $1 AND status = 'pending' AND home_id IS NULL`, [serial, homeId]);
  return rowCount > 0;
}

async function setHome(serial, homeId) {
  const { rowCount } = await pool.query('UPDATE devices SET home_id = $2 WHERE serial = $1', [serial, homeId]);
  return rowCount > 0;
}

async function remove(serial) {
  const { rowCount } = await pool.query('DELETE FROM devices WHERE serial = $1', [serial]);
  return rowCount > 0;
}

async function counts() {
  const { rows } = await pool.query('SELECT status, count(*)::int AS n FROM devices GROUP BY status');
  return { pending: rows.find(r => r.status === 'pending')?.n || 0, approved: rows.find(r => r.status === 'approved')?.n || 0 };
}

module.exports = { list, get, upsert, approve, claim, setHome, remove, counts };
