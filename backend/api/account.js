'use strict';

// Accounts people manage themselves from the EV Charging app:
//   sign up with the home's join code, verify the email with a 6-digit code, then signed in;
//   forgot password: a code by email, then a new password;
//   change password while signed in.
// Sign-up and resets need email (SMTP); without it staff still add people on the dashboard.

const express    = require('express');
const sessions   = require('../auth/sessions');
const codes      = require('../db/emailCodes');
const homes      = require('../db/homes');
const users      = require('../db/users');
const mail       = require('../mail');
const { audit }  = require('../db/misc');
const { requireUser, requirePerson } = require('../auth/access');
const { hashPassword, checkPassword, sha256 } = require('../auth/crypto');
const { rateLimit } = require('../auth/rateLimit');
const { wrap, httpError } = require('./util');

const USERNAME = /^[A-Za-z0-9._-]{2,32}$/;
const MIN_PASSWORD = 10;
const RESEND_AFTER_MS = 60_000;

const HOUR = 3600_000, QUARTER = 15 * 60_000;
const limits = {
  signup: rateLimit({ name: 'sign-up', max: 10, windowMs: HOUR }),
  code:   rateLimit({ name: 'code', max: 20, windowMs: QUARTER }),
  send:   rateLimit({ name: 'email', max: 6, windowMs: QUARTER }),
  change: rateLimit({ name: 'password', max: 10, windowMs: QUARTER }),
};

function passwordParam(value) {
  const password = String(value || '');
  if (password.length < MIN_PASSWORD) throw httpError(400, `password: at least ${MIN_PASSWORD} characters`);
  if (password.length > 200) throw httpError(400, 'password: at most 200 characters');
  return password;
}

function needsMail() {
  if (!mail.enabled()) throw httpError(503, 'this server cannot send email yet; ask your installer to add your account');
}

const tooSoon = row => Date.now() - new Date(row.sent_at).getTime() < RESEND_AFTER_MS;

