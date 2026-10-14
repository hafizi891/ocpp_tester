#!/usr/bin/env node
'use strict';

// Manage accounts from the server shell (for the first admin, or a lost admin password).
//   node scripts/user.js add <username> [--role superadmin|staff|technician|viewer|driver] [--password X] [--id-tag CARD] [--homes 1,2]
//   node scripts/user.js password <username>
//   node scripts/user.js list

const { pool } = require('../db/pool');
const { migrate } = require('../db/migrate');
const users = require('../db/users');
const { hashPassword, newPassword } = require('../auth/crypto');

const option = (args, name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  const [cmd, username, ...args] = process.argv.slice(2);
  await migrate(() => {});
  if (cmd === 'list') {
    for (const u of await users.list()) {
      console.log(`${u.username.padEnd(20)} ${u.role.padEnd(7)} ${u.idTag ? `card ${u.idTag}  ` : ''}${u.homes.length ? `homes ${u.homes.join(',')}` : ''}`);
    }
  } else if (cmd === 'add' && username) {
    const role = option(args, '--role') || 'superadmin';
    const typed = option(args, '--password');
    const password = typed || newPassword();
    const homes = (option(args, '--homes') || '').split(',').filter(Boolean).map(Number);
    await users.create({ username, role, passwordHash: hashPassword(password), idTag: option(args, '--id-tag'), homes });
    console.log(`User ${username} (${role}) created.${typed ? '' : ` Password: ${password}`}`);
  } else if (cmd === 'password' && username) {
    if (!(await users.get(username))) throw new Error(`unknown user ${username}`);
    const password = newPassword();
    await users.setPassword(username, hashPassword(password));
    console.log(`New password for ${username}: ${password}`);
  } else {
    console.log('Usage: node scripts/user.js add <username> [--role superadmin|staff|technician|viewer|driver] [--password X] [--id-tag CARD] [--homes 1,2]');
    console.log('       node scripts/user.js password <username>');
    console.log('       node scripts/user.js list');
    process.exitCode = 1;
  }
}

main()
  .catch(err => { console.error(err.message); process.exitCode = 1; })
  .finally(() => pool.end());
