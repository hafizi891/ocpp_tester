'use strict';

// Settings (key/value) and the audit log

const { pool } = require('./pool');

async function getSetting(key, fallback = null) {
  const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0] ? rows[0].value : fallback;
}

async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(value)]);
}

async function audit(actor, action, detail = {}, homeId = null) {
  await pool.query('INSERT INTO audit_log (actor, home_id, action, detail) VALUES ($1, $2, $3, $4)',
    [actor || '', homeId, action, detail]);
}

// Filters: prefixes (action starts with one of them), actor (exact), from/to (ISO times), q (text
// anywhere in the action, the person or the details)
// The activity filters, shared by the list and its count: $1 to $6
const AUDIT_WHERE = `($1::bigint[] IS NULL OR home_id = ANY($1))
        AND ($2::text[] IS NULL OR action LIKE ANY($2))
        AND ($3::text IS NULL OR actor = $3)
        AND ($4::timestamptz IS NULL OR ts >= $4)
        AND ($5::timestamptz IS NULL OR ts < $5)
        AND ($6::text IS NULL OR (action || ' ' || actor || ' ' || detail::text) ILIKE '%' || $6 || '%')`;
const auditFilters = ({ homeIds = null, prefixes = null, actor = null, from = null, to = null, q = null }) =>
  [homeIds, prefixes ? prefixes.map(p => `${p}%`) : null, actor, from, to, q];

// Newest first. `before` (an entry's id) pages to the entries older than that one, in the same order;
// `offset` skips that many entries (numbered pages).
async function auditList({ limit = 200, before = null, offset = 0, ...filters } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM audit_log
      WHERE ${AUDIT_WHERE}
        AND ($7::bigint IS NULL OR (ts, id) < (SELECT ts, id FROM audit_log WHERE id = $7))
      ORDER BY ts DESC, id DESC LIMIT $8 OFFSET $9`,
    [...auditFilters(filters), before, Math.max(1, Math.min(1000, limit)), offset]);
  return rows.map(r => ({ id: r.id, ts: r.ts, actor: r.actor, homeId: r.home_id, action: r.action, detail: r.detail }));
}

async function auditCount(filters = {}) {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE ${AUDIT_WHERE}`, auditFilters(filters));
  return rows[0].n;
}

async function pruneAudit(days = 365) {
  await pool.query('DELETE FROM audit_log WHERE ts < now() - make_interval(days => $1)', [days]);
}

module.exports = { getSetting, setSetting, audit, auditList, auditCount, pruneAudit };
