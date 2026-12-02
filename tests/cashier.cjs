// Run: npm install --no-save playwright; npx playwright install chromium; node tests/cashier.cjs
// Starts a local test server and uses an isolated browser profile with sample data.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { server, openPage, readState: readWorkspace } = require('./manual-offers.cjs');
const path = require('node:path');
const outputDir=process.env.TEST_OUTPUT_DIR;
if(outputDir)require('node:fs').mkdirSync(outputDir,{recursive:true});
(async () => {
  const portable=process.env.PORTABLE_CHROMIUM ? require(process.env.PORTABLE_CHROMIUM).default : null;
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const url=`http://127.0.0.1:${server.address().port}`;
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH || (portable?await portable.executablePath():undefined),args:['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--no-zygote']});
  const page=await openPage(browser,url,1440,{profit_calculator_presets_v7:[
    {id:'p120',item:'PUBG Mobile',offer:'120 شدة',paid:100,deducted:80},
    {id:'p325',item:'PUBG Mobile',offer:'325 شدة',paid:250,deducted:200},
    {id:'p60',item:'PUBG Mobile',offer:'60 شدة',paid:50,deducted:40},
    {id:'netflix',item:'Netflix',offer:'اشتراك شهر',paid:150,deducted:100},
    {id:"quote'\"<>id",item:'Test <script>',offer:'عرض آمن',paid:1,deducted:0}
  ]});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.locator('#moxLocalModeBtn').click();
  await page.locator('#globalAddBtn').click();
  await page.waitForSelector('#recentPresets [data-preset-id]');
  assert.equal(await page.locator('#saveQuickTransaction').isDisabled(),true);
  const offer=id=>page.locator(`#recentPresets [data-preset-id="${id}"]`);
  const row=id=>page.locator(`#quickCart [data-cart-id="${id}"]`);
  await offer('p120').click();
  for(let i=0;i<4;i++)await row('p120').locator('[data-cart-action="plus"]').click();
  await offer('p325').click();await offer('p60').click();
  assert.equal(await row('p120').locator('.cart-quantity').textContent(),'5');
  assert.equal(await page.locator('#addIncomePreview').textContent(),'800.00');
  assert.equal(await page.locator('#addCostPreview').textContent(),'640.00');
  assert.equal(await page.locator('#addProfitPreview').textContent(),'160.00');
  await row('p60').locator('[data-cart-action="plus"]').focus();
  await page.keyboard.press('Enter');
  assert.equal(await row('p60').locator('.cart-quantity').textContent(),'2');
  await row('p60').locator('[data-cart-action="minus"]').click();
  assert.equal(await row('p60').locator('[data-cart-action="minus"]').isDisabled(),true);
  await page.locator('#addDate').fill('2026-09-20');await page.locator('#addNote').fill('دفعة اختبار');
  if(outputDir)await page.screenshot({path:path.join(outputDir,'cashier-filled-desktop.png'),fullPage:true});
  const readState=()=>readWorkspace(page);
  // Simulate double activation and count the actual writes.
  await page.evaluate(()=>{window.writes=0;const put=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(...args){if(args[1]==='state')window.writes++;return put.apply(this,args)};const b=document.getElementById('saveQuickTransaction');b.click();b.click()});
  await page.waitForFunction(()=>document.getElementById('saveQuickTransaction').textContent==='حفظ العمليات');
  let s=await readState();assert.equal(s.transactions.length,7);assert.equal(new Set(s.transactions.map(t=>t.id)).size,7);
  assert.equal(s.transactions.filter(t=>t.offer==='120 شدة').length,5);
  assert.ok(s.transactions.every(t=>t.quantity===1&&t.date==='2026-09-20'&&t.note==='دفعة اختبار'));
  assert.equal(s.presets.find(p=>p.id==='p120').usageCount,5);
  assert.equal(await page.evaluate(()=>window.writes),1);
  assert.equal(await page.locator('#addIncomePreview').textContent(),'0.00');
  await page.locator('.nav-item[data-view="history"]').click();
  assert.equal(await page.locator('#historyBody tr').count(),7);
  await page.locator('#globalAddBtn').click();
  // Bulk adds to cart, including across service filters, without saving.
  await page.locator('#bulkPresetModeBtn').click();await offer('p120').click();
  await page.locator('#cashierServiceChips [data-service="Netflix"]').click();await offer('netflix').click();
  await page.locator('#addBulkPresetsBtn').click();
  assert.equal(await page.locator('#quickCart [data-cart-id]').count(),2);assert.equal((await readState()).transactions.length,7);
  await row('netflix').locator('[data-cart-action="remove"]').click();
  // Editing unit income is honored; invalid/empty values cannot save.
  await row('p120').locator('input').fill('');await page.locator('#saveQuickTransaction').click();assert.equal((await readState()).transactions.length,7);
  await row('p120').locator('input').fill('111');
  // Force a real IndexedDB abort, then retry. No partial state or phantom history rows.
  await page.evaluate(()=>{window.abortSave=true;const put=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(...args){const r=put.apply(this,args);if(window.abortSave&&args[1]==='state'){window.abortSave=false;this.transaction.abort()}return r}});
  await page.locator('#saveQuickTransaction').click();
  await page.waitForFunction(()=>!document.getElementById('saveQuickTransaction').disabled);
  assert.equal((await readState()).transactions.length,7);assert.equal(await page.locator('#quickCart [data-cart-id]').count(),1);
  await page.keyboard.press('Control+Enter');await page.waitForFunction(()=>document.querySelector('.cart-empty'));
  s=await readState();assert.equal(s.transactions.length,8);assert.equal(s.transactions.at(-1).paid,111);assert.equal(s.presets.find(p=>p.id==='p120').usageCount,6);
  // Search path adds directly, repeated results increment, removal resets totals.
  await page.locator('#quickPresetSearch').fill('60');await page.locator('#presetDropdown [data-id="p60"]').click();
  await page.locator('#quickPresetSearch').fill('60');await page.locator('#presetDropdown [data-id="p60"]').click();
  assert.equal(await row('p60').locator('.cart-quantity').textContent(),'2');
  await row('p60').locator('[data-cart-action="remove"]').click();assert.equal(await page.locator('#addIncomePreview').textContent(),'0.00');
  // Escaped preset IDs use data attributes without executable inline handlers.
  await page.locator('#quickPresetSearch').fill('عرض آمن');await page.locator('#presetDropdown button').click();
  assert.equal(await page.locator('#quickCart .cart-offer').textContent(),'عرض آمن');
  await page.locator('#quickCart [data-cart-action="plus"]').click();assert.equal(await page.locator('#quickCart .cart-quantity').textContent(),'2');
  await page.locator('#quickCart [data-cart-action="remove"]').click();
  await page.locator('#cashierServiceChips [data-service=""]').click();
  await offer('p120').click();await offer('p325').click();await offer('p60').click();
  for(const width of [390,768,1024,1440]){
    await page.setViewportSize({width,height:1000});
    await page.waitForTimeout(250);
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
    if(overflow&&outputDir)await page.screenshot({path:path.join(outputDir,'overflow.png'),fullPage:true});
    assert.equal(overflow,false,`No page overflow at ${width}`);
  }
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>document.querySelectorAll('#toastHost .toast').forEach(el=>el.remove()));
  if(outputDir)await page.screenshot({path:path.join(outputDir,'cashier-filled-mobile.png'),fullPage:true});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.locator('#mobAddOpenCartTopBtn').click();
  assert.equal(await page.locator('.mob-cart-card').count(),3);
  assert.equal(await page.locator('.mob-cart-card').first().evaluate(el=>getComputedStyle(el).animationName),'none');
  page.once('dialog',d=>d.accept());await page.locator('#mobClearCartSheetBtn').click();assert.equal(await page.locator('#mobQuickSaveCartBtn').isDisabled(),true);
  await page.reload();await page.locator('#moxLocalModeBtn').click();await page.waitForSelector('#mobCartPresetsGrid [data-preset-id]');assert.equal((await readState()).transactions.length,8);
  assert.deepEqual(errors,[]);
  console.log('PASS: independent rows, totals, single atomic write, double-save guard, abort/retry, bulk/filter, prices, search, escaping, empty reset, 4 viewport sizes, reduced motion, persistence.');
  await browser.close();await new Promise(r=>server.close(r));
})().catch(e=>{console.error(e);process.exit(1)});
