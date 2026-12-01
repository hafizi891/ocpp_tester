'use strict';

// Run against disposable test data with PLAYWRIGHT_MODULE_PATH pointing to playwright-core.
const assert = require('node:assert/strict');
const path = require('node:path');
const { startServer, until } = require('../test/helpers');
const { SimCharger } = require('./sim-charger');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright-core');

(async () => {
  const srv = await startServer({ FRONTEND_DIR: path.resolve(__dirname, '../../frontend/dist'), LOAD_CONTROL_S: '2' });
  let browser, sim;
  try {
    const login = await srv.api('POST', '/api/login', { username: 'boss', password: 'boss-password-123' });
    assert.equal(login.status, 200);
    const token = login.data.token;
    // Typed-in meter readings are hidden until an admin turns on the meter test tools (Setup)
    assert.equal((await srv.api('PATCH', '/api/setup', { meterTestTools: true }, token)).status, 200);
    const home = (await srv.api('POST', '/api/homes', { name: 'Load control check' }, token)).data;
    const charger = (await srv.api('POST', '/api/chargers', { id: 'UI-1', homeId: home.id, maxKw: 22, phases: 3 }, token)).data;
    sim = new SimCharger({ url: srv.ocppUrl, id: 'UI-1', password: charger.password });
    await sim.connect();
    await sim.startSession();
    await sim.meter(0, 0);
    browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(session => localStorage.setItem('cpms-session', JSON.stringify(session)), {
      token, user: login.data.user, expiresAt: login.data.expires_at,
    });
    await page.goto(`${srv.base}/#/homes/${home.id}/load`);
    await page.getByRole('button', { name: 'Save limits', exact: true }).waitFor();
    await page.getByLabel(/Keep this home under its limit/).check();
    await page.getByLabel('Site limit (kW)', { exact: true }).fill('40');
    const summary = page.locator('summary').filter({ hasText: 'Data freshness, sharing and phase limits' });
    await summary.focus();
    await summary.press('Enter');
    await page.getByLabel('Charger power reading expires after (seconds)', { exact: true }).fill('121');
    await page.getByLabel('Sharing turn (minutes)', { exact: true }).fill('2');
    await page.getByLabel(/Reserve extra power for a rising/).check();
    await page.getByLabel(/Limit each supply phase/).check();
    for (const p of ['L1', 'L2', 'L3']) await page.getByLabel(`${p} supply limit (kW)`, { exact: true }).fill('14');
    // Wiring is available after the first enabled round lists the charger.
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/homes/${home.id}/load`));
    await page.getByRole('button', { name: 'Save limits', exact: true }).click();
    assert.equal((await saved).status(), 200);
    await page.getByLabel(/UI-1: supply phase/).selectOption('L1');
    const savedAgain = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/homes/${home.id}/load`));
    await page.getByRole('button', { name: 'Save limits', exact: true }).click();
    assert.equal((await savedAgain).status(), 200);
    await page.getByLabel('Meter now (kW)', { exact: true }).fill('6');
    await page.getByLabel('Taken (minutes ago)', { exact: true }).fill('0');
    for (const p of ['L1', 'L2', 'L3']) await page.getByLabel(`${p} grid import (kW)`, { exact: true }).fill('2');
    const reading = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/load/reading'));
    await page.getByRole('button', { name: 'Add reading', exact: true }).click();
    assert.equal((await reading).status(), 200);
    await page.getByRole('columnheader', { name: 'Accepted kW', exact: true }).waitFor();
    // The predictive shadow panel: per-phase table and predicted next to live limits
    await page.getByRole('heading', { name: 'Predictive check', exact: true }).waitFor();
    await page.getByRole('rowheader', { name: 'Budget for the cars', exact: true }).waitFor();
    await page.getByRole('columnheader', { name: 'Predicted kW', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Show control history', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh history', exact: true }).waitFor();
    await until(async () => await page.locator('#load-history tbody tr').count() > 0);
    await page.getByRole('button', { name: 'Refresh history', exact: true }).click();
    await page.getByRole('button', { name: 'Hide control history', exact: true }).click();
    await page.getByRole('button', { name: 'Make a meter key', exact: true }).click();
    await page.getByRole('button', { name: 'Done', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Copy key', exact: true }).click();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await page.getByText('No meter keys yet.', { exact: true }).waitFor();

    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `Page overflow at ${width}px`);
      if (process.env.SCREENSHOT_DIR) await page.locator('section[aria-labelledby="h-predictive"]').screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `predictive-${width}.png`) });
      await page.getByRole('button', { name: 'Save limits', exact: true }).focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      assert.ok(await page.getByRole('button', { name: 'Save limits', exact: true }).evaluate(el => getComputedStyle(el).outlineStyle !== 'none'));
    }
    // A failed refresh keeps existing history visible and provides a real retry control.
    await page.route('**/load/history?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"History unavailable for this check"}' }));
    await page.getByRole('button', { name: 'Show control history', exact: true }).click();
    await page.getByText('History unavailable for this check', { exact: true }).waitFor();
    await page.unroute('**/load/history?*');
    await page.getByRole('button', { name: /Try again|Retry/ }).click();
    await until(async () => await page.locator('#load-history tbody tr').count() > 0);
    await page.getByLabel(/Keep this home under its limit/).uncheck();
    const disabled = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/homes/${home.id}/load`));
    await page.getByRole('button', { name: 'Save limits', exact: true }).click();
    assert.equal((await disabled).status(), 200);
    await page.getByText('Site limit is off', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS: real API save, phase settings, timestamped readings, accepted limits, history refresh/retry, meter key lifecycle, keyboard focus, 375/768/1280px overflow, disable cleanup; no browser errors.');
  } finally {
    await browser?.close();
    await sim?.close();
    await srv.stop();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
