'use strict';

const { httpError } = require('../auth/crypto');

// Express 4 does not catch rejected promises: pass them to the error handler
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function errorHandler(log) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'request too large' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    // Postgres constraint violations are the caller's fault, not the server's
    if (err.code === '23505') return res.status(409).json({ error: 'that already exists' });
    if (err.code === '23503' || err.code === '23514' || err.code === '22P02') {
      return res.status(400).json({ error: 'invalid value' });
    }
    if (err.status) return res.status(err.status).json({ error: err.message });
    log(`error ${req.method} ${req.path}: ${err.stack || err.message}`);
    res.status(500).json({ error: 'internal error' });
  };
}

const intParam = (value, name) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw httpError(400, `${name} must be a positive integer`);
  return n;
};

const optionalString = (value, max, name) => {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  if (s.length > max) throw httpError(400, `${name}: at most ${max} characters`);
  return s;
};

module.exports = { wrap, errorHandler, intParam, optionalString, httpError };
