'use strict';

// Homeowners make their own account in the app: home join code, email code, then signed in.
// Also forgotten passwords by email and changing a password while signed in.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, smtpSink } = require('./helpers');

let sink, srv, admin, home, other;

// The 6-digit code in the last email to this address
function lastCode(to) {
  const m = [...sink.messages].reverse().find(x => x.to.includes(to));
  assert.ok(m, `no email to ${to}`);
  return /(\d{6}) is your SolGrid/.exec(m.data)[1];
}

test.before(async () => {
  sink = await smtpSink();
  srv = await startServer({
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), SMTP_REQUIRE_TLS: 'false',
    SMTP_FROM: 'SolGrid <no-reply@test.local>',
  });
  admin = await srv.login('boss', 'boss-password-123');
  home = (await srv.api('POST', '/api/homes', { name: 'Taman Melati 12' }, admin)).data;
  other = (await srv.api('POST', '/api/homes', { name: 'Other Home' }, admin)).data;
});

test.after(async () => {
  await srv?.stop();
  sink?.server.close();
});

const joinCode = async id => (await srv.api('GET', `/api/homes/${id}/join-code`, undefined, admin)).data.joinCode;

test('a new home has a join code; technicians of the home see it, homeowners and viewers do not', async () => {
  const code = await joinCode(home.id);
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(!('joinCode' in home), 'not part of the home everyone sees');

  const tech = await srv.api('POST', '/api/users', { username: 'tech1', role: 'technician', homes: [home.id], password: 'tech-password-1' }, admin);
  assert.equal(tech.status, 201);
  const t = await srv.login('tech1', 'tech-password-1');
  assert.equal((await srv.api('GET', `/api/homes/${home.id}/join-code`, undefined, t)).data.joinCode, code);
  assert.equal((await srv.api('GET', `/api/homes/${other.id}/join-code`, undefined, t)).status, 404, 'not their home');
  assert.equal((await srv.api('POST', `/api/homes/${home.id}/join-code`, {}, t)).status, 403, 'only staff make a new one');

  await srv.api('POST', '/api/users', { username: 'view1', role: 'viewer', password: 'view-password-1' }, admin);
  const v = await srv.login('view1', 'view-password-1');
  assert.equal((await srv.api('GET', `/api/homes/${home.id}/join-code`, undefined, v)).status, 403);
});

test('sign up with the join code, verify the email code, and be signed in as that home\'s owner', async () => {
  const code = await joinCode(home.id);
  let r = await srv.api('POST', '/api/signup', { username: 'aisyah', email: 'aisyah@example.com', password: 'short', joinCode: code });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /at least 10/);

  r = await srv.api('POST', '/api/signup', { username: 'aisyah', email: 'aisyah@example.com', password: 'aisyah-password-1', joinCode: 'ABCD-EFGH' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /home code/);

  // Typed in lower case and without the dash is fine
  r = await srv.api('POST', '/api/signup', { username: 'aisyah', email: 'aisyah@example.com', password: 'aisyah-password-1', joinCode: code.replace('-', '').toLowerCase() });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(r.data.home, 'Taman Melati 12');
  const m = sink.messages.at(-1);
  assert.deepEqual(m.to, ['aisyah@example.com']);
  assert.match(m.data, /Taman Melati 12/);

  // No account until the code is entered
  assert.equal((await srv.api('POST', '/api/login', { username: 'aisyah', password: 'aisyah-password-1' })).status, 401);
  // Someone else cannot take the name meanwhile
  r = await srv.api('POST', '/api/signup', { username: 'aisyah', email: 'someone@example.com', password: 'other-password-1', joinCode: code });
  assert.equal(r.status, 409);

  const right = lastCode('aisyah@example.com');
  const wrong = right === '000000' ? '111111' : '000000';
  r = await srv.api('POST', '/api/signup/verify', { username: 'aisyah', code: wrong });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /4 tries left/);

  r = await srv.api('POST', '/api/signup/verify', { username: 'aisyah', code: right });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.ok(r.data.token);
  assert.equal(r.data.role, 'driver');
  assert.deepEqual(r.data.user.homes, [home.id]);
  assert.equal(r.data.user.emailVerified, true);

  // Signed in: sees only their home, can get an app pass, and the password works from now on
  const homes = (await srv.api('GET', '/api/homes', undefined, r.data.token)).data;
  assert.deepEqual(homes.map(h => h.id), [home.id]);
  assert.equal((await srv.api('GET', '/api/me', undefined, r.data.token)).data.user.username, 'aisyah');
  assert.ok(await srv.login('aisyah', 'aisyah-password-1'));
  // The code is used up
  assert.equal((await srv.api('POST', '/api/signup/verify', { username: 'aisyah', code: right })).status, 404);

  const audit = (await srv.api('GET', '/api/audit', undefined, admin)).data;
  assert.ok(audit.some(a => a.action === 'signup.completed' && a.actor === 'aisyah' && a.homeId === home.id));
});

