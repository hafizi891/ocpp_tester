'use strict';

const { pool } = require('./pool');

function rowToCharger(r) {
  return {
    id:           r.id,
    ocppIdentity: r.id,
    homeId:       r.home_id,
    name:         r.name,
    station:      r.name,          // older dashboard and app field name
    maxKw:        r.max_kw,
    phases:       r.phases,
    status:       r.status,
    kw:           r.kw,
    vendor:       r.vendor,
    model:        r.model,
    serialNumber: r.serial_number,
    firmware:     r.firmware,
    hasPassword:  Boolean(r.password_hash),
    lastBoot:     r.last_boot_at,
    lastSeenDb:   r.last_seen_at,
    createdAt:    r.created_at,
  };
}

async function listAll() {
  const { rows } = await pool.query('SELECT * FROM chargers ORDER BY home_id, id');
  return rows.map(rowToCharger);
}

async function get(id) {
  const { rows } = await pool.query('SELECT * FROM chargers WHERE id = $1', [id]);
  return rows[0] ? rowToCharger(rows[0]) : null;
}

async function passwordHash(id) {
  const { rows } = await pool.query('SELECT password_hash FROM chargers WHERE id = $1', [id]);
  return rows[0]?.password_hash || null;
}

async function create({ id, homeId, name, maxKw, phases = 3, passwordHash }) {
  const { rows } = await pool.query(
    `INSERT INTO chargers (id, home_id, name, max_kw, phases, password_hash) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [id, homeId, name || id, maxKw, phases, passwordHash]);
  return rowToCharger(rows[0]);
}

async function update(id, { name, maxKw, phases, homeId }) {
  const { rows } = await pool.query(
    `UPDATE chargers SET name = COALESCE($2, name), max_kw = COALESCE($3, max_kw), home_id = COALESCE($4, home_id),
      phases = COALESCE($5, phases) WHERE id = $1 RETURNING *`, [id, name ?? null, maxKw ?? null, homeId ?? null, phases ?? null]);
  return rows[0] ? rowToCharger(rows[0]) : null;
}

async function setPassword(id, hash) {
  await pool.query('UPDATE chargers SET password_hash = $2 WHERE id = $1', [id, hash]);
}

async function remove(id) {
  const { rowCount } = await pool.query('DELETE FROM chargers WHERE id = $1', [id]);
  return rowCount > 0;
}

async function saveLive(id, { status, kw }) {
  await pool.query('UPDATE chargers SET status = COALESCE($2, status), kw = COALESCE($3, kw), last_seen_at = now() WHERE id = $1',
    [id, status ?? null, kw ?? null]);
}

async function saveBoot(id, { vendor, model, serialNumber, firmware }) {
  await pool.query(
    `UPDATE chargers SET vendor = $2, model = $3, serial_number = $4, firmware = $5,
       last_boot_at = now(), last_seen_at = now() WHERE id = $1`,
    [id, vendor || '', model || '', serialNumber || '', firmware || '']);
}

module.exports = { listAll, get, passwordHash, create, update, setPassword, remove, saveLive, saveBoot, rowToCharger };
