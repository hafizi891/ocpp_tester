'use strict';

// Per-IP request limits for the public account endpoints (sign-up, codes, password resets),
// so join codes and email codes cannot be guessed and nobody can flood inboxes.
// In memory: enough for one server; the counts start again after a restart.

function rateLimit({ name, max, windowMs }) {
  const hits = new Map();   // ip -> { count, resetAt }
  return (req, res, next) => {
    const now = Date.now();
    let h = hits.get(req.ip);
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + windowMs };
      hits.set(req.ip, h);
      // Bound the map: drop the oldest entries
      if (hits.size > 10_000) hits.delete(hits.keys().next().value);
    }
    h.count += 1;
    if (h.count > max) {
      const minutes = Math.ceil((h.resetAt - now) / 60_000);
      res.set('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      return res.status(429).json({ error: `too many ${name} attempts from here, try again in ${minutes} minute${minutes === 1 ? '' : 's'}` });
    }
    next();
  };
}

module.exports = { rateLimit };
