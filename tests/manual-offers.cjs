// Run with Playwright installed, using CHROMIUM_PATH for a system Chromium.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const mockLedgers = new Map();
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname.startsWith('/__test-mox1-cloud/')) {
    const uid = pathname.split('/').at(-1);
    if (!mockLedgers.has(uid)) mockLedgers.set(uid, new Map());
    const documents = mockLedgers.get(uid);
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      for (const [id, value] of JSON.parse(Buffer.concat(chunks).toString())) documents.set(id, value);
    }
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify([...documents]));
  }
  const filename = path.resolve(root, pathname === '/' ? 'index.html' : '.' + pathname);
  try {
    if (!filename.startsWith(root + path.sep)) throw new Error('Outside test root');
    const data = await fs.readFile(filename);
    res.setHeader('Content-Type', types[path.extname(filename)] || 'application/octet-stream');
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});

// Stub the remote SDK so the UI exercises real IndexedDB and App code without
// credentials or network access. Capture the writes issued by the sync module.
const sdk = {
  'firebase-app.js': 'export const initializeApp = () => ({}), getApps = () => [];',
  'firebase-auth.js': `
    export const GoogleAuthProvider = class {};
    export const getAuth = () => ({}), setPersistence = async () => {}, browserLocalPersistence = {},
      signInWithPopup = async () => {}, signInWithRedirect = async () => {}, signOut = async () => {},
      getRedirectResult = async () => location.search === '?signed-in' ? { user: { uid: 'manual-test', displayName: 'Test user' } } : null,
      onAuthStateChanged = () => () => {};
  `,
  'firebase-firestore.js': `
    export const getFirestore = () => ({}), initializeFirestore = () => ({}),
      persistentLocalCache = () => ({}), persistentMultipleTabManager = () => ({}),
      collection = (_, ...parts) => parts, doc = (base, ...parts) => Array.isArray(base) ? [...base, ...parts] : parts,
      query = collection, orderBy = collection,
      limit = collection, getDoc = async () => ({ exists: () => false }), getDocs = async () => ({ docs: [] }),
      setDoc = async () => {}, updateDoc = setDoc, deleteDoc = setDoc,
      Timestamp = class {}, serverTimestamp = () => null;
    const ledgerUrl = uid => '/__test-mox1-cloud/' + uid;
    const snapshot = value => ({ data: () => value, exists: () => Boolean(value), metadata: { hasPendingWrites: false } });
    export function onSnapshot(ref, options, callback) {
      if (ref.at(-1) !== 'mox1Ledger') return () => {};
      let previous;
      const read = async () => {
        const text = await (await fetch(ledgerUrl(ref[1]))).text();
        if (text === previous) return;
        previous = text;
        const docs = JSON.parse(text).map(([, value]) => snapshot(value));
        callback({ docs, metadata: { fromCache: false }, docChanges: () => docs.map(doc => ({ doc })) });
      };
      read();
      const timer = setInterval(read, 85);
      return () => clearInterval(timer);
    }
    export function writeBatch() {
      const records = [];
      return {
        set: (path, data) => {
          if (path[2] === 'mox1Ledger' && Object.getPrototypeOf(data) !== Object.prototype) {
            throw new Error('Firestore rejects objects created in the iframe realm');
          }
          records.push({ path, data });
        },
        commit: async () => {
          if (records[0]?.path[2] === 'mox1Ledger') {
            await fetch(ledgerUrl(records[0].path[1]), { method: 'POST',
              body: JSON.stringify(records.map(({ path, data }) => [path.at(-1), data])) });
          } else (window.savedBatches ??= []).push(records);
        }
      };
    }
  `
};

async function openPage(browser, url, width, initialData) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  await page.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.origin === new URL(url).origin) return route.continue();
    const stub = target.hostname === 'www.gstatic.com' && sdk[path.basename(target.pathname)];
    return stub ? route.fulfill({ contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body: stub }) : route.abort();
  });
  if (initialData) {
    await page.addInitScript(data => {
      for (const [key,value] of Object.entries(data)) localStorage.setItem(key, JSON.stringify(value));
    }, initialData);
  }
  await page.goto(url);
  return page;
}

function readState(page, dbName = 'mox-v4-db') {
  return page.evaluate(async dbName => {
    const request = indexedDB.open(dbName);
    const database = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const read = database.transaction('kv').objectStore('kv').get('state');
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
    } finally {
      database.close();
    }
  }, dbName);
}

