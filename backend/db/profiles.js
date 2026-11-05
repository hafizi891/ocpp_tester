'use strict';

// Car profiles (per home), limits saved for re-sending after a reboot (per charger),
// and solar settings (per home).

const { pool } = require('./pool');

function rowToCarProfile(r) {
  return {
    id:       r.id,
    homeId:   r.home_id,
    name:     r.name,
    maxKw:    r.max_kw,
    phases:   r.phases,
    color:    r.color,
    schedule: r.schedule || { type: 'always' },
  };
}

async function listCar(homeId) {
  const { rows } = await pool.query('SELECT * FROM car_profiles WHERE home_id = $1 ORDER BY id', [homeId]);
  return rows.map(rowToCarProfile);
}

async function getCar(id) {
  const { rows } = await pool.query('SELECT * FROM car_profiles WHERE id = $1', [id]);
  return rows[0] ? rowToCarProfile(rows[0]) : null;
}

async function insertCar(homeId, p) {
  const { rows } = await pool.query(
    `INSERT INTO car_profiles (home_id, name, max_kw, phases, color, schedule)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [homeId, p.name, p.maxKw, p.phases, p.color || null, p.schedule || { type: 'always' }]);
  return rowToCarProfile(rows[0]);
}

async function updateCar(id, p) {
  const { rows } = await pool.query(
    `UPDATE car_profiles SET name = $2, max_kw = $3, phases = $4, color = $5, schedule = $6
      WHERE id = $1 RETURNING *`,
    [id, p.name, p.maxKw, p.phases, p.color || null, p.schedule || { type: 'always' }]);
  return rows[0] ? rowToCarProfile(rows[0]) : null;
}

async function deleteCar(id) {
  const { rowCount } = await pool.query('DELETE FROM car_profiles WHERE id = $1', [id]);
  return rowCount > 0;
}

async function saved(chargerId) {
  const { rows } = await pool.query('SELECT purpose, payload FROM saved_profiles WHERE charger_id = $1', [chargerId]);
  return rows;
}

async function save(chargerId, purpose, payload) {
  await pool.query(
    `INSERT INTO saved_profiles (charger_id, purpose, payload) VALUES ($1, $2, $3)
     ON CONFLICT (charger_id, purpose) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
    [chargerId, purpose, payload]);
}

// purpose null = all of this charger's saved limits
async function forget(chargerId, purpose = null) {
  await pool.query('DELETE FROM saved_profiles WHERE charger_id = $1 AND ($2::text IS NULL OR purpose = $2)',
    [chargerId, purpose]);
}

async function solarConfigs() {
  const { rows } = await pool.query('SELECT home_id, config FROM solar_config');
  return rows;
}

async function saveSolar(homeId, config) {
  await pool.query(
    `INSERT INTO solar_config (home_id, config) VALUES ($1, $2)
     ON CONFLICT (home_id) DO UPDATE SET config = EXCLUDED.config`, [homeId, config]);
}

async function loadConfigs() {
  const { rows } = await pool.query('SELECT home_id, config FROM load_config');
  return rows;
}

async function saveLoad(homeId, config) {
  await pool.query(
    `INSERT INTO load_config (home_id, config) VALUES ($1, $2)
     ON CONFLICT (home_id) DO UPDATE SET config = EXCLUDED.config`, [homeId, config]);
}

module.exports = {
  listCar, getCar, insertCar, updateCar, deleteCar,
  saved, save, forget,
  solarConfigs, saveSolar,
  loadConfigs, saveLoad,
};
