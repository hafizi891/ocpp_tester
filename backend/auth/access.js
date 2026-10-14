'use strict';

// Who may see which homes, and checks for permissions (auth/permissions.js).
//   superadmin, staff, viewer  every home
//   technician                 only the homes assigned to them (user_homes)
//   driver (homeowner)         only their own homes, and only their own card's sessions
// API keys act as staff (write scope) or viewer (read scope), optionally limited to some
// homes (keyHomes), and never manage accounts, Pis, server setup or charger passwords.

const { userForToken, bearer } = require('./sessions');
const { httpError } = require('./crypto');
const { ALL_HOMES, can } = require('./permissions');

// Sees every home (unless an API key limits it)
const seesAllHomes = user => ALL_HOMES.has(user.role) && !user.keyHomes;

// Homeowners only see their own card's sessions, energy and history
const ownCardOnly = user => user.role === 'driver';

// null = every home
const homeScope = user => (user.keyHomes ? user.keyHomes : seesAllHomes(user) ? null : user.homes);

function canSeeHome(user, homeId) {
  const scope = homeScope(user);
  return scope === null || scope.includes(Number(homeId));
}

function assertHome(user, homeId) {
  if (homeId == null || !canSeeHome(user, homeId)) throw httpError(404, 'home not found');
}

function assertCan(user, permission) {
  if (!can(user, permission)) throw httpError(403, 'your account is not allowed to do this');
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

// Express middleware: 403 unless the caller has the permission
const requirePermission = permission => (req, res, next) => {
  if (!can(req.user, permission)) return res.status(403).json({ error: 'your account is not allowed to do this' });
  next();
};

// Accounts, Pis, setup, credentials: a person signed in, not an API key
function requirePerson(req, res, next) {
  if (req.user?.apiKey) return res.status(403).json({ error: 'API keys cannot do this; sign in as a person' });
  next();
}

module.exports = {
  seesAllHomes, ownCardOnly, homeScope, canSeeHome, assertHome, assertCan,
  requireUser, requirePermission, requirePerson,
};
