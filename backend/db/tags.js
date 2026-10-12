'use strict';

const { pool } = require('./pool');

function rowToTag(r) {
  return {
    homeId:      r.home_id,
    idTag:       r.id_tag,
    status:      r.status,
    expiryDate:  r.expiry_date,
    parentIdTag: r.parent_id_tag,
    note:        r.note,
    createdAt:   r.created_at,
    updatedAt:   r.updated_at,
  };
}

async function list(homeId) {
  const { rows } = await pool.query('SELECT * FROM id_tags WHERE home_id = $1 ORDER BY id_tag', [homeId]);
  return rows.map(rowToTag);
}

async function get(homeId, idTag) {
  const { rows } = await pool.query('SELECT * FROM id_tags WHERE home_id = $1 AND id_tag = $2', [homeId, idTag]);
  return rows[0] ? rowToTag(rows[0]) : null;
}

async function upsert(homeId, { idTag, status = 'Accepted', expiryDate = null, parentIdTag = null, note = '' }) {
  const { rows } = await pool.query(
    `INSERT INTO id_tags (home_id, id_tag, status, expiry_date, parent_id_tag, note)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (home_id, id_tag) DO UPDATE SET status = EXCLUDED.status, expiry_date = EXCLUDED.expiry_date,
       parent_id_tag = EXCLUDED.parent_id_tag, note = EXCLUDED.note, updated_at = now()
     RETURNING *`,
    [homeId, idTag, status, expiryDate || null, parentIdTag || null, note || '']);
  return rowToTag(rows[0]);
}

async function remove(homeId, idTag) {
  const { rowCount } = await pool.query('DELETE FROM id_tags WHERE home_id = $1 AND id_tag = $2', [homeId, idTag]);
  return rowCount > 0;
}

module.exports = { list, get, upsert, remove };
