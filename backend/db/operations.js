'use strict';

const { pool, transaction } = require('./pool');

async function reconcile(alerts, samples) {
  await transaction(async c => {
    await c.query('SELECT pg_advisory_xact_lock(4242002)');
    for (const a of alerts) await c.query(`INSERT INTO operations_alerts
      (fingerprint, home_id, charger_id, code, severity, message) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (fingerprint) WHERE resolved_at IS NULL DO UPDATE SET last_seen=now(), severity=EXCLUDED.severity,
        message=EXCLUDED.message`, [a.fingerprint, a.homeId, a.chargerId || null, a.code, a.severity, a.message]);
    await c.query('UPDATE operations_alerts SET resolved_at=now() WHERE resolved_at IS NULL AND NOT (fingerprint = ANY($1::text[]))',
      [alerts.map(a => a.fingerprint)]);
    for (const s of samples) await c.query(`INSERT INTO charger_meter_samples (home_id, charger_id, measured_at, kw)
      VALUES ($1,$2,$3,$4) ON CONFLICT (charger_id, measured_at) DO NOTHING`, [s.homeId, s.id, s.at, s.kw]);
  });
}

async function alerts(homeIds) {
  return (await pool.query(`SELECT * FROM operations_alerts WHERE ($1::bigint[] IS NULL OR home_id=ANY($1))
    AND (resolved_at IS NULL OR resolved_at > now() - interval '7 days')
    ORDER BY (resolved_at IS NULL) DESC, (severity='critical') DESC, first_seen DESC LIMIT 500`, [homeIds])).rows;
}

async function getAlert(id) {
  return (await pool.query('SELECT * FROM operations_alerts WHERE id=$1', [id])).rows[0] || null;
}

async function alertCounts(homeIds) {
  return (await pool.query(`SELECT count(*)::int AS open, count(*) FILTER (WHERE severity='critical')::int AS critical
    FROM operations_alerts WHERE resolved_at IS NULL AND ($1::bigint[] IS NULL OR home_id=ANY($1))`, [homeIds])).rows[0];
}

async function updateAlert(id, actor, { acknowledge, assignedTo }) {
  return (await pool.query(`UPDATE operations_alerts SET
    acknowledged_by=CASE WHEN $3::boolean IS TRUE THEN $2 ELSE acknowledged_by END,
    acknowledged_at=CASE WHEN $3::boolean IS TRUE THEN now() ELSE acknowledged_at END,
    assigned_to=CASE WHEN $4::boolean THEN $5 ELSE assigned_to END
    WHERE id=$1 AND resolved_at IS NULL RETURNING *`, [id, actor, acknowledge, assignedTo !== undefined, assignedTo || null])).rows[0] || null;
}

async function energy(homeIds, days = 7) {
  return (await pool.query(`SELECT to_char((s.started_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date,'YYYY-MM-DD') AS day,
      sum(s.energy_kwh)::float AS kwh, count(*)::int AS sessions
    FROM sessions s WHERE ($1::bigint[] IS NULL OR s.home_id=ANY($1))
      AND (s.started_at AT TIME ZONE 'Asia/Kuala_Lumpur')::date >= (now() AT TIME ZONE 'Asia/Kuala_Lumpur')::date - ($2::int-1)
    GROUP BY 1 ORDER BY 1`, [homeIds, days])).rows;
}

async function totals(homeIds) {
  return (await pool.query(`SELECT count(*) FILTER (WHERE s.status='charging')::int AS active,
    COALESCE(sum(s.energy_kwh) FILTER (WHERE (s.started_at AT TIME ZONE h.timezone)::date=(now() AT TIME ZONE h.timezone)::date),0)::float AS today_kwh,
    count(*) FILTER (WHERE (s.started_at AT TIME ZONE h.timezone)::date=(now() AT TIME ZONE h.timezone)::date)::int AS today_sessions
    FROM sessions s JOIN homes h ON h.id=s.home_id WHERE ($1::bigint[] IS NULL OR s.home_id=ANY($1))`, [homeIds])).rows[0];
}

async function series(homeIds, chargerId, hours) {
  const bucketS = Math.max(30, Math.ceil(hours * 3600 / 240));
  return (await pool.query(`SELECT DISTINCT ON (floor(extract(epoch FROM measured_at)/$4)) measured_at AS at, kw
    FROM charger_meter_samples WHERE ($1::bigint[] IS NULL OR home_id=ANY($1)) AND charger_id=$2
      AND measured_at >= now()-make_interval(hours=>$3)
    ORDER BY floor(extract(epoch FROM measured_at)/$4), measured_at DESC`, [homeIds, chargerId, hours, bucketS])).rows;
}

// One home's stored charger power since a time, oldest first per charger (predictive meter history)
async function samplesSince(homeId, since) {
  return (await pool.query(`SELECT charger_id, measured_at, kw FROM charger_meter_samples
    WHERE home_id=$1 AND measured_at >= $2 ORDER BY charger_id, measured_at`, [homeId, new Date(since)])).rows;
}

async function prune() {
  await pool.query("DELETE FROM charger_meter_samples WHERE measured_at < now()-interval '14 days'");
  await pool.query("DELETE FROM operations_alerts WHERE resolved_at < now()-interval '30 days'");
}

module.exports = { reconcile, alerts, alertCounts, getAlert, updateAlert, energy, totals, series, samplesSince, prune };
