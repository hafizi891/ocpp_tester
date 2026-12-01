'use strict';

// Fixed roles and what each may do. Every route and app command checks a permission,
// never a role name, so changing what a role can do is an edit to this table only.
//
//   superadmin  owner / IT: everything
//   staff       office: run homes day to day, homeowner accounts, start/stop and limits
//   technician  field: hands-on charger work, only on the homes assigned to them
//   viewer      support desk / management: see everything, change nothing
//   driver      homeowner: their own home, their own card

const ROLES = ['superadmin', 'staff', 'technician', 'viewer', 'driver'];

const ROLE_LABELS = {
  superadmin: 'Super admin', staff: 'Staff', technician: 'Technician', viewer: 'Viewer', driver: 'Homeowner',
};

// Roles that see every home; the others see only the homes linked to their account
const ALL_HOMES = new Set(['superadmin', 'staff', 'viewer']);

const VIEW = [
  'homes.view', 'chargers.view', 'sessions.view', 'cards.view', 'profiles.view', 'load.view',
  'ocpp.log', 'audit.view', 'operations.view',
];

const PERMISSIONS = {
  superadmin: ['*'],
  staff: [
    ...VIEW,
    'homes.manage', 'homes.join_code', 'chargers.manage', 'chargers.control',
    'cards.manage', 'profiles.manage', 'profiles.apply', 'load.manage', 'load.reading',
    'users.manage_homeowners', 'users.manage_technicians', 'alerts.manage',
    'charge.own',
  ],
  technician: [
    ...VIEW,
    'chargers.control', 'chargers.maintain', 'sessions.fix', 'alerts.manage',
    'profiles.manage', 'profiles.apply',
    'homes.join_code',   // hands the code to the homeowner at installation
    'charge.own',
  ],
  viewer: [...VIEW],
  // Car profiles only set a session limit on their own charger, so homeowners manage them too
  driver: ['homes.view', 'chargers.view', 'sessions.view', 'charge.own', 'profiles.view', 'profiles.manage', 'profiles.apply'],
  // Not a person's role: a meter key (API key with scope meter) only sends its home's meter readings
  meter: ['load.reading'],
};

const sets = Object.fromEntries(Object.entries(PERMISSIONS).map(([role, list]) => [role, new Set(list)]));

function can(user, permission) {
  const set = user && sets[user.role];
  return Boolean(set && (set.has('*') || set.has(permission)));
}

function permissionsOf(role) {
  return PERMISSIONS[role] || [];
}

// Which roles a user may create or change: staff manage homeowners and technicians,
// only a super admin manages staff, viewers and other super admins
function canManageRole(user, role) {
  if (can(user, '*')) return true;
  if (role === 'driver') return can(user, 'users.manage_homeowners');
  if (role === 'technician') return can(user, 'users.manage_technicians');
  return false;
}

module.exports = { ROLES, ROLE_LABELS, ALL_HOMES, PERMISSIONS, can, permissionsOf, canManageRole };
