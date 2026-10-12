'use strict';

const { pool } = require('./pool');

function rowToReservation(r) {
  return {
    reservationId: r.reservation_id,
    homeId:        r.home_id,
    chargerId:     r.charger_id,
    connectorId:   r.connector_id,
    idTag:         r.id_tag,
    expiryDate:    r.expiry_date,
    status:        r.status,
  };
}

async function nextId() {
  const { rows } = await pool.query("SELECT nextval('ocpp_reservation_seq')::int AS id");
  return rows[0].id;
}

async function insert(r) {
  await pool.query(
    `INSERT INTO reservations (reservation_id, home_id, charger_id, connector_id, id_tag, expiry_date)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (reservation_id) DO UPDATE SET status = 'active', expiry_date = EXCLUDED.expiry_date`,
    [r.reservationId, r.homeId, r.chargerId, r.connectorId, r.idTag, r.expiryDate]);
}

async function setStatus(reservationId, status) {
  await pool.query('UPDATE reservations SET status = $2 WHERE reservation_id = $1', [reservationId, status]);
}

// Active and not yet expired
async function active({ homeIds = null, chargerId = null } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM reservations WHERE status = 'active' AND expiry_date > now()
        AND ($1::bigint[] IS NULL OR home_id = ANY($1)) AND ($2::text IS NULL OR charger_id = $2)
      ORDER BY expiry_date`, [homeIds, chargerId]);
  return rows.map(rowToReservation);
}

module.exports = { nextId, insert, setStatus, active };
