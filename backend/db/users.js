'use strict';

const { pool, transaction } = require('./pool');
const { ROLE_LABELS, permissionsOf } = require('../auth/permissions');

function rowToUser(r, homes = []) {
  return {
    username:  r.username,
    role:      r.role,
    roleLabel: ROLE_LABELS[r.role] || r.role,
    permissions: permissionsOf(r.role),
    idTag:     r.id_tag || '',
    homes,
    createdAt: r.created_at,
  };
}

async function homesOf(usernames) {
  if (!usernames.length) return new Map();
  const { rows } = await pool.query(
    'SELECT username, home_id FROM user_homes WHERE username = ANY($1) ORDER BY home_id', [usernames]);
  const map = new Map(usernames.map(u => [u, []]));
  for (const r of rows) map.get(r.username).push(r.home_id);
  return map;
}

// Includes the password hash: only for login checks
async function getWithHash(username) {
  const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
  if (!rows[0]) return null;
  const homes = (await homesOf([username])).get(username);
  return { ...rowToUser(rows[0], homes), passwordHash: rows[0].password_hash };
}

async function get(username) {
  const u = await getWithHash(username);
  if (!u) return null;
  delete u.passwordHash;
  return u;
}

async function list() {
  const { rows } = await pool.query('SELECT * FROM users ORDER BY username');
  const homes = await homesOf(rows.map(r => r.username));
  return rows.map(r => rowToUser(r, homes.get(r.username)));
}

async function countByRole() {
  const { rows } = await pool.query('SELECT role, count(*)::int AS n FROM users GROUP BY role');
  return Object.fromEntries(require('../auth/permissions').ROLES.map(r => [r, rows.find(x => x.role === r)?.n || 0]));
}

async function create({ username, role, passwordHash, idTag, homes = [] }) {
  return transaction(async c => {
    await c.query('INSERT INTO users (username, role, password_hash, id_tag) VALUES ($1, $2, $3, $4)',
      [username, role, passwordHash, idTag || null]);
    for (const h of homes) {
      await c.query('INSERT INTO user_homes (username, home_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [username, h]);
    }
  });
}

async function update(username, { role, idTag, homes }) {
  return transaction(async c => {
    await c.query('UPDATE users SET role = $2, id_tag = $3 WHERE username = $1', [username, role, idTag || null]);
    if (homes) {
      await c.query('DELETE FROM user_homes WHERE username = $1', [username]);
      for (const h of homes) await c.query('INSERT INTO user_homes (username, home_id) VALUES ($1, $2)', [username, h]);
    }
  });
}

async function setPassword(username, passwordHash) {
  await pool.query('UPDATE users SET password_hash = $2 WHERE username = $1', [username, passwordHash]);
  // A new password ends every existing login
  await pool.query('DELETE FROM auth_sessions WHERE username = $1', [username]);
}

// Username that holds this card, or null
async function byTag(idTag) {
  const { rows } = await pool.query('SELECT username FROM users WHERE id_tag = $1', [idTag]);
  return rows[0]?.username || null;
}

async function setCard(username, idTag) {
  await pool.query('UPDATE users SET id_tag = $2 WHERE username = $1', [username, idTag]);
}

async function remove(username) {
  const { rowCount } = await pool.query('DELETE FROM users WHERE username = $1', [username]);
  return rowCount > 0;
}

// Drivers whose card is used at a home: lets a session show who charged
async function namesByTag(homeId) {
  const { rows } = await pool.query(
    `SELECT u.username, u.id_tag FROM users u JOIN user_homes uh ON uh.username = u.username
      WHERE uh.home_id = $1 AND u.id_tag IS NOT NULL`, [homeId]);
  return new Map(rows.map(r => [r.id_tag, r.username]));
}

module.exports = { get, getWithHash, list, countByRole, create, update, setPassword, remove, namesByTag, byTag, setCard };
