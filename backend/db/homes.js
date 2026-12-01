'use strict';

const crypto = require('crypto');
const { pool } = require('./pool');

function rowToHome(r) {
  return {
    id:           r.id,
    code:         r.code,
    leeNumber:    r.lee_number || '',
    stationCode:  r.station_code || '',   // FusionSolar station in api_solar (smart meter)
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

// Lee number as stored: upper case, single spaces; letters and digits with . _ / - or spaces
// inside, up to 32. undefined stays undefined (leave it alone), '' clears it, null = not valid.
const LEE_NUMBER = /^[A-Z0-9](?:[A-Z0-9 ._/-]{0,30}[A-Z0-9])?$/;
function normalLeeNumber(typed) {
  if (typed === undefined) return undefined;
  const s = String(typed ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (s === '') return '';
  return LEE_NUMBER.test(s) ? s : null;
}

async function getByStationCode(code) {
  const { rows } = await pool.query('SELECT * FROM homes WHERE station_code = $1', [code]);
  return rows[0] ? rowToHome(rows[0]) : null;
}

async function getByLeeNumber(typed) {
  const lee = normalLeeNumber(typed);
  if (!lee) return null;
  const { rows } = await pool.query('SELECT * FROM homes WHERE lee_number = $1', [lee]);
  return rows[0] ? rowToHome(rows[0]) : null;
}

// Site code: H + 8 hex, matches the apps' serial pattern [0-9A-Za-z]{4,32}
const newCode = () => `H${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

// Join code a homeowner types in the app to sign up to this home: 8 characters without
// look-alikes (0/O, 1/I/L), shown as ABCD-EFGH. 31^8 is about 10^12, and sign-up is rate limited.
const JOIN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newJoinCode = () => Array.from({ length: 8 }, () => JOIN_ALPHABET[crypto.randomInt(JOIN_ALPHABET.length)]).join('');
const showJoinCode = code => (code ? `${code.slice(0, 4)}-${code.slice(4)}` : null);
// What people type: any case, with or without the dash or spaces
const normalJoinCode = typed => String(typed || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function byJoinCode(typed) {
  const code = normalJoinCode(typed);
  if (code.length !== 8) return null;
  const { rows } = await pool.query('SELECT * FROM homes WHERE join_code = $1', [code]);
  return rows[0] ? rowToHome(rows[0]) : null;
}

async function joinCode(id) {
  const { rows } = await pool.query('SELECT join_code FROM homes WHERE id = $1', [id]);
  return showJoinCode(rows[0]?.join_code);
}

// A new code (the old one stops working), or off = no sign-up to this home
async function setJoinCode(id, { off = false } = {}) {
  const { rows } = await pool.query('UPDATE homes SET join_code = $2 WHERE id = $1 RETURNING join_code',
    [id, off ? null : newJoinCode()]);
  return showJoinCode(rows[0]?.join_code);
}

// db: a transaction client, to create the home as part of a larger change
async function create({ name, address = '', timezone, tariffPerKwh = 0, openAuth = true, leeNumber = '', stationCode = '' }, db = pool) {
  const { rows } = await db.query(
    `INSERT INTO homes (code, name, address, timezone, tariff_per_kwh, open_auth, join_code, lee_number, station_code)
     VALUES ($1, $2, $3, COALESCE($4, 'Asia/Kuala_Lumpur'), $5, $6, $7, $8, $9) RETURNING *`,
    [newCode(), name, address, timezone || null, tariffPerKwh, openAuth, newJoinCode(), leeNumber || null, stationCode || null]);
  return rowToHome(rows[0]);
}

// leeNumber, stationCode: undefined leaves it, '' clears it
async function update(id, { name, address, timezone, tariffPerKwh, openAuth, leeNumber, stationCode }) {
  const { rows } = await pool.query(
    `UPDATE homes SET name = COALESCE($2, name), address = COALESCE($3, address),
       timezone = COALESCE($4, timezone), tariff_per_kwh = COALESCE($5, tariff_per_kwh),
       open_auth = COALESCE($6, open_auth),
       lee_number = CASE WHEN $7::boolean THEN NULLIF($8, '') ELSE lee_number END,
       station_code = CASE WHEN $9::boolean THEN NULLIF($10, '') ELSE station_code END
     WHERE id = $1 RETURNING *`,
    [id, name ?? null, address ?? null, timezone ?? null, tariffPerKwh ?? null, openAuth ?? null,
      leeNumber !== undefined, leeNumber ?? '', stationCode !== undefined, stationCode ?? '']);
  return rows[0] ? rowToHome(rows[0]) : null;
}

// The home's card list version (ocpp/cardSync.js): read it, or raise it after a card change
async function cardListVersion(id) {
  const { rows } = await pool.query('SELECT card_list_version FROM homes WHERE id = $1', [id]);
  return rows[0]?.card_list_version ?? null;
}

async function bumpCardListVersion(id) {
  const { rows } = await pool.query(
    'UPDATE homes SET card_list_version = card_list_version + 1 WHERE id = $1 RETURNING card_list_version', [id]);
  return rows[0]?.card_list_version ?? null;
}

// Refused while chargers still belong to the home (they must be moved or removed first)
async function remove(id) {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM chargers WHERE home_id = $1', [id]);
  if (rows[0].n > 0) return { ok: false, reason: 'remove or move its chargers first' };
  const { rowCount } = await pool.query('DELETE FROM homes WHERE id = $1', [id]);
  return { ok: rowCount > 0, reason: rowCount ? '' : 'not found' };
}

module.exports = {
  list, get, getByCode, getByLeeNumber, getByStationCode, normalLeeNumber, create, update, remove, rowToHome,
  byJoinCode, joinCode, setJoinCode, cardListVersion, bumpCardListVersion,
};
