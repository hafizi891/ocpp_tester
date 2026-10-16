'use strict';

// Outgoing email over SMTP (account details today; charger notifications can use the same send()).
// Off unless SMTP_HOST is set. A failed send never fails the action that triggered it:
// callers get { sent, error } and decide what to tell the user.

const nodemailer = require('nodemailer');
const config = require('./config');

let transport = null;

function enabled() {
  return Boolean(config.smtp.host);
}

function getTransport() {
  if (!transport) {
    const s = config.smtp;
    transport = nodemailer.createTransport({
      host: s.host,
      port: s.port,
      secure: s.secure,                 // true: TLS from the start (465); false: STARTTLS when offered (587)
      requireTLS: !s.secure && s.requireTls,
      auth: s.user ? { user: s.user, pass: s.password } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }
  return transport;
}

// Settings shown on the Setup page; never the password
function status() {
  const s = config.smtp;
  return enabled()
    ? { configured: true, host: s.host, port: s.port, secure: s.secure, from: s.from, user: s.user || '' }
    : { configured: false };
}

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
const isEmail = v => typeof v === 'string' && v.length <= 254 && EMAIL.test(v);

async function send({ to, subject, text }) {
  if (!enabled()) return { sent: false, error: 'email is not set up on this server (SMTP_HOST)' };
  if (!isEmail(to)) return { sent: false, error: 'not a valid email address' };
  try {
    await getTransport().sendMail({ from: config.smtp.from, to, subject, text });
    return { sent: true };
  } catch (err) {
    return { sent: false, error: err.message };
  }
}

// ------------------------------------------------------------- messages

// Homeowners sign in to the EV Charging app; everyone else to the dashboard
function whereToSignIn(role) {
  return role === 'driver'
    ? 'Sign in to the EV Charging app on your phone.'
    : `Sign in to the SolGrid dashboard: ${config.publicUrl}`;
}

function accountCreated({ username, password, roleLabel, role }) {
  return {
    subject: 'Your SolGrid account',
    text: [
      `Hello ${username},`,
      '',
      `A SolGrid account has been made for you (${roleLabel}).`,
      '',
      `Username: ${username}`,
      `Password: ${password}`,
      '',
      whereToSignIn(role),
      'Please change this password after you sign in, and do not share it.',
      '',
      'If you did not expect this email, tell your SolGrid contact.',
    ].join('\n'),
  };
}

function passwordReset({ username, password, role }) {
  return {
    subject: 'Your new SolGrid password',
    text: [
      `Hello ${username},`,
      '',
      'Your SolGrid password has been reset. The old password no longer works and you have been signed out everywhere.',
      '',
      `Username: ${username}`,
      `New password: ${password}`,
      '',
      whereToSignIn(role),
      '',
      'If you did not ask for this, tell your SolGrid contact.',
    ].join('\n'),
  };
}

// The code is first in the subject, so it shows in the phone's notification
function signupCode({ username, code, minutes, homeName }) {
  return {
    subject: `${code} is your SolGrid sign-up code`,
    text: [
      `Hello ${username},`,
      '',
      `Enter this code in the EV Charging app to finish making your account for ${homeName}:`,
      '',
      `    ${code}`,
      '',
      `It works for ${minutes} minutes.`,
      '',
      'If you did not sign up, ignore this email: no account is made without the code.',
    ].join('\n'),
  };
}

function resetCode({ username, code, minutes }) {
  return {
    subject: `${code} is your SolGrid password reset code`,
    text: [
      `Hello ${username},`,
      '',
      'Someone asked to reset the password of this SolGrid account. To choose a new password, enter this code in the app:',
      '',
      `    ${code}`,
      '',
      `Username: ${username}`,
      `The code works for ${minutes} minutes.`,
      '',
      'If you did not ask for this, ignore this email: your password stays the same.',
    ].join('\n'),
  };
}

function passwordChanged({ username }) {
  return {
    subject: 'Your SolGrid password was changed',
    text: [
      `Hello ${username},`,
      '',
      'The password of your SolGrid account was just changed, and your other phones and browsers were signed out.',
      '',
      'If this was not you, use "Forgot password" in the app now, then tell your SolGrid contact.',
    ].join('\n'),
  };
}

function testMessage(by) {
  return {
    subject: 'SolGrid test email',
    text: `This is a test email from the SolGrid server at ${config.publicUrl}, sent by ${by}. Email is working.`,
  };
}

module.exports = {
  enabled, status, send, isEmail,
  accountCreated, passwordReset, signupCode, resetCode, passwordChanged, testMessage,
};
