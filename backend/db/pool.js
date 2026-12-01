'use strict';

const { Pool, types } = require('pg');
const config = require('../config');

// BIGINT and NUMERIC come back as strings by default; every value we store fits a JS number
types.setTypeParser(20,   v => Number(v));
types.setTypeParser(1700, v => Number(v));

const pool = new Pool({
  connectionString:        config.databaseUrl,
  max:                     config.dbPoolMax,
  idleTimeoutMillis:       30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', err => console.error('Postgres pool error:', err.message));

// Runs fn(client) inside BEGIN/COMMIT, rolling back if it throws
async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, transaction };
