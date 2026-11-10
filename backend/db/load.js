'use strict';

const { pool, transaction } = require('./pool');

async function restore() {
  return (await pool.query('SELECT home_id, state FROM load_runtime')).rows;
}

async function save(homeId, state, status = null) {
  await transaction(async client => {
    await client.query(`INSERT INTO load_runtime (home_id, state) VALUES ($1, $2)
      ON CONFLICT (home_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`, [homeId, state]);
    if (status) await client.query('INSERT INTO load_history (home_id, status) VALUES ($1, $2)', [homeId, status]);
  });
}

async function history(homeId, limit = 200) {
  return (await pool.query('SELECT at, status FROM load_history WHERE home_id = $1 ORDER BY at DESC, id DESC LIMIT $2',
    [homeId, Math.max(1, Math.min(1000, Number(limit) || 200))])).rows;
}

async function prune() {
  await pool.query("DELETE FROM load_history WHERE at < now() - interval '14 days'");
}

module.exports = { restore, save, history, prune };
