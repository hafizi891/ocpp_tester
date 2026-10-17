'use strict';

// Single-use Headscale keys for approved Pis, so each Pi joins the VPN by itself after it is
// set up in a home (the golden image carries no VPN identity). The key is tagged for Pis, so the
// Headscale ACL lets only the bastion reach it, on SSH. A Pi that asks again within the key's
// life gets the same key, so a retrying Pi does not leave a trail of unused keys.

const config = require('./config');
const { httpError } = require('./auth/crypto');

const KEY_MINUTES = 60;
const issued = new Map();   // serial -> { key, until }

const enabled = () => Boolean(config.headscale.url && config.headscale.apiKey);

async function keyFor(serial) {
  if (!enabled()) throw httpError(404, 'the VPN is not set up on this server');
  const now = Date.now();
  const cached = issued.get(serial);
  if (cached && cached.until - now > 10 * 60 * 1000) return cached.key;

  const until = now + KEY_MINUTES * 60 * 1000;
  let res, body;
  try {
    res = await fetch(`${config.headscale.url}/api/v1/preauthkey`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.headscale.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user: String(config.headscale.userId),
        reusable: false,
        ephemeral: false,
        expiration: new Date(until).toISOString(),
        aclTags: [config.headscale.tag],
      }),
      signal: AbortSignal.timeout(10000),
    });
    body = await res.json().catch(() => ({}));
  } catch (e) {
    throw httpError(502, `VPN server not reachable (${e.message})`);
  }
  const key = body?.preAuthKey?.key;
  if (!res.ok || !key) throw httpError(502, `VPN server refused the key (${res.status} ${body?.message || ''})`.trim());
  issued.set(serial, { key, until });
  return key;
}

module.exports = { enabled, keyFor, loginServer: () => config.headscale.url };