async function fillEntry(page, prefix, values) {
  for (const [field, value] of Object.entries(values)) await page.locator(`#${prefix}${field}`).fill(String(value));
}

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await openPage(browser, url, 1440);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.locator('#moxLocalModeBtn').click();
    await page.locator('#globalAddBtn').click();
    await page.locator('#openManualEntryBtn').click();
    const save = page.locator('#saveManualBtn');
    await fillEntry(page, 'manual', { Item: 'خدمة تجريبية', Offer: '١٢٠ شدة', Paid: 100, Cost: 70, Qty: 3, Note: 'ملاحظة للعملية' });
    assert.equal(await page.locator('#manualProfit').textContent(), '90.00');
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const result = put.apply(this, args);
        if (args[1] === 'state' && window.breakNextSave) {
          window.breakNextSave = false;
          this.transaction.abort();
        }
        return result;
      };
      window.breakNextSave = true;
    });
    await save.evaluate(button => {
      button.click();
      document.querySelector('.nav-item[data-view="history"]').click();
    });
    await page.getByText('تعذر الحفظ.', { exact: false }).waitFor();
    let state = await readState(page);
    assert.equal(state.transactions.length, 0);
    assert.equal(state.presets.length, 0);
    assert.equal(state.settings.lastView, 'history');
    await page.locator('#globalAddBtn').click();
    await page.locator('#openManualEntryBtn').click();
    assert.equal(await page.locator('#manualNote').inputValue(), 'ملاحظة للعملية');
    await save.evaluate(button => { button.click(); button.click(); });
    await page.waitForFunction(() => !document.getElementById('manualItem').value);
    await page.locator('#cashierTabCart').click();
    await page.locator('#recentPresets [data-preset-id]').filter({ hasText: '١٢٠ شدة' }).waitFor();
    state = await readState(page);
    assert.equal(state.transactions.length, 1);
    assert.equal(state.transactions[0].quantity, 3);
    const [created] = state.presets;
    assert.deepEqual([created.paid, created.deducted, created.usageCount], [100, 70, 3]);
    assert.equal(Object.hasOwn(created, 'note'), false);
    await page.locator('#quickPresetSearch').fill('120 تجريبية');
    await page.locator('#presetDropdown button').click();
    assert.equal(await page.locator('#quickCart .cart-offer').textContent(), '١٢٠ شدة');

    await page.reload();
    await page.locator('#moxLocalModeBtn').click();
    await page.locator('#openManualEntryBtn').click();
    await fillEntry(page, 'manual', { Item: 'خدمة  تجريبية', Offer: '120 شدة', Paid: 105, Cost: 70 });
    const update = page.locator('#manualUpdatePreset');
    assert.equal(await update.isVisible(), true);
    assert.equal(await update.isChecked(), false);
    await save.click();
    await page.waitForFunction(() => !document.getElementById('manualItem').value);
    state = await readState(page);
    assert.equal(state.transactions.at(-1).paid, 105);
    assert.equal(state.presets[0].paid, 100);

    await fillEntry(page, 'manual', { Item: 'خدمة تجريبية', Offer: '120 شدة' });
    await page.locator('#manualSuggestions button').click();
    assert.equal(await page.locator('#manualPaid').inputValue(), '100');
    await save.click();
    await page.waitForFunction(() => !document.getElementById('manualItem').value);
    state = await readState(page);
    assert.equal(state.presets.length, 1);
    assert.equal(state.presets[0].usageCount, 4);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-mob-input-tab="manual"]').click();
    const mobileSave = page.locator('#mobSaveManualBtn');
    await fillEntry(page, 'mobManual', { Item: 'خدمة تجريبية', Offer: '120 شدة', Paid: 110, Cost: 75 });
    if (process.env.TEST_OUTPUT_DIR) {
      await fs.mkdir(process.env.TEST_OUTPUT_DIR, { recursive: true });
      await page.locator('#mobPaneManual').screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'manual-mobile.png') });
    }
    await page.locator('#mobManualUpdatePreset').check();
    await mobileSave.click();
    await page.waitForFunction(() => !document.getElementById('mobManualItem').value);
    state = await readState(page);
    assert.equal(state.presets.length, 1);
    assert.equal(state.presets[0].id, created.id);
    assert.deepEqual([state.presets[0].paid, state.presets[0].deducted, state.presets[0].usageCount], [110, 75, 5]);

    await fillEntry(page, 'mobManual', { Item: 'خدمة جديدة', Offer: 'عرض مؤقت', Paid: 25, Cost: 0 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.locator('#mobManualSavePreset').uncheck();
    await mobileSave.click();
    await page.waitForFunction(() => !document.getElementById('mobManualItem').value);
    state = await readState(page);
    assert.equal(state.transactions.length, 5);
    assert.equal(state.presets.length, 1);
    await page.locator('[data-mob-input-tab="cart"]').click();
    await page.locator('#mobCartPresetSearch').fill('120 تجريبية');
    await page.locator('#mobCartPresetsGrid').getByText(/١٢٠ شدة/).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#openManualEntryBtn').click();
    await fillEntry(page, 'manual', { Item: 'خدمة جديدة', Offer: 'عرض للمكتبة', Paid: 25, Cost: 0 });
    await page.locator('#manualSavePreset').check();
    await save.click();
    await page.waitForFunction(() => !document.getElementById('manualItem').value);
    state = await readState(page);
    assert.equal(state.presets.find(p => p.offer === 'عرض للمكتبة').deducted, 0);
    assert.deepEqual(errors, []);

    const connected = await openPage(browser, url + '/?signed-in', 1440);
    await connected.getByText('Test user', { exact: true }).first().waitFor();
    await connected.locator('#globalAddBtn').click();
    await connected.locator('#openManualEntryBtn').click();
    await fillEntry(connected, 'manual', { Item: 'خدمة سحابية', Offer: 'عرض جديد', Paid: 40, Cost: 30 });
    if (process.env.TEST_OUTPUT_DIR) {
      await connected.locator('.manual-panel').screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'manual-desktop.png') });
    }
    await connected.evaluate(() => Object.defineProperty(navigator, 'onLine', { get: () => false, configurable: true }));
    await connected.locator('#saveManualBtn').click();
    await connected.waitForFunction(() => window.savedBatches?.length === 1);
    const [batch] = await connected.evaluate(() => window.savedBatches);
    assert.deepEqual(batch.map(record => record.path.slice(0, 3)), [
      ['users', 'manual-test', 'transactions'], ['users', 'manual-test', 'presets']
    ]);
    assert.equal(batch[0].data.offer, batch[1].data.offer);
    console.log('Manual offers: desktop, mobile, reload, price decisions, rollback and cloud batch passed.');
  } finally {
    await browser.close();
  }
}

module.exports = { server, openPage, readState };
if (require.main === module) {
  run().catch(error => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => server.close());
}
