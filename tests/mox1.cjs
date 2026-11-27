const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { server, openPage } = require('./manual-offers.cjs');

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

async function run() {
  await verifyEngine();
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
    const next = Math.floor(Date.now() / 1000) + 3600;
    await page.route('https://open.er-api.com/v6/latest/USD', route => route.fulfill({
      contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
      json: { result: 'success', rates: { USD: 1, EGP: 60, SAR: 3.75 }, time_last_update_unix: next - 7200, time_next_update_unix: next }
    }));
    await element('refreshRates').click();
    await frame.getByText('تم تحديث أسعار السوق.', { exact: true }).waitFor();
    assert.match(await element('rateSummary').textContent(), /آخر تحديث/);

    await page.locator('.mobile-nav [data-view="today"]').click();
    assert.equal(await page.locator('#view-today').isVisible(), true);
    await page.locator('.mobile-nav [data-view="mox1"]').click();
    await page.reload();
    await page.locator('#moxLocalModeBtn').click();
    await frame.getByText('تحويل الرسائل وسجل الرصيد', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^134.85/);
    assert.match(await element('messages').inputValue(), /متجر تجريبي/);

    // A signed-in profile never inherits the guest's bank history or draft.
    await page.goto(url + '/?signed-in#mox1');
    await page.getByText('Test user', { exact: true }).first().waitFor({ state: 'attached' });
    await page.waitForFunction(() => document.querySelector('#mox1Frame').dataset.storageScope === 'mox-v4-manual-test');
    await frame.getByText('تحويل الرسائل وسجل الرصيد', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^0.00/);
    assert.equal(await element('messages').inputValue(), '');
    assert.deepEqual(errors, []);
    console.log('mox 1: parser, mobile and desktop, selection, ledger, backup import, rate refresh and profile isolation passed.');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => server.close());
