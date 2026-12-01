const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { server, openPage, readState } = require('./manual-offers.cjs');

const oldDate = '2026-11-15';
const newDate = '2026-12-01';
const services = ['المزرعة', 'ببجي موبايل', 'ببجي الكورية', 'ببجي العالمية', 'فودافون كاش', 'نتفلكس', 'فري فاير', 'روبلوكس', 'جوكر', 'خدمة إضافية'];
const tx = (id, fields = {}) => ({
  id, date: oldDate, item: services[1], offer: '120 شدة', paid: 100, deducted: 70, quantity: 1,
  createdAt: '2026-11-15T10:00:00Z', updatedAt: '2026-11-15T10:00:00Z', note: 'دفعة اختبار', ...fields
});

async function signedInBatch(browser, url) {
  const page = await openPage(browser, url + '/?signed-in', 390);
  await page.getByText('Test user', { exact: true }).first().waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.getElementById('view-add').classList.contains('active'));
  const dbName = 'mox-v4-manual-test';
  await page.evaluate(({ dbName, rows }) => new Promise((resolve, reject) => {
    const open = indexedDB.open(dbName);
    open.onsuccess = () => {
      const db = open.result;
      const write = db.transaction('kv', 'readwrite');
      const store = write.objectStore('kv');
      const request = store.get('state');
      request.onsuccess = () => store.put({ ...request.result, transactions: rows }, 'state');
      write.oncomplete = () => { db.close(); resolve(); };
      write.onabort = () => reject(write.error);
    };
    open.onerror = () => reject(open.error);
  }), { dbName, rows: Array.from({ length: 525 }, (_, index) => tx('batch-' + index)) });
  await page.reload();
  await page.getByText('Test user', { exact: true }).first().waitFor({ state: 'attached' });
  await page.locator('.mobile-nav [data-view="history"]').click();
  await page.locator('#historySelectModeBtn').click();
  await page.locator('#historySelectAllBtn').filter({ hasText: '525' }).click();
  await page.locator('#historyBulkDate').fill(newDate);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#historyApplyDateBtn').click();
  await page.waitForFunction(() => window.savedBatches?.length === 2);
  assert.deepEqual(await page.evaluate(() => window.savedBatches.map(batch => batch.length)), [400, 125]);
  assert.ok((await readState(page, dbName)).transactions.every(row => row.date === newDate));
  await page.close();
}

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const fixtures = {
      profit_calculator_presets_v7: services.map((item, index) => ({ id: 'preset-' + index, item, offer: index === 1 ? '120 شدة' : 'الباقة الأولى', paid: 100, deducted: 70 })),
      profit_calculator_rows_v7: [
        tx('record-a'), tx('record-b'), tx('record-c', { item: services[0], note: 'معاملة مختلفة' }),
        tx('archived', { archived: true })
      ]
    };
    const page = await openPage(browser, url, 390, fixtures);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const $ = id => page.locator('#' + id);
    await $('moxLocalModeBtn').click();
    await $('view-add').waitFor();
    await $('cashierPaneCart').waitFor();
    const positions = await $('cashierServiceChips').evaluate(el => ({
      rows: new Set([...el.children].map(child => Math.round(child.getBoundingClientRect().top))).size,
      width: el.clientWidth, scrollWidth: el.scrollWidth
    }));
    assert.equal(positions.rows, 2);
    assert.ok(positions.scrollWidth > positions.width);
    await $('cashierServiceEnd').click();
    await page.waitForFunction(() => document.getElementById('cashierServiceChips').scrollLeft < -40);
    await $('cashierServiceStart').click();
    await page.waitForFunction(() => document.getElementById('cashierServiceChips').scrollLeft === 0);
    if (process.env.TEST_OUTPUT_DIR) {
      await fs.mkdir(process.env.TEST_OUTPUT_DIR, { recursive: true });
      await page.locator('#toastHost').evaluate(host=>host.replaceChildren());
      await page.screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'cashier-mobile.png'), animations: 'disabled' });
    }
    await $('recentPresets').locator('[data-favorite-preset="preset-1"]').click();
    await $('cashierFavoriteFilter').click();
    assert.equal(await $('recentPresets').locator('[data-preset-id]').count(), 1);
    await $('recentPresets').locator('[data-preset-id="preset-1"]').click();
    await $('cashierFloatReview').click();
    assert.equal(await $('addProfitPreview').textContent(), '30.00');
    await $('quickCart').locator('[data-cart-action="remove"]').click();
    await $('cashierFavoriteFilter').click();

    await page.locator('.mobile-nav [data-view="history"]').click();
    await $('historySearch').fill('اختبار ١٢٠');
    assert.equal(await $('historyBody').locator('[data-history-id]').count(), 2);
    await $('historySelectModeBtn').click();
    await $('historySelectVisibleBtn').click();
    assert.match(await $('historyBulkCount').textContent(), /2 عملية/);
    await $('historyClearSelectionBtn').click();
    await $('historyBody').locator('[data-history-select="record-a"]').check();
    assert.match(await $('historySelectionJump').textContent(), /1 محددة/);
    await $('historySelectFilteredBtn').click();
    await $('historyBulkDate').fill(newDate);
    if (process.env.TEST_OUTPUT_DIR) await page.screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'history-mobile.png'), animations: 'disabled' });
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      window.abortHistory = true;
      IDBObjectStore.prototype.put = function (...args) {
        const result = put.apply(this, args);
        if (window.abortHistory && args[1] === 'state' && args[0].transactions.some(row => row.id === 'record-a' && row.date === '2026-12-01')) {
          window.abortHistory = false;
          this.transaction.abort();
        }
        return result;
      };
    });
    page.once('dialog', dialog => dialog.accept());
    await $('historyApplyDateBtn').click();
    await page.getByText(/تعذّر نقل التاريخ/).waitFor();
    assert.ok((await readState(page)).transactions.every(row => row.date === oldDate));
    assert.match(await $('historyBulkCount').textContent(), /2 عملية/);
    page.once('dialog', dialog => dialog.accept());
    await $('historyApplyDateBtn').click();
    await page.getByText(/تم تغيير تاريخ 2 عملية/).waitFor();
    let state = await readState(page);
    assert.deepEqual(state.transactions.map(row => row.date), [newDate,newDate,oldDate,oldDate]);
    await $('toastHost').getByRole('button', { name: 'تراجع', exact: true }).click();
    await page.getByText(/تم استرجاع التاريخ الأصلي/).waitFor();
    state = await readState(page);
    assert.ok(state.transactions.every(row => row.date === oldDate));
    assert.ok(state.transactions.find(row => row.id==='record-a').updatedAt > fixtures.profit_calculator_rows_v7[0].updatedAt);

    await $('historyBody').locator('[data-edit="record-a"]').click();
    await $('editTxPaid').fill('125');
    assert.match(await $('editTxProfit').textContent(), /55.00/);
    await $('saveEditTxBtn').click();
    await $('editTransactionDialog').waitFor({ state: 'hidden' });
    await $('historyBody').locator('[data-details="record-a"]').click();
    await $('transactionDetailsDialog').getByRole('button', { name: 'نسخ لعملية جديدة' }).click();
    assert.equal(await $('manualPaid').inputValue(), '125');
    assert.equal(await $('manualNote').inputValue(), '');
    assert.equal(await $('manualSavePreset').isChecked(), false);
    await $('cashierTabAmount').click();
    await $('amountOnlyInput').fill('55');
    await $('amountOnlyNote').fill('مبلغ وارد للاختبار');
    await $('saveAmountOnlyBtn').click();
    await page.getByText(/العملية جاهزة للتصنيف/).waitFor();
    await page.locator('.mobile-nav [data-view="history"]').click();
    await $('historySearch').fill('مبلغ وارد للاختبار');
    await $('historyBody').getByRole('button', { name: 'تصنيف', exact: true }).click();
    await $('editTxItem').fill(services[2]);
    await $('editTxOffer').fill('عرض محفظة');
    await $('saveEditTxBtn').click();
    await $('editTransactionDialog').waitFor({ state: 'hidden' });
    assert.equal((await readState(page)).transactions.find(row => row.note==='مبلغ وارد للاختبار').classificationStatus, 'classified');
    await page.reload();
    await $('moxLocalModeBtn').click();
    await $('view-add').waitFor();

    for (const width of [320,390,768,900,1024,1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `cashier width ${width}`);
      const navigation = width <= 900 ? '.mobile-nav [data-view="history"]' : '.nav-item[data-view="history"]';
      await page.locator(navigation).click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `history width ${width}`);
      await page.locator(width <= 900 ? '#mobileNavAddBtn' : '#globalAddBtn').click();
    }
    if (process.env.TEST_OUTPUT_DIR) await page.screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'cashier-desktop.png'), animations: 'disabled' });
    await $('cashierTabWallet').click();
    await $('walletMessages').fill('Dec 1, 2026 1:15:30 PM: Received EGP100 from 01000000000 Ref: 98765 Available Balance: 500');
    await $('analyzeWalletBtn').click();
    await $('walletPreviewWrap').waitFor();
    await page.locator('.nav-item[data-view="today"]').click();
    await page.setViewportSize({ width: 390, height: 900 });
    await $('dashboardSmart').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'shared dashboard fits phone');
    assert.deepEqual(errors, []);
    await signedInBatch(browser, url);
    console.log('Responsive workspace: mobile launch, two-row services, shared tools, history move and undo, rollback, 525 cloud updates and six widths passed.');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => server.close());
