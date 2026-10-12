'use strict';

// One place that decides who may see and change what.
//   admin  every home, every change
//   read   every home, no changes (support staff)
//   driver only the homes linked to the account; only their own card's sessions

const { userForToken, bearer } = require('./sessions');
const { httpError } = require('./crypto');

const isStaff = user => user.role === 'admin' || user.role === 'read';

// null = every home
const homeScope = user => (isStaff(user) ? null : user.homes);

function canSeeHome(user, homeId) {
  return isStaff(user) || user.homes.includes(Number(homeId));
}

function assertHome(user, homeId) {
  if (homeId == null || !canSeeHome(user, homeId)) throw httpError(404, 'home not found');
}

function assertAdmin(user) {
  if (user.role !== 'admin') throw httpError(403, 'this needs an admin account');
}

// Express middleware: req.user or 401
function requireUser(req, res, next) {
  userForToken(bearer(req))
    .then(user => {
      if (!user) return res.status(401).json({ error: 'sign in again' });
      req.user = user;
      next();
    })
    .catch(next);
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'this needs an admin account' });
  next();
}

function requireStaff(req, res, next) {
  if (!req.user || !isStaff(req.user)) return res.status(403).json({ error: 'this needs a staff account' });
  next();
}

module.exports = { isStaff, homeScope, canSeeHome, assertHome, assertAdmin, requireUser, requireAdmin, requireStaff };
