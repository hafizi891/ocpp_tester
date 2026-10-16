'use strict';

// Six-digit codes sent by email: sign-ups waiting to be verified, and password resets.
// Only a hash of each code is stored; a code allows 5 tries and then has to be sent again.

const crypto = require('crypto');
const { pool } = require('./pool');

const CODE_MINUTES = 30;
const MAX_ATTEMPTS = 5;

const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
// Salted with the username, so equal codes for two people do not share a hash
const codeHash = (username, code) => crypto.createHash('sha256').update(`${username}|${code}`).digest('hex');

function codeMatches(row, code) {
  const a = Buffer.from(codeHash(row.username, String(code || '').replace(/\D/g, '')), 'hex');
  const b = Buffer.from(row.code_hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const expiry = () => new Date(Date.now() + CODE_MINUTES * 60_000);

// ------------------------------------------------------------- sign-ups

async function signup(username) {
  const { rows } = await pool.query('SELECT * FROM signups WHERE username = $1 AND expires_at > now()', [username]);
  return rows[0] || null;
}

// Starts (or restarts) a sign-up; returns the code to email
async function putSignup({ username, email, passwordHash, homeId }) {
  const code = newCode();
  await pool.query(
    `INSERT INTO signups (username, email, password_hash, home_id, code_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (username) DO UPDATE SET email = $2, password_hash = $3, home_id = $4, code_hash = $5,
       attempts = 0, sent_at = now(), expires_at = $6`,
    [username, email, passwordHash, homeId, codeHash(username, code), expiry()]);
  return code;
}

async function resendSignup(username) {
  const code = newCode();
  await pool.query('UPDATE signups SET code_hash = $2, attempts = 0, sent_at = now(), expires_at = $3 WHERE username = $1',
    [username, codeHash(username, code), expiry()]);
  return code;
}

async function deleteSignup(username) {
  await pool.query('DELETE FROM signups WHERE username = $1', [username]);
}

// ------------------------------------------------------------- password resets

async function resets(usernames) {
  if (!usernames.length) return [];
  const { rows } = await pool.query('SELECT * FROM password_resets WHERE username = ANY($1) AND expires_at > now()', [usernames]);
  return rows;
}

async function putReset(username) {
  const code = newCode();
  await pool.query(
    `INSERT INTO password_resets (username, code_hash, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (username) DO UPDATE SET code_hash = $2, attempts = 0, sent_at = now(), expires_at = $3`,
    [username, codeHash(username, code), expiry()]);
  return code;
}

async function deleteReset(username) {
  await pool.query('DELETE FROM password_resets WHERE username = $1', [username]);
}

// ------------------------------------------------------------- both

async function addAttempt(table, usernames) {
  if (!['signups', 'password_resets'].includes(table) || !usernames.length) return;
  await pool.query(`UPDATE ${table} SET attempts = attempts + 1 WHERE username = ANY($1)`, [usernames]);
}

async function pruneExpired() {
  await pool.query('DELETE FROM signups WHERE expires_at < now()');
  await pool.query('DELETE FROM password_resets WHERE expires_at < now()');
}

module.exports = {
  CODE_MINUTES, MAX_ATTEMPTS, codeMatches,
  signup, putSignup, resendSignup, deleteSignup,
  resets, putReset, deleteReset,
  addAttempt, pruneExpired,
};
