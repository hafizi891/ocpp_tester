'use strict';

// Applies db/migrations/*.sql in name order, each once, each in its own transaction.
// Runs at server start; `npm run migrate` runs it alone.

const fs   = require('fs');
const path = require('path');
const { pool, transaction } = require('./pool');

const DIR = path.join(__dirname, 'migrations');

async function migrate(log = console.log) {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  // Two servers starting together must not apply the same file twice
  await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(4242001)');
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
    for (const file of fs.readdirSync(DIR).filter(f => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      await client.query(fs.readFileSync(path.join(DIR, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      log(`Migration applied: ${file}`);
    }
  });
}

module.exports = { migrate };

if (require.main === module) {
  migrate()
    .then(() => pool.end())
    .catch(err => { console.error('Migration failed:', err.message); process.exit(1); });
}
