'use strict';

const { pool } = require('./pool');

function rowToKey(r) {
  return {
    id:         r.id,
    name:       r.name,
    prefix:     r.prefix,
    scope:      r.scope,
    homes:      r.home_ids,          // null = every home
    createdBy:  r.created_by,
    createdAt:  r.created_at,
    expiresAt:  r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt:  r.revoked_at,
  };
}

async function list() {
  const { rows } = await pool.query('SELECT * FROM api_keys ORDER BY revoked_at IS NOT NULL, created_at DESC');
  return rows.map(rowToKey);
}

async function create({ name, prefix, keyHash, scope, homes, createdBy, expiresAt }) {
  const { rows } = await pool.query(
    `INSERT INTO api_keys (name, prefix, key_hash, scope, home_ids, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [name, prefix, keyHash, scope, homes, createdBy, expiresAt || null]);
  return rowToKey(rows[0]);
}

// The active key with this hash, or null
async function byHash(keyHash) {
  const { rows } = await pool.query(
    `SELECT * FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`, [keyHash]);
  return rows[0] ? rowToKey(rows[0]) : null;
}

async function touch(id) {
  await pool.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [id]);
}

async function revoke(id) {
  const { rows } = await pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING *', [id]);
  return rows[0] ? rowToKey(rows[0]) : null;
}

module.exports = { list, create, byHash, touch, revoke };
