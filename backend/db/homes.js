'use strict';

const crypto = require('crypto');
const { pool } = require('./pool');

function rowToHome(r) {
  return {
    id:           r.id,
    code:         r.code,
    name:         r.name,
    address:      r.address,
    timezone:     r.timezone,
    tariffPerKwh: r.tariff_per_kwh,
    openAuth:     r.open_auth,
    createdAt:    r.created_at,
  };
}

// homeIds null = every home
async function list(homeIds = null) {
  const { rows } = homeIds
    ? await pool.query('SELECT * FROM homes WHERE id = ANY($1) ORDER BY name', [homeIds])
    : await pool.query('SELECT * FROM homes ORDER BY name');
  return rows.map(rowToHome);
}

async function get(id) {
  const { rows } = await pool.query('SELECT * FROM homes WHERE id = $1', [id]);
  return rows[0] ? rowToHome(rows[0]) : null;
}

async function getByCode(code) {
  const { rows } = await pool.query('SELECT * FROM homes WHERE code = $1', [code]);
  return rows[0] ? rowToHome(rows[0]) : null;
}

// Site code: H + 8 hex, matches the apps' serial pattern [0-9A-Za-z]{4,32}
const newCode = () => `H${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

async function create({ name, address = '', timezone, tariffPerKwh = 0, openAuth = true }) {
  const { rows } = await pool.query(
    `INSERT INTO homes (code, name, address, timezone, tariff_per_kwh, open_auth)
     VALUES ($1, $2, $3, COALESCE($4, 'Asia/Kuala_Lumpur'), $5, $6) RETURNING *`,
    [newCode(), name, address, timezone || null, tariffPerKwh, openAuth]);
  return rowToHome(rows[0]);
}

async function update(id, { name, address, timezone, tariffPerKwh, openAuth }) {
  const { rows } = await pool.query(
    `UPDATE homes SET name = COALESCE($2, name), address = COALESCE($3, address),
       timezone = COALESCE($4, timezone), tariff_per_kwh = COALESCE($5, tariff_per_kwh),
       open_auth = COALESCE($6, open_auth)
     WHERE id = $1 RETURNING *`,
    [id, name ?? null, address ?? null, timezone ?? null, tariffPerKwh ?? null, openAuth ?? null]);
  return rows[0] ? rowToHome(rows[0]) : null;
}

// Refused while chargers still belong to the home (they must be moved or removed first)
async function remove(id) {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM chargers WHERE home_id = $1', [id]);
  if (rows[0].n > 0) return { ok: false, reason: 'remove or move its chargers first' };
  const { rowCount } = await pool.query('DELETE FROM homes WHERE id = $1', [id]);
  return { ok: rowCount > 0, reason: rowCount ? '' : 'not found' };
}

module.exports = { list, get, getByCode, create, update, remove, rowToHome };
