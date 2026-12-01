'use strict';

// Account emails over SMTP, against a small in-process SMTP server that keeps what it receives.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, smtpSink } = require('./helpers');

let sink, srv, admin, home;

test.before(async () => {
  sink = await smtpSink();
  srv = await startServer({
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(sink.port), SMTP_REQUIRE_TLS: 'false',
    SMTP_FROM: 'SolGrid <no-reply@test.local>',
  });
  admin = await srv.login('boss', 'boss-password-123');
  home = (await srv.api('POST', '/api/homes', { name: 'Mail Home' }, admin)).data;
});

test.after(async () => {
  await srv?.stop();
  sink?.server.close();
});

test('a new user with an email gets the username and password by email', async () => {
  const r = await srv.api('POST', '/api/users', { username: 'aminah', role: 'driver', homes: [home.id], email: 'aminah@example.com' }, admin);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.emailed, true, JSON.stringify(r.data));
  assert.equal(r.data.user.email, 'aminah@example.com');
  const m = sink.messages.at(-1);
  assert.deepEqual(m.to, ['aminah@example.com']);
  assert.match(m.data, /Subject: Your SolGrid account/);
  assert.match(m.data, /Username: aminah/);
  assert.ok(m.data.includes(`Password: ${r.data.password}`), 'the emailed password is the one made');
  assert.match(m.data, /EV Charging app/, 'homeowners are sent to the app');
  // The emailed password works
  assert.ok(await srv.login('aminah', r.data.password));
});

test('staff accounts are pointed at the dashboard', async () => {
  const r = await srv.api('POST', '/api/users', { username: 'farid', role: 'staff', email: 'farid@example.com' }, admin);
  assert.equal(r.data.emailed, true);
  assert.ok(sink.messages.at(-1).data.includes('SolGrid dashboard: http://127.0.0.1:'));
});

test('no email address: nothing is sent and the password is shown as before', async () => {
  const before = sink.messages.length;
  const r = await srv.api('POST', '/api/users', { username: 'noemail', role: 'viewer' }, admin);
  assert.equal(r.status, 201);
  assert.equal(r.data.emailed, false);
  assert.equal(r.data.emailError, null);
  assert.ok(r.data.password);
  assert.equal(sink.messages.length, before);
});

test('a bad email address is refused', async () => {
  const r = await srv.api('POST', '/api/users', { username: 'bademail', role: 'viewer', email: 'not an email' }, admin);
  assert.equal(r.status, 400);
  assert.match(r.data.error, /email/);
});

test('a new password is emailed, and the email can be changed or cleared', async () => {
  let r = await srv.api('PATCH', '/api/users/aminah', { email: 'aminah.new@example.com' }, admin);
  assert.equal(r.status, 200);
  assert.equal(r.data.user.email, 'aminah.new@example.com');

  r = await srv.api('POST', '/api/users/aminah/password', undefined, admin);
  assert.equal(r.data.emailed, true);
  const m = sink.messages.at(-1);
  assert.deepEqual(m.to, ['aminah.new@example.com']);
  assert.match(m.data, /Subject: Your new SolGrid password/);
  assert.ok(m.data.includes(`New password: ${r.data.password}`));

  r = await srv.api('PATCH', '/api/users/aminah', { email: '' }, admin);
  assert.equal(r.data.user.email, '');
  // Editing the role without sending email keeps the address
  await srv.api('PATCH', '/api/users/farid', { role: 'staff' }, admin);
  assert.equal((await srv.api('GET', '/api/users', undefined, admin)).data.find(u => u.username === 'farid').email, 'farid@example.com');
});

test('setup shows the SMTP settings without the password, and sends a test email', async () => {
  const s = await srv.api('GET', '/api/setup', undefined, admin);
  assert.equal(s.data.mail.configured, true);
  assert.equal(s.data.mail.from, 'SolGrid <no-reply@test.local>');
  assert.ok(!('password' in s.data.mail));

  const r = await srv.api('POST', '/api/setup/test-email', { to: 'it@example.com' }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(sink.messages.at(-1).data, /Subject: SolGrid test email/);

  // Staff may not use it
  const staff = await srv.login('farid', (await srv.api('POST', '/api/users/farid/password', undefined, admin)).data.password);
  assert.equal((await srv.api('POST', '/api/setup/test-email', { to: 'x@example.com' }, staff)).status, 403);
});

test('meter testing tools are hidden until an admin turns them on in setup', async () => {
  const load = async () => (await srv.api('GET', `/api/homes/${home.id}/load`, undefined, admin)).data.meterTestTools;
  assert.equal((await srv.api('GET', '/api/setup', undefined, admin)).data.meterTestTools, false);
  assert.equal(await load(), false);

  assert.equal((await srv.api('PATCH', '/api/setup', { meterTestTools: 'yes' }, admin)).status, 400);
  const on = await srv.api('PATCH', '/api/setup', { meterTestTools: true }, admin);
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal((await srv.api('GET', '/api/setup', undefined, admin)).data.meterTestTools, true);
  assert.equal(await load(), true);

  const staff = await srv.login('farid', (await srv.api('POST', '/api/users/farid/password', undefined, admin)).data.password);
  assert.equal((await srv.api('PATCH', '/api/setup', { meterTestTools: false }, staff)).status, 403);
});

test('when the mail server is down the account is still made and the error is reported', async () => {
  await new Promise(resolve => sink.server.close(resolve));
  const r = await srv.api('POST', '/api/users', { username: 'offline', role: 'viewer', email: 'offline@example.com' }, admin);
  assert.equal(r.status, 201);
  assert.equal(r.data.emailed, false);
  assert.ok(r.data.emailError);
  assert.ok(r.data.password, 'the password is still shown so it can be handed over');
  const audit = (await srv.api('GET', '/api/audit', undefined, admin)).data;
  assert.ok(audit.some(a => a.action === 'user.email_failed'));
});
