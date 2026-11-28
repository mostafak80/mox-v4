const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { server, openPage } = require('./manual-offers.cjs');
const mox1Document = page => page.frames().find(item => new URL(item.url()).pathname.endsWith('/mox1/index.html'));

async function verifyEngine() {
  const { parseMessages, calculate, DEFAULT_SETTINGS, FALLBACK_RATES } = await import('../mox1/engine.js');
  const purchase = (card, amount, currency, balance, due = '') => `شراء إنترنت
عبر: *${card}, Visa
ب: ${amount} ${currency}
من: Test Store
الرصيد المتبقى: ${balance} SAR
${due ? 'إجمالى المبلغ المستحق: ' + due + ' SAR' : ''}
فى: 20/05/26 22:07`;
  const { entries, skipped } = parseMessages([
    'رسالة غير مفهومة',
    purchase('١٢٣٤', '١٢٫٥٠', 'SAR', 500),
    purchase(1234, 125, 'JPY', 490, 150),
    purchase(4567, 175, 'JPY', 450, 25),
    `مشتريات إنترنت
المبلغ: 10,50 USD
البطاقة: *1234
في: Legacy Store
بتاريخ: 13/02/26 11:22
من حساب رقم: 123456`,
    `Amount: 9.50 USD
Merchant: Example
Card: *4567
Date: 20/05/26 22:25`
  ].join('\n'));
  assert.equal(skipped.length, 1);
  assert.equal(entries[0].amount, 12.5);
  assert.equal(entries[1].due_sar, 10);
  assert.equal(entries[1].due_sar_original, 150);
  assert.equal(entries[2].due_sar, 25);
  assert.equal(entries[3].merchant, 'Legacy Store');
  assert.equal(entries[3].account, '123456');
  assert.equal(entries[3].amount, 10.5);
  assert.equal(entries[4].merchant, 'Example');
  const fixed = calculate(entries[3], DEFAULT_SETTINGS, FALLBACK_RATES);
  assert.equal(fixed.fixed_sar, 40.44);
  assert.equal(fixed.fixed_egp, 566.16);
}

async function verifyCloudMerging() {
  const { applyCloudRecords, seedCloudState, trackCloudChanges, acknowledgeCloudRecords } = await import('../mox1/sync-state.js');
  const settings = { sarToEgp: 14, egpPerUsd: 53 };
  const row = { id: 'old/record', type: 'deduct', amount: 2, fixedSAR: 2, raw: 'private draft' };
  let local = seedCloudState({ history: [row], settings }, settings);
  const [seed] = Object.values(local.cloud.pending);
  assert.equal(Object.hasOwn(seed.row, 'raw'), false);
  const deletion = { ...seed, row: null, revision: { at: 15, id: 'other' } };
  local = applyCloudRecords(local, [deletion]);
  assert.equal(local.history.length, 0);
  assert.equal(Object.keys(local.cloud.pending).length, 0);
  local = trackCloudChanges(local, { ...local, history: [row] }, { at: 11, id: 'this' });
  const [restored] = Object.values(local.cloud.pending);
  assert.equal(restored.revision.at, 16);
  local = acknowledgeCloudRecords(applyCloudRecords(local, [deletion]), [seed]);
  assert.equal(local.history.length, 1);
  assert.equal(Object.keys(local.cloud.pending).length, 1);
  const fresh = seedCloudState({ history: [], settings }, settings);
  assert.equal(applyCloudRecords(fresh, [restored, seed, deletion]).history[0].id, row.id);
}