module.exports = function accountRoutes({ log }) {
  const r = express.Router();

  // Sends a code email; a failure undoes nothing here, the caller decides
  async function sendCode(to, message, what) {
    const sent = await mail.send({ to, ...message });
    if (!sent.sent) log(`${what} email to ${to} not sent: ${sent.error}`);
    return sent.sent;
  }

  // ------------------------------------------------------------- sign-up

  r.post('/signup', limits.signup, wrap(async (req, res) => {
    needsMail();
    const b = req.body || {};
    const username = String(b.username || '').trim();
    const email = String(b.email || '').trim();
    if (!USERNAME.test(username)) throw httpError(400, 'username: 2 to 32 letters, digits, dot, dash or underscore');
    if (!mail.isEmail(email)) throw httpError(400, 'email: not a valid address');
    const password = passwordParam(b.password);
    const home = await homes.byJoinCode(b.joinCode);
    if (!home) {
      audit('', 'signup.bad_join_code', { username, ip: req.ip }).catch(() => {});
      throw httpError(400, 'that home code is not right; check it with your installer');
    }
    if (await users.get(username)) throw httpError(409, 'that username is taken, choose another');
    // Someone else's sign-up still waiting for its code keeps the name; the same person may start again
    const pending = await codes.signup(username);
    if (pending && pending.email.toLowerCase() !== email.toLowerCase()) throw httpError(409, 'that username is taken, choose another');
    if (pending && tooSoon(pending)) throw httpError(429, 'a code was just sent; wait a minute before asking again');

    const code = await codes.putSignup({ username, email, passwordHash: hashPassword(password), homeId: home.id });
    if (!await sendCode(email, mail.signupCode({ username, code, minutes: codes.CODE_MINUTES, homeName: home.name }), 'sign-up')) {
      await codes.deleteSignup(username);
      throw httpError(502, 'the code email could not be sent; check the address or try again later');
    }
    await audit('', 'signup.code_sent', { username, email, ip: req.ip }, home.id);
    res.status(202).json({ username, email, home: home.name, minutes: codes.CODE_MINUTES });
  }));

  r.post('/signup/resend', limits.send, wrap(async (req, res) => {
    needsMail();
    const username = String(req.body?.username || '').trim();
    const pending = await codes.signup(username);
    if (!pending) throw httpError(404, 'this sign-up has expired; sign up again');
    if (tooSoon(pending)) throw httpError(429, 'a code was just sent; wait a minute before asking again');
    const home = await homes.get(pending.home_id);
    const code = await codes.resendSignup(username);
    if (!await sendCode(pending.email, mail.signupCode({ username, code, minutes: codes.CODE_MINUTES, homeName: home?.name || 'your home' }), 'sign-up')) {
      throw httpError(502, 'the code email could not be sent; try again later');
    }
    res.json({ username, email: pending.email, minutes: codes.CODE_MINUTES });
  }));

  // The right code makes the account (a homeowner of that home) and signs it in
  r.post('/signup/verify', limits.code, wrap(async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const pending = await codes.signup(username);
    if (!pending) throw httpError(404, 'this sign-up has expired; sign up again');
    if (pending.attempts >= codes.MAX_ATTEMPTS) {
      await codes.deleteSignup(username);
      throw httpError(400, 'too many wrong codes; sign up again');
    }
    if (!codes.codeMatches(pending, req.body?.code)) {
      await codes.addAttempt('signups', [username]);
      const left = codes.MAX_ATTEMPTS - pending.attempts - 1;
      throw httpError(400, left > 0 ? `wrong code, ${left} ${left === 1 ? 'try' : 'tries'} left` : 'wrong code; sign up again');
    }
    // A staff member may have given the name away meanwhile: then the unique key refuses it (409)
    await users.create({
      username, role: 'driver', passwordHash: pending.password_hash,
      email: pending.email, emailVerified: true, homes: [pending.home_id],
    });
    await codes.deleteSignup(username);
    await audit(username, 'signup.completed', { email: pending.email, ip: req.ip }, pending.home_id);
    log(`signup ${username} joined home ${pending.home_id}`);
    const { token, expires } = await sessions.start(username);
    const user = await users.get(username);
    res.status(201).json({ token, expires_at: expires.toISOString(), installer: username, role: user.role, user });
  }));

  // ------------------------------------------------------------- forgotten password

  // Always the same answer, so it does not tell who has an account
  r.post('/password/forgot', limits.send, wrap(async (req, res) => {
    needsMail();
    const login = String(req.body?.login || '').trim();
    if (!login) throw httpError(400, 'enter your username or email');
    const accounts = (await users.forLogin(login)).filter(a => a.email);
    const open = new Map((await codes.resets(accounts.map(a => a.username))).map(row => [row.username, row]));
    for (const a of accounts) {
      if (open.has(a.username) && tooSoon(open.get(a.username))) continue;
      const code = await codes.putReset(a.username);
      const sent = await sendCode(a.email, mail.resetCode({ username: a.username, code, minutes: codes.CODE_MINUTES }), 'reset');
      await audit(a.username, sent ? 'password.reset_code_sent' : 'password.reset_code_failed', { ip: req.ip });
    }
    res.json({ ok: true, minutes: codes.CODE_MINUTES });
  }));

  r.post('/password/reset', limits.code, wrap(async (req, res) => {
    const login = String(req.body?.login || '').trim();
    const password = passwordParam(req.body?.password);
    const names = (await users.forLogin(login)).map(a => a.username);
    const open = (await codes.resets(names)).filter(row => row.attempts < codes.MAX_ATTEMPTS);
    const match = open.find(row => codes.codeMatches(row, req.body?.code));
    if (!match) {
      await codes.addAttempt('password_resets', open.map(row => row.username));
      throw httpError(400, 'wrong or expired code; ask for a new one if needed');
    }
    // The code came to the account's email, which proves it
    await users.setPassword(match.username, hashPassword(password), { emailVerified: true });
    await codes.deleteReset(match.username);
    await audit(match.username, 'password.reset_by_email', { ip: req.ip });
    res.json({ ok: true, username: match.username });
  }));

  // ------------------------------------------------------------- signed in

  r.post('/me/password', limits.change, requireUser, requirePerson, wrap(async (req, res) => {
    const current = String(req.body?.current || '');
    const password = passwordParam(req.body?.password);
    const me = await users.getWithHash(req.user.username);
    if (!checkPassword(current, me.passwordHash)) throw httpError(400, 'your current password is not right');
    if (current === password) throw httpError(400, 'the new password is the same as the current one');
    // This phone stays signed in; every other login ends
    await users.setPassword(me.username, hashPassword(password), { keepTokenHash: sha256(sessions.bearer(req)) });
    await audit(me.username, 'password.changed', { ip: req.ip });
    if (me.email && mail.enabled()) {
      mail.send({ to: me.email, ...mail.passwordChanged({ username: me.username }) }).catch(() => {});
    }
    res.json({ ok: true });
  }));

  return r;
};
