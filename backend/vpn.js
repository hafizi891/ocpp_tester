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

// Pis on the VPN, by hostname (each Pi joins with its own hostname, tagged for Pis). Asked at
// most once a minute; when Headscale cannot be reached the last answer is kept, or null.
let nodes = null;
let nodesAt = 0;
let asking = null;

async function piNodes() {
  if (!enabled()) return null;
  if (Date.now() - nodesAt < 60 * 1000) return nodes;
  asking ||= (async () => {
    try {
      const res = await fetch(`${config.headscale.url}/api/v1/node`, {
        headers: { Authorization: `Bearer ${config.headscale.apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      const body = await res.json();
      if (!res.ok || !Array.isArray(body?.nodes)) throw new Error(`HTTP ${res.status}`);
      const map = new Map();
      for (const n of body.nodes) {
        if (!(n.tags || []).includes(config.headscale.tag)) continue;
        map.set(n.name, {
          online: n.online === true,
          ip: (n.ipAddresses || []).find(a => a.includes('.')) || '',
          lastSeen: n.lastSeen || null,
        });
      }
      nodes = map;
    } catch {
      // keep the last answer; the site list shows the VPN as unknown when there is none
    }
    nodesAt = Date.now();
    asking = null;
    return nodes;
  })();
  return asking;
}

module.exports = { enabled, keyFor, piNodes, loginServer: () => config.headscale.url };