async function verifyRatesHandler() {
  const { default: handler } = await import('../api/market-rates.js');
  const originalFetch = global.fetch;
  const originalKey = process.env.EXCHANGE_RATE_API_KEY;
  const now = Math.floor(Date.now() / 1000);
  const rates = { USD: 1, EGP: 60, SAR: 3.75, IQD: 1310, MVR: 15.4, JPY: 149.5 };
  const calls = [];
  const payload = { result: 'success', base_code: 'USD', time_last_update_unix: now - 600, time_next_update_unix: now + 1800 };
  const respond = async (method = 'GET', url = '/api/market-rates') => {
    const result = { headers: {} };
    await handler({ method, url }, {
      setHeader: (name, value) => { result.headers[name] = value; },
      status: status => { result.status = status; return { json: body => { result.body = body; } }; }
    });
    return result;
  };
  try {
    process.env.EXCHANGE_RATE_API_KEY = 'test-only-key';
    global.fetch = async url => {
      calls.push(new URL(url).hostname);
      return Response.json({ ...payload, conversion_rates: rates });
    };
    const account = await respond();
    assert.equal(account.status, 200);
    assert.deepEqual(calls, ['v6.exchangerate-api.com']);
    assert.deepEqual(account.body.rates, rates);
    assert.match(account.headers['Vercel-CDN-Cache-Control'], /s-maxage=/);
    assert.equal(JSON.stringify(account).includes('test-only-key'), false);
    calls.length = 0;
    global.fetch = async url => {
      const hostname = new URL(url).hostname;
      calls.push(hostname);
      return hostname === 'v6.exchangerate-api.com' ? Response.json({ result: 'error' }) : Response.json({ ...payload, rates });
    };
    assert.equal((await respond()).status, 200);
    assert.deepEqual(calls, ['v6.exchangerate-api.com', 'open.er-api.com']);
    assert.equal((await respond('GET', '/api/market-rates?bypass=1')).status, 400);
    global.fetch = async () => Response.json({ result: 'error' });
    assert.equal((await respond()).status, 503);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.EXCHANGE_RATE_API_KEY;
    else process.env.EXCHANGE_RATE_API_KEY = originalKey;
  }
}

