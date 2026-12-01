'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { startServer, until } = require('../test/helpers');
const { SimCharger } = require('./sim-charger');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright-core');

(async () => {
  const srv = await startServer({ FRONTEND_DIR: path.resolve(__dirname, '../../frontend/dist') });
  let browser, sim;
  try {
    const login = (await srv.api('POST', '/api/login', { username: 'boss', password: 'boss-password-123' })).data;
    const token = login.token;
    const home = (await srv.api('POST', '/api/homes', { name: 'Operations browser check' }, token)).data;
    const a = (await srv.api('POST', '/api/chargers', { id: 'CHECK-1', homeId: home.id, maxKw: 22 }, token)).data;
    await srv.api('POST', '/api/chargers', { id: 'CHECK-2', homeId: home.id, maxKw: 7.4 }, token);
    sim = new SimCharger({ url: srv.ocppUrl, id: 'CHECK-1', password: a.password });
    await sim.connect();
    await sim.startSession();
    for (const [ago, watts] of [[80, 2000], [60, 3000], [40, 4000], [20, 3500], [0, 3600]]) {
      await sim.meter(100, watts, new Date(Date.now() - ago * 1000).toISOString());
      const r = await srv.api('GET', '/api/operations', undefined, token);
      assert.equal(r.status, 200, JSON.stringify(r.data));
    }
    await sim.call('MeterValues', { connectorId: 1, transactionId: sim.transactionId, meterValue: [{ timestamp: new Date().toISOString(), sampledValue: [
      { measurand: 'Power.Active.Import', value: '3600', unit: 'W' },
      { measurand: 'Energy.Active.Import.Register', value: '500', unit: 'Wh' },
      ...['L1', 'L2', 'L3'].flatMap(phase => [{ measurand: 'Voltage', phase, value: '230', unit: 'V' }, { measurand: 'Current.Import', phase, value: '5.2', unit: 'A' }]),
    ] }] });
    await srv.api('POST', `/api/homes/${home.id}/load`, { enabled: true, siteLimitKw: 40 }, token);
    await srv.api('POST', `/api/homes/${home.id}/load/reading`, { kw: 9 }, token);
    browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(s => localStorage.setItem('cpms-session', JSON.stringify(s)), { token, user: login.user, expiresAt: login.expires_at });
    await page.goto(srv.base);
    await page.getByRole('heading', { name: 'Operations overview', exact: true }).waitFor();
    await page.getByText('Homes right now', { exact: true }).waitFor();
    // The charger graph and meter live on each home's Energy tab, not on the overview
    assert.equal(await page.getByLabel('Charger for graph and meter', { exact: true }).count(), 0);
    await page.goto(`${srv.base}/#/homes/${home.id}/energy`);
    await page.getByRole('img', { name: /CHECK-1 measured power/ }).waitFor();
    assert.equal(await page.getByRole('meter').count(), 3);
    await page.getByRole('button', { name: '6 h', exact: true }).click();
    await page.getByRole('button', { name: '24 h', exact: true }).click();
    await page.getByRole('button', { name: '1 h', exact: true }).click();
    await page.locator('summary').filter({ hasText: 'View power readings' }).click();
    await until(async () => await page.locator('.ops-data tbody tr').count() > 1);
    await page.getByLabel('Charger for graph and meter', { exact: true }).selectOption('CHECK-2');
    await page.getByText('No recorded power readings in this period', { exact: true }).waitFor();
    await page.getByLabel('Charger for graph and meter', { exact: true }).selectOption('CHECK-1');
    await page.getByRole('img', { name: /CHECK-1 measured power/ }).waitFor();
    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `Home energy overflow at ${width}`);
    }
    await page.goto(srv.base);
    await page.getByText('Homes right now', { exact: true }).waitFor();
    for (const width of [375, 768, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `Overview overflow at ${width}`);
      await page.getByRole('button', { name: 'Refresh operations', exact: true }).focus();
      await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
      assert.ok(await page.getByRole('button', { name: 'Refresh operations', exact: true }).evaluate(el => getComputedStyle(el).outlineStyle !== 'none'));
    }
    await page.screenshot({ path: path.join(os.tmpdir(), 'solgrid-operations-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 375, height: 900 });
    await page.screenshot({ path: path.join(os.tmpdir(), 'solgrid-operations-mobile.png'), fullPage: true });
    await page.getByRole('link', { name: 'Offline 1 Not connected to SolGrid', exact: false }).click();
    await page.getByRole('heading', { name: 'All chargers', exact: true }).waitFor();
    assert.equal(await page.getByLabel('Charger state', { exact: true }).inputValue(), 'offline');
    await page.getByRole('link', { name: 'CHECK-2', exact: true }).waitFor();
    await page.getByLabel('Charger state', { exact: true }).selectOption('');
    await page.getByLabel('Find charger', { exact: true }).fill('CHECK-1');
    await page.getByText('1 of 2 chargers', { exact: true }).waitFor();
    await page.getByLabel('Home', { exact: true }).selectOption(String(home.id));
    await page.getByLabel('Find charger', { exact: true }).fill('missing');
    await page.getByText('No chargers match these filters', { exact: true }).waitFor();
    await page.getByLabel('Find charger', { exact: true }).fill('');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'Charger table page overflow');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Alerts', exact: true }).click();
    await page.getByRole('heading', { name: 'Alerts', exact: true }).waitFor();
    const incident = page.locator('.ops-alert-list > li').filter({ has: page.getByRole('link', { name: 'CHECK-2', exact: true }) });
    await incident.getByRole('button', { name: 'Acknowledge', exact: true }).click();
    await incident.getByText(/Acknowledged by boss/).waitFor();
    await incident.getByRole('combobox').selectOption('boss');
    await incident.getByText(/Assigned to boss/).waitFor();
    await page.getByLabel('Severity', { exact: true }).selectOption('critical');
    await page.getByText('No open alerts', { exact: true }).waitFor();
    await page.getByLabel('Severity', { exact: true }).selectOption('');
    await page.getByLabel('Alert status', { exact: true }).selectOption('recovered');
    await page.getByLabel('Alert status', { exact: true }).selectOption('open');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Homes', exact: true }).click();
    await page.getByRole('heading', { name: 'Homes', exact: true }).waitFor();
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await page.getByRole('heading', { name: 'Operations overview', exact: true }).waitFor();
    await page.route('**/api/operations', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Operations unavailable for browser check"}' }));
    await page.getByRole('button', { name: 'Refresh operations', exact: true }).click();
    await page.getByText('Operations unavailable for browser check', { exact: true }).waitFor();
    await page.unroute('**/api/operations');
    await page.getByRole('button', { name: /Try again|Retry/ }).click();
    await page.getByText('Homes right now', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS: overview without charger graphs; home Energy tab with real recorded graph, three phase meters, graph ranges/data/empty state, charger filters and KPI links, acknowledge/assign/severity/recovery filters, homes navigation, API retry, keyboard focus and 375/768/1440 px overflow; no browser errors.');
    console.log(`Screenshots: ${path.join(os.tmpdir(), 'solgrid-operations-desktop.png')} and ${path.join(os.tmpdir(), 'solgrid-operations-mobile.png')}`);
  } finally { await browser?.close(); await sim?.close(); await srv.stop(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
