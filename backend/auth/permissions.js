'use strict';

// Fixed roles and what each may do. Every route and app command checks a permission,
// never a role name, so changing what a role can do is an edit to this table only.
//
//   superadmin  owner / IT: everything, and the only role with pis.terminal (a shell on a Pi)
//   staff       office: run homes day to day, homeowner accounts, approve Pis, start/stop and limits
//   technician  field: hands-on charger and Pi work, only on the homes assigned to them
//   viewer      support desk / management: see everything, change nothing
//   driver      homeowner: their own home, their own card

const ROLES = ['superadmin', 'staff', 'technician', 'viewer', 'driver'];

const ROLE_LABELS = {
  superadmin: 'Super admin', staff: 'Staff', technician: 'Technician', viewer: 'Viewer', driver: 'Homeowner',
};

// Roles that see every home; the others see only the homes linked to their account
const ALL_HOMES = new Set(['superadmin', 'staff', 'viewer']);

const VIEW = [
  'homes.view', 'chargers.view', 'sessions.view', 'cards.view', 'profiles.view', 'solar.view',
  'ocpp.log', 'pis.view', 'audit.view',
];

const PERMISSIONS = {
  superadmin: ['*'],
  staff: [
    ...VIEW,
    'homes.manage', 'homes.join_code', 'chargers.manage', 'chargers.control',
    'cards.manage', 'profiles.manage', 'profiles.apply', 'solar.manage',
    'pis.approve', 'pis.claim', 'pis.labels',
    'users.manage_homeowners', 'users.manage_technicians',
    'charge.own',
  ],
  technician: [
    ...VIEW,
    'chargers.control', 'chargers.maintain', 'sessions.fix', 'pis.maintain',
    'profiles.manage', 'profiles.apply',
    'homes.join_code',   // hands the code to the homeowner at installation
    'pis.claim',         // sets up a new Pi at the house: makes its home (by Lee number) and approves it
    'charge.own',
  ],
  viewer: [...VIEW],
  // Car profiles only set a session limit on their own charger, so homeowners manage them too
  driver: ['homes.view', 'chargers.view', 'sessions.view', 'charge.own', 'profiles.view', 'profiles.manage', 'profiles.apply'],
};

const sets = Object.fromEntries(Object.entries(PERMISSIONS).map(([role, list]) => [role, new Set(list)]));

function can(user, permission) {
  const set = user && sets[user.role];
  return Boolean(set && (set.has('*') || set.has(permission)));
}

function permissionsOf(role) {
  return PERMISSIONS[role] || [];
}

// The access level a role gets on the Pi (Bluetooth pass and remote commands).
// The Pi only knows admin / read / driver, so it needs no update for these roles.
const PI_ROLE = { superadmin: 'admin', staff: 'admin', technician: 'admin', viewer: 'read', driver: 'driver' };
const piRole = role => PI_ROLE[role] || 'read';

// Which roles a user may create or change: staff manage homeowners and technicians,
// only a super admin manages staff, viewers and other super admins
function canManageRole(user, role) {
  if (can(user, '*')) return true;
  if (role === 'driver') return can(user, 'users.manage_homeowners');
  if (role === 'technician') return can(user, 'users.manage_technicians');
  return false;
}

module.exports = { ROLES, ROLE_LABELS, ALL_HOMES, PERMISSIONS, can, permissionsOf, piRole, canManageRole };