test('taken usernames are refused, and five wrong codes end the sign-up', async () => {
  const code = await joinCode(home.id);
  let r = await srv.api('POST', '/api/signup', { username: 'boss', email: 'x@example.com', password: 'whatever-password', joinCode: code });
  assert.equal(r.status, 409);

  r = await srv.api('POST', '/api/signup', { username: 'guesser', email: 'guesser@example.com', password: 'guesser-password', joinCode: code });
  assert.equal(r.status, 202);
  const right = lastCode('guesser@example.com');
  const wrong = right === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) await srv.api('POST', '/api/signup/verify', { username: 'guesser', code: wrong });
  r = await srv.api('POST', '/api/signup/verify', { username: 'guesser', code: right });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /sign up again/);
  assert.equal((await srv.api('POST', '/api/signup/verify', { username: 'guesser', code: right })).status, 404, 'gone');
});

test('a code can be sent again, but not more than once a minute', async () => {
  const code = await joinCode(home.id);
  assert.equal((await srv.api('POST', '/api/signup', { username: 'slowmail', email: 'slow@example.com', password: 'slowmail-password', joinCode: code })).status, 202);
  const r = await srv.api('POST', '/api/signup/resend', { username: 'slowmail' });
  assert.equal(r.status, 429);
  assert.equal((await srv.api('POST', '/api/signup/resend', { username: 'nobody' })).status, 404);
});

test('a new join code stops the old one; turned off, nobody can sign up to the home', async () => {
  const old = await joinCode(home.id);
  const fresh = (await srv.api('POST', `/api/homes/${home.id}/join-code`, {}, admin)).data.joinCode;
  assert.notEqual(fresh, old);
  let r = await srv.api('POST', '/api/signup', { username: 'late1', email: 'late1@example.com', password: 'late1-password', joinCode: old });
  assert.equal(r.status, 400);

  r = await srv.api('POST', `/api/homes/${home.id}/join-code`, { off: true }, admin);
  assert.equal(r.data.joinCode, null);
  r = await srv.api('POST', '/api/signup', { username: 'late2', email: 'late2@example.com', password: 'late2-password', joinCode: fresh });
  assert.equal(r.status, 400);
  // Accounts already made keep working
  assert.ok(await srv.login('aisyah', 'aisyah-password-1'));
});

test('forgot password: a code by email, then a new password; other logins end', async () => {
  const before = sink.messages.length;
  // Unknown accounts get the same answer and no email
  let r = await srv.api('POST', '/api/password/forgot', { login: 'nobody@example.com' });
  assert.equal(r.status, 200);
  assert.equal(sink.messages.length, before);

  const oldSession = await srv.login('aisyah', 'aisyah-password-1');
  r = await srv.api('POST', '/api/password/forgot', { login: 'AISYAH@example.com' });
  assert.equal(r.status, 200);
  assert.equal(sink.messages.length, before + 1);
  assert.match(sink.messages.at(-1).data, /Username: aisyah/);
  const code = lastCode('aisyah@example.com');
  const wrong = code === '000000' ? '111111' : '000000';

  r = await srv.api('POST', '/api/password/reset', { login: 'aisyah', code: wrong, password: 'aisyah-new-password' });
  assert.equal(r.status, 400);
  r = await srv.api('POST', '/api/password/reset', { login: 'aisyah', code, password: 'aisyah-new-password' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.username, 'aisyah');

  assert.equal((await srv.api('POST', '/api/login', { username: 'aisyah', password: 'aisyah-password-1' })).status, 401);
  assert.ok(await srv.login('aisyah', 'aisyah-new-password'));
  assert.equal((await srv.api('GET', '/api/me', undefined, oldSession)).status, 401, 'signed out everywhere');
  assert.equal((await srv.api('POST', '/api/password/reset', { login: 'aisyah', code, password: 'another-password-9' })).status, 400, 'code used up');
});

test('change password in the app: this phone stays signed in, the others are signed out', async () => {
  const phone = await srv.login('aisyah', 'aisyah-new-password');
  const tablet = await srv.login('aisyah', 'aisyah-new-password');
  let r = await srv.api('POST', '/api/me/password', { current: 'wrong-password', password: 'aisyah-third-password' }, phone);
  assert.equal(r.status, 400);
  assert.match(r.data.error, /current password/);

  const before = sink.messages.length;
  r = await srv.api('POST', '/api/me/password', { current: 'aisyah-new-password', password: 'aisyah-third-password' }, phone);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await srv.api('GET', '/api/me', undefined, phone)).status, 200);
  assert.equal((await srv.api('GET', '/api/me', undefined, tablet)).status, 401);
  assert.ok(await srv.login('aisyah', 'aisyah-third-password'));
  // A notice goes to the account's email
  for (let i = 0; i < 50 && sink.messages.length === before; i++) await new Promise(res => setTimeout(res, 20));
  assert.match(sink.messages.at(-1).data, /Subject: Your SolGrid password was changed/);
});