async function run() {
  await verifyEngine();
  await verifyCloudMerging();
  await verifyRatesHandler();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await openPage(browser, url, 390);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const frame = page.frameLocator('#mox1Frame');
    const element = id => frame.locator('#' + id);
    await page.locator('#moxLocalModeBtn').click();
    await page.evaluate(() => localStorage.setItem('mox1-workspace-v1:mox-v4-db', JSON.stringify({
      history: [], settings: { sarToEgp: 14.75, egpPerUsd: 53 }
    })));
    assert.equal(await page.locator('#mox1Frame').getAttribute('src'), null);
    await page.locator('.mobile-nav [data-view="mox1"]').click();
    await element('messages').waitFor();
    assert.equal(new URL(page.url()).hash, '#mox1');
    if (process.env.TEST_OUTPUT_DIR) {
      await fs.mkdir(process.env.TEST_OUTPUT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'mox1-mobile.png') });
    }
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await element('mox1Workspace').evaluate(el => el.scrollWidth <= innerWidth), true, `Frame fits ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `App fits ${width}px`);
    }
    if (process.env.TEST_OUTPUT_DIR) await page.screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'mox1-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await element('loadExample').click();
    const sample = await element('messages').inputValue();
    const first = sample.split('\n\n')[0];
    await element('messages').fill(`نص غير قابل للتحويل\n\n${sample}\n\n${first}`);
    await frame.getByRole('button', { name: 'تحويل الرسائل', exact: true }).click();
    assert.match(await element('selectionMeta').textContent(), /2 مختارة من 3/);
    assert.match(await element('skippedSummary').textContent(), /1 نص/);
    assert.equal(await frame.locator('[data-result="2"]').isChecked(), false);
    assert.match(await element('selectedSar').textContent(), /^51.74/);
    await frame.locator('[data-result="1"]').uncheck();
    assert.match(await element('selectedSar').textContent(), /^15.15/);
    const resultsCsv = page.waitForEvent('download');
    await element('exportResults').click();
    assert.match((await resultsCsv).suggestedFilename(), /^mox1-results-/);
    await element('saveSelection').click();
    await element('historyList').getByText('متجر تجريبي', { exact: true }).waitFor();
    assert.match(await element('historyBalance').textContent(), /^-15.15/);
    assert.equal(await element('mox1Workspace').evaluate(el => el.scrollWidth <= innerWidth), true);

    await element('tab-results').click();
    assert.equal(await frame.locator('[data-result="0"]').isDisabled(), true);
    await element('tab-history').click();
    await frame.locator('#pane-history [data-open-manual="balance"]').click();
    await element('manualAmount').fill('100');
    await element('manualNote').fill('رصيد يدوي');
    await element('manualSubmit').click();
    await element('historyBalance').filter({ hasText: '84.85' }).waitFor();
    assert.match(await element('historyBalance').textContent(), /^84.85/);
    await element('historyType').selectOption('add');
    assert.match(await element('historyMeta').textContent(), /1 من 2/);
    assert.match(await element('historyBalance').textContent(), /^84.85/);

    const backup = {
      appName: 'MOX-V1 Backup', version: 2,
      data: {
        rateSARToEGP: '15.50',
        history: [{
          id: 'old"record', type: 'add', source: 'manual', savedAt: '2026-05-20T12:00:00Z',
          savedDay: '2026-05-20', currency: 'SAR', amount: 50, fixedSAR: 50, merchant: 'سجل سابق'
        }]
      }
    };
    const file = { name: 'moxx3-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) };
    await element('backupFile').setInputFiles(file);
    await element('historyList').getByText('سجل سابق', { exact: true }).waitFor();
    await element('backupFile').setInputFiles(file);
    await frame.getByText('تم استيراد النسخة. اتضافت 0 عملية للسجل.', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^134.85/);
    await element('historySearch').fill('سجل سابق');
    await frame.locator('.history-record summary').click();
    await frame.locator('[data-delete]').click();
    await frame.locator('.data-tools summary').click();
    await element('undoDelete').click();
    await element('historyList').getByText('سجل سابق', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^134.85/);

    await element('ratePanel').locator('summary').click();
    assert.equal(await element('rateSarEgp').inputValue(), '15.5');
    await element('rateSarEgp').fill('17');
    const next = Math.floor(Date.now() / 1000) + 3600;
    const mockRates = { USD: 1, EGP: 60, SAR: 3.75, IQD: 1310, MVR: 15.4, JPY: 149.5 };
    let apiCalls = 0;
    await page.route('**/api/market-rates', route => {
      apiCalls++;
      return route.fulfill({ json: { rates: mockRates, asOf: (next - 7200) * 1000, next: next * 1000 } });
    });
    await element('refreshRates').click();
    await frame.getByText('تم تحديث أسعار السوق.', { exact: true }).waitFor();
    assert.match(await element('rateSummary').textContent(), /آخر نشر/);
    assert.equal(await element('marketUsdEgp').textContent(), '60.00');
    assert.equal(await element('marketSarEgp').textContent(), '16.00');
    assert.equal(await element('rateSarEgp').inputValue(), '17');
    await element('refreshRates').click();
    await frame.getByText('اتأكدنا إن دي آخر أسعار نشرها المزوّد.', { exact: true }).waitFor();
    assert.equal(apiCalls, 2);
    await page.unroute('**/api/market-rates');
    await page.route('https://open.er-api.com/v6/latest/USD', route => route.fulfill({
      contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
      json: { result: 'success', base_code: 'USD', rates: { ...mockRates, EGP: 63 },
        time_last_update_unix: next - 7000, time_next_update_unix: next }
    }));
    await element('refreshRates').click();
    await frame.getByText('تم تحديث أسعار السوق.', { exact: true }).waitFor();
    assert.equal(await element('marketUsdEgp').textContent(), '63.00');

    await page.locator('.mobile-nav [data-view="today"]').click();
    assert.equal(await page.locator('#view-today').isVisible(), true);
    await page.locator('.mobile-nav [data-view="mox1"]').click();
    await page.reload();
    await page.locator('#moxLocalModeBtn').click();
    await frame.getByText('تحويل الرسائل وسجل الرصيد', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^134.85/);
    assert.match(await element('messages').inputValue(), /متجر تجريبي/);

    await mox1Document(page).evaluate(() => {
      Storage.prototype.setItem = () => { throw new DOMException('Quota exhausted', 'QuotaExceededError'); };
    });
    const history = Array.from({ length: 2321 }, (_, index) => ({
      ...backup.data.history[0], id: `large-${index}`, fixedSAR: 1, amount: 1, note: 'x'.repeat(1300)
    }));
    await element('backupFile').setInputFiles({
      name: 'large-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ history }))
    });
    await frame.getByText('تم استيراد النسخة. اتضافت 2321 عملية للسجل.', { exact: true }).waitFor();
    assert.match(await element('historyMeta').textContent(), /2324 من 2324/);
    await page.reload();
    await page.locator('#moxLocalModeBtn').click();
    await element('tab-history').click();
    assert.match(await element('historyMeta').textContent(), /2324 من 2324/);

    // A signed-in profile never inherits the guest's bank history or draft.
    await page.goto(url + '/?signed-in#mox1');
    await page.getByText('Test user', { exact: true }).first().waitFor({ state: 'attached' });
    await page.waitForFunction(() => document.querySelector('#mox1Frame').dataset.storageScope === 'mox-v4-manual-test');
    await frame.getByText('تحويل الرسائل وسجل الرصيد', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^0.00/);
    assert.equal(await element('messages').inputValue(), '');
    const signedInUrl = url + '/?signed-in#mox1';
    const otherDevice = await openPage(browser, signedInUrl, 390);
    const otherFrame = otherDevice.frameLocator('#mox1Frame');
    const other = id => otherFrame.locator('#' + id);
    const synced = /تمت مزامنة سجل mox 1/;
    await element('mox1CloudStatus').filter({ hasText: synced }).waitFor();
    await other('mox1CloudStatus').filter({ hasText: synced }).waitFor();
    const cloudLedger = history.slice(0, 250);
    await element('backupFile').setInputFiles({
      name: 'sync-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ history: cloudLedger }))
    });
    await element('historyMeta').filter({ hasText: '250 من 250' }).waitFor();
    await element('mox1CloudStatus').filter({ hasText: synced }).waitFor();
    await other('tab-history').click();
    await other('historyMeta').filter({ hasText: '250 من 250' }).waitFor();
    assert.match(await other('historyBalance').textContent(), /^250.00/);

    await mox1Document(otherDevice).evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
      window.dispatchEvent(new Event('offline'));
    });
    await otherFrame.locator('#pane-history [data-open-manual="balance"]').click();
    await other('manualAmount').fill('50');
    await other('manualNote').fill('من جهاز تاني');
    await other('manualSubmit').click();
    await other('historyMeta').filter({ hasText: '251 من 251' }).waitFor();
    assert.match(await element('historyMeta').textContent(), /250 من 250/);
    await mox1Document(otherDevice).evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
      window.dispatchEvent(new Event('online'));
    });
    await element('historyMeta').filter({ hasText: '251 من 251' }).waitFor();
    await other('historySearch').fill('من جهاز تاني');
    await otherFrame.locator('.history-record summary').click();
    await otherFrame.locator('[data-delete]').click();
    await element('historyMeta').filter({ hasText: '250 من 250' }).waitFor();
    await otherFrame.locator('.data-tools summary').click();
    await other('undoDelete').click();
    await element('historyMeta').filter({ hasText: '251 من 251' }).waitFor();

    await element('ratePanel').locator('summary').click();
    await element('rateSarEgp').fill('18');
    await element('rateForm').getByRole('button').click();
    await other('ratePanel').locator('summary').click();
    await otherDevice.waitForFunction(() => document.querySelector('#mox1Frame').contentDocument?.getElementById('rateSarEgp')?.value === '18',
      null, { timeout: 7000 });
    assert.deepEqual(errors, []);
    console.log('mox 1: rates, large backup, account isolation, two devices, offline replay, deletion and settings sync passed.');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => server.close());
