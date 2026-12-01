'use strict';

const { pool } = require('./pool');

function rowToSession(r) {
  return {
    id:            r.id,
    homeId:        r.home_id,
    chargerId:     r.charger_id,
    connectorId:   r.connector_id,
    transactionId: r.transaction_id,
    idTag:         r.id_tag,
    user:          r.id_tag,      // older field name; the API swaps in the driver's name when known
    startedAt:     r.started_at,
    stoppedAt:     r.stopped_at,
    meterStart:    r.meter_start,
    meterStop:     r.meter_stop,
    energyKwh:     r.energy_kwh,
    amount:        r.amount,
    status:        r.status,
    stopReason:    r.stop_reason,
  };
}

async function nextTransactionId() {
  const { rows } = await pool.query("SELECT nextval('ocpp_transaction_seq')::int AS id");
  return rows[0].id;
}

async function insert(s) {
  const { rows } = await pool.query(
    `INSERT INTO sessions (home_id, charger_id, connector_id, transaction_id, id_tag, started_at, meter_start)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [s.homeId, s.chargerId, s.connectorId, s.transactionId, s.idTag || '', s.startedAt, s.meterStart || 0]);
  return rowToSession(rows[0]);
}

async function active() {
  const { rows } = await pool.query("SELECT * FROM sessions WHERE status = 'charging' ORDER BY started_at");
  return rows.map(rowToSession);
}

// Newest charging session on this transaction id (ids cycle after 2^31, so take the latest)
async function byTransaction(transactionId, chargerId) {
  const { rows } = await pool.query(
    `SELECT * FROM sessions WHERE transaction_id = $1 AND charger_id = $2 ORDER BY started_at DESC LIMIT 1`,
    [transactionId, chargerId]);
  return rows[0] ? rowToSession(rows[0]) : null;
}

async function get(id) {
  const { rows } = await pool.query('SELECT * FROM sessions WHERE id = $1', [id]);
  return rows[0] ? rowToSession(rows[0]) : null;
}

async function updateEnergy(id, energyKwh) {
  await pool.query('UPDATE sessions SET energy_kwh = $2 WHERE id = $1', [id, energyKwh]);
}

async function stop(id, { energyKwh, amount, meterStop, stopReason, stoppedAt }) {
  const { rows } = await pool.query(
    `UPDATE sessions SET status = 'completed', energy_kwh = $2, amount = $3, meter_stop = $4,
       stop_reason = $5, stopped_at = $6 WHERE id = $1 RETURNING *`,
    [id, energyKwh, amount, meterStop, stopReason, stoppedAt]);
  return rows[0] ? rowToSession(rows[0]) : null;
}

// filters: homeIds (null = all), chargerId, idTag, from/to (ISO), limit
async function list({ homeIds = null, chargerId, idTag, from, to, limit = 200 } = {}) {
  const where = [], args = [];
  const add = (sql, v) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
  if (homeIds)   add('home_id = ANY(?)', homeIds);
  if (chargerId) add('charger_id = ?', chargerId);
  if (idTag)     add('id_tag = ?', idTag);
  if (from)      add('started_at >= ?', from);
  if (to)        add('started_at < ?', to);
  args.push(Math.max(1, Math.min(2000, limit)));
  const { rows } = await pool.query(
    `SELECT * FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY started_at DESC LIMIT $${args.length}`, args);
  return rows.map(rowToSession);
}

// Energy and estimated cost totals for a set of homes since a time
async function totals(homeIds, since) {
  const { rows } = await pool.query(
    `SELECT COALESCE(sum(energy_kwh) FILTER (WHERE started_at >= $2), 0) AS kwh_since,
            COALESCE(sum(amount)     FILTER (WHERE started_at >= $2), 0) AS amount_since,
            COALESCE(sum(energy_kwh), 0) AS kwh_all, COALESCE(sum(amount), 0) AS amount_all,
            count(*) FILTER (WHERE status = 'charging')::int AS active
       FROM sessions WHERE ($1::bigint[] IS NULL OR home_id = ANY($1))`, [homeIds, since]);
  return rows[0];
}

// Last session per charger, for the fleet view
async function lastPerCharger(homeIds) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (charger_id) * FROM sessions
      WHERE ($1::bigint[] IS NULL OR home_id = ANY($1)) ORDER BY charger_id, started_at DESC`, [homeIds]);
  return new Map(rows.map(r => [r.charger_id, rowToSession(r)]));
}

// Energy per local day for a home (or one driver's card), oldest first
async function daily(homeId, timeZone, days, idTag = null) {
  const { rows } = await pool.query(
    `SELECT to_char((started_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS day,
            sum(energy_kwh)::float AS kwh, sum(amount)::float AS amount, count(*)::int AS sessions
       FROM sessions
      WHERE home_id = $1 AND started_at >= now() - make_interval(days => $3) AND ($4::text IS NULL OR id_tag = $4)
      GROUP BY 1 ORDER BY 1`, [homeId, timeZone, days, idTag]);
  return rows;
}

module.exports = { nextTransactionId, insert, active, byTransaction, get, updateEnergy, stop, list, totals, lastPerCharger, daily };
