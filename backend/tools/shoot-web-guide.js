'use strict';
// Run with PLAYWRIGHT_MODULE_PATH pointing to playwright-core and a test database URL, like check-load-ui.js.
// Rebuilds docs/images/web after a dashboard change; then regenerate docs/WEB_APP_GUIDE.docx.
// Stages a small fleet on a disposable server and photographs every dashboard page for the web guide.
const path = require('node:path'); const fs = require('node:fs'); const http = require('node:http');
const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(ROOT, 'docs/images/web');
const { startServer, until } = require(path.join(ROOT, 'backend/test/helpers'));
const { SimCharger } = require(path.join(ROOT, 'backend/tools/sim-charger'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const A_ID = 'E1W125K100042', B_ID = 'E1W125K100057', P_ID = 'E1W125K100099';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const fake = http.createServer((req, res) => {
    const json = (s, b) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
    let body = ''; req.on('data', d => body += d); req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/login') return json(200, { token: 't' });
      if (u.pathname === '/stations') return json(200, { data: [{ station_code: 'NE=103103854', station_name: 'Taman Melati 12', station_address: '12 Jalan Melati 3, Ampang' }] });
      if (u.pathname === '/meters/latest') return json(200, { data: [{ dev_id: '1000000073949186', station_code: 'NE=103103854', dev_name: 'Meter-1', active_power_w: -9500, phases: { a: { active_power_w: -3200 }, b: { active_power_w: -3150 }, c: { active_power_w: -3150 } }, import_kwh_total: 4881.75, export_kwh_total: 10756.58, collect_time: new Date(Date.now() - 90000).toISOString(), age_seconds: 90, stale: false }] });
      json(404, {});
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const srv = await startServer({ FRONTEND_DIR: path.join(ROOT, 'frontend/dist'), API_SOLAR_URL: `http://127.0.0.1:${fake.address().port}`, API_SOLAR_EMAIL: 'a@b.c', API_SOLAR_PASSWORD: 'x', API_SOLAR_POLL_S: '10', LOAD_CONTROL_S: '30' });
  let browser; const sims = [];
  try {
    const login = await srv.api('POST', '/api/login', { username: 'boss', password: 'boss-password-123' });
    const T = login.data.token;
    const post = async (p, b) => { const r = await srv.api('POST', p, b, T); if (r.status >= 300) console.log('  !', p, r.status, JSON.stringify(r.data)); return r.data; };
    const put = async (p, b) => { const r = await srv.api('PUT', p, b, T); if (r.status >= 300) console.log('  !', p, r.status, JSON.stringify(r.data)); return r.data; };

    const A = await post('/api/homes', { name: 'Taman Melati 12', address: '12 Jalan Melati 3, Ampang', stationCode: 'NE=103103854', tariffPerKwh: 0.52 });
    const B = await post('/api/homes', { name: 'Bandar Seri Putra 9', address: '20 Jalan Seri Putra 9/4c, Bandar Seri Putra', tariffPerKwh: 0.45 });
    await post('/api/homes', { name: 'Bukit Jelutong 5', address: '5 Jalan Jelutong U8/2, Shah Alam', tariffPerKwh: 0.52 });
    const ca = await post('/api/chargers', { id: A_ID, homeId: A.id, maxKw: 22, phases: 3 });
    const cb = await post('/api/chargers', { id: B_ID, homeId: B.id, maxKw: 7.4, phases: 1 });
    await put(`/api/homes/${A.id}/id-tags/04A1B2C3D4`, { status: 'Accepted', note: "Farah's card" });
    await post(`/api/homes/${A.id}/car-profiles`, { name: 'Night charge', maxKw: 7, phases: 3, schedule: { type: 'daily', start: '22:00', end: '07:00' } });
    await post(`/api/homes/${A.id}/car-profiles`, { name: 'Daytime solar', maxKw: 11, phases: 3, schedule: { type: 'always' } });
    await post('/api/users', { username: 'farah', role: 'driver', homes: [A.id], password: 'Farah-pass-123', email: 'farah@example.com', idTag: '04A1B2C3D4' });
    await post('/api/users', { username: 'ali', role: 'technician', homes: [A.id, B.id], password: 'Ali-pass-123' });
    await post('/api/users', { username: 'desk', role: 'viewer', password: 'Desk-pass-123' });
    await post(`/api/homes/${A.id}/load`, { enabled: true, siteLimitKw: 20, fallbackKw: 6, minCushionKw: 2 });

    // Charger A: one finished session this morning, then a car charging now at 7 kW
    const simA = new SimCharger({ url: srv.ocppUrl, id: A_ID, password: ca.password, idTag: '04A1B2C3D4' }); sims.push(simA);
    await simA.connect();
    await simA.startSession();
    await simA.meter(9400, 7000, new Date(Date.now() - 2 * 3600000).toISOString());
    await simA.stopSession();
    await sleep(500);
    await simA.startSession();
    await simA.status(1, 'Charging');
    for (let k = 3; k >= 0; k--) await simA.meter(600, 7000 + k * 40, new Date(Date.now() - k * 60000).toISOString());
    // Charger B: was online, now offline
    const simB = new SimCharger({ url: srv.ocppUrl, id: B_ID, password: cb.password }); await simB.connect(); await sleep(300); simB.close();
    // An installer's new charger, not yet approved
    const simP = new SimCharger({ url: srv.ocppUrl, id: P_ID, password: 'installer-set-pw' }); sims.push(simP);
    await simP.connect().catch(e => console.log('  pending connect:', e.message));

    console.log('staged; waiting for the operations scan and a few meter samples');
    await sleep(36000);
    await simA.meter(120, 7020);

    browser = await chromium.launch({ headless: true });
    const shoot = async (ctx, name, url, opts = {}) => {
      const page = await ctx.newPage({ viewport: { width: 1000, height: 820 } });
      await page.goto(`${srv.base}/${url}`);
      await page.waitForLoadState('networkidle');
      if (opts.wait) await opts.wait(page);
      await sleep(opts.settle || 1200);
      if (opts.open) { await page.getByRole('button', { name: opts.open }).click(); await sleep(1500); await page.locator(opts.part).screenshot({ path: path.join(OUT, `${name}.png`) }); }
      else if (opts.dialog) { await page.getByRole('button', { name: opts.dialog, exact: true }).click(); await sleep(600); await page.locator('dialog[open]').screenshot({ path: path.join(OUT, `${name}.png`) }); }
      else await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: !opts.viewportOnly });
      console.log('  shot', name);
      await page.close();
    };
    const session = (user, token, expiresAt) => ({ token, user, expiresAt });
    const staff = await browser.newContext({ deviceScaleFactor: 1.5 });
    await staff.addInitScript(s => localStorage.setItem('cpms-session', JSON.stringify(s)), session(login.data.user, T, login.data.expires_at));
    const plain = await browser.newContext({ deviceScaleFactor: 1.5 });
    await shoot(plain, 'sign-in', '', { viewportOnly: true });
    await shoot(staff, 'overview', '#/', { wait: p => p.getByRole('heading', { name: 'Operations overview' }).waitFor() });
    await shoot(staff, 'chargers', '#/chargers', { wait: p => p.getByRole('heading', { name: 'All chargers' }).waitFor() });
    await shoot(staff, 'alerts', '#/alerts', { wait: p => p.getByRole('heading', { name: 'Alerts' }).waitFor() });
    await shoot(staff, 'homes', '#/homes', { wait: p => p.getByRole('heading', { name: 'Homes' }).waitFor() });
    await shoot(staff, 'home-chargers', `#/homes/${A.id}`, { wait: p => p.getByRole('heading', { name: 'Taman Melati 12' }).waitFor() });
    await shoot(staff, 'home-sessions', `#/homes/${A.id}/sessions`, { wait: p => p.getByRole('tab', { name: 'Sessions' }).waitFor().catch(() => {}) });
    await shoot(staff, 'home-energy', `#/homes/${A.id}/energy`);
    await shoot(staff, 'home-cards', `#/homes/${A.id}/cards`);
    await shoot(staff, 'home-profiles', `#/homes/${A.id}/profiles`);
    await shoot(staff, 'home-site-limit', `#/homes/${A.id}/load`, { wait: p => p.getByText('Predictive check').waitFor({ timeout: 20000 }).catch(() => {}), settle: 2500 });
    await shoot(staff, 'home-control-history', `#/homes/${A.id}/load`, { wait: p => p.getByText('Predictive check').waitFor({ timeout: 20000 }).catch(() => {}), open: 'Show control history', part: '#load-history' });
    await shoot(staff, 'home-activity', `#/homes/${A.id}/activity`);
    await shoot(staff, 'edit-home', `#/homes/${A.id}`, { dialog: 'Edit home', wait: p => p.getByRole('heading', { name: 'Taman Melati 12' }).waitFor() });
    await shoot(staff, 'charger', `#/chargers/${A_ID}`, { wait: p => p.getByText('Settings on the charger').waitFor({ timeout: 20000 }).catch(() => {}), settle: 2500 });
    await shoot(staff, 'charger-offline', `#/chargers/${B_ID}`, { viewportOnly: true });
    await shoot(staff, 'users', '#/users');
    await shoot(staff, 'activity', '#/activity');
    await shoot(staff, 'setup', '#/setup');
    const owner = await srv.api('POST', '/api/login', { username: 'farah', password: 'Farah-pass-123' });
    const ownerCtx = await browser.newContext({ deviceScaleFactor: 1.5 });
    await ownerCtx.addInitScript(s => localStorage.setItem('cpms-session', JSON.stringify(s)), session(owner.data.user, owner.data.token, owner.data.expires_at));
    await shoot(ownerCtx, 'homeowner', '#/', { wait: p => p.getByRole('heading', { name: 'Taman Melati 12' }).waitFor() });
    console.log('done');
  } finally { await browser?.close(); sims.forEach(s => s.close?.()); await srv.stop(); fake.close(); }
})().catch(e => { console.error(e); process.exit(1); });
