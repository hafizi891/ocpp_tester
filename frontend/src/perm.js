// What the signed-in account may do. The server sends the list with the account (user.permissions)
// and checks every request itself; this only decides which controls to show.

export function can(user, permission) {
  const list = user?.permissions || [];
  return list.includes('*') || list.includes(permission);
}

export const isHomeowner = user => user?.role === 'driver';

// May open the Users page: manages at least one kind of account
export const managesUsers = user => can(user, '*') || can(user, 'users.manage_homeowners') || can(user, 'users.manage_technicians');
