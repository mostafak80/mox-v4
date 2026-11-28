import {
  DEFAULT_SETTINGS, FALLBACK_RATES, calculate, dateLabel, dayISO, identity, money, number, parseMessages, round, searchText, summarize
} from './engine.js';
import { createBackup, loadWorkspace, mergeBackup, newId, readBackup, updateWorkspace } from './storage.js';
import { parseProviderRates, PUBLIC_RATES_URL, requestRates, validateMarketRates } from './market-rates.js';
import { acknowledgeCloudRecords, applyCloudRecords, seedCloudState, trackCloudChanges } from './sync-state.js';

const $ = id => document.getElementById(id);
const $$ = selector => [...document.querySelectorAll(selector)];
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[character]);
const PAGE_SIZE = 12;
const SYNC_BATCH_SIZE = 120;
const cloud = window.frameElement?.mox1Cloud || null;
const EXAMPLE = `شراء إنترنت
عبر: *1234, Visa
ب: 209.99 EGP
من: متجر تجريبي
ضريبة القيمة المضافة: 0.25 SAR
رسوم العملية: 0.30 SAR
إجمالى المبلغ المستحق: 15.15 SAR
الرصيد المتبقى: 484.85 SAR
الدولة: EG
فى: 20/05/26 22:07

عملية انترنت ب: 9.50 USD
من: Online Store
بطاقة: *1234
في: 20/05/26 22:25`;

let state;
let activeTab = 'convert';
let selected = new Set();
let draftTimer;
let manualMode;
let resultCache;
let writeQueue = Promise.resolve();
let savingSelection = false;
let cloudReady = false;
let cloudFlushing = false;
let cloudProblem = '';
let cloudStopped = false;
let cloudUnsubscribe;
let cloudRetry;
const pages = { result: 1, history: 1 };
let filteredHistory = [];

function notify(message, tone = 'ok') {
  const notice = $('notice');
  notice.textContent = message;
  notice.dataset.tone = tone;
  notice.hidden = !message;
}

function scrollTo(element = $('mox1Workspace')) {
  element.scrollIntoView({ block: 'start' });
}

function commit(update, { track = true } = {}) {
  const write = writeQueue.then(async () => {
    try {
      state = await updateWorkspace(stored => {
        const current = stored || state;
        if (!cloud || !track) return update(current);
        const before = seedCloudState(current, DEFAULT_SETTINGS);
        return trackCloudChanges(before, update(before), { at: Date.now(), id: newId() });
      });
      return true;
    } catch (error) {
      console.error('[mox 1] Local save failed', error);
      notify('تعذّر الحفظ على الجهاز. اتأكد إن مساحة المتصفح متاحة وحاول تاني.', 'error');
      return false;
    }
  });
  writeQueue = write;
  if (cloud && track) write.then(saved => {
    if (saved) {
      renderCloudStatus();
      flushCloud();
    }
  });
  return write;
}

function renderCloudStatus() {
  const status = $('mox1CloudStatus');
  const button = $('mox1SyncNow');
  const count = Object.keys(state.cloud?.pending || {}).length;
  button.hidden = !cloud;
  button.disabled = cloudFlushing || !navigator.onLine;
  status.dataset.tone = cloudProblem ? 'error' : 'ok';
  if (!cloud) status.textContent = 'الوضع المحلي · سجّل الدخول للمزامنة بين الأجهزة';
  else if (!navigator.onLine) status.textContent = 'بدون إنترنت · التغييرات محفوظة على الجهاز';
  else if (cloudProblem) status.textContent = cloudProblem;
  else if (count) status.textContent = `جارٍ مزامنة ${count.toLocaleString('ar-EG')} تغيير مع حسابك`;
  else if (!cloudReady) status.textContent = 'جارٍ الاتصال بسجل حسابك…';
  else status.textContent = '✓ تمت مزامنة سجل mox 1 مع حسابك';
}

function reportCloudProblem(error, action) {
  const code = String(error?.code || error?.name || 'unknown').replace(/[^a-zA-Z0-9-]/g, '');
  console.warn('[mox 1] Cloud sync failure', action, code);
  cloudProblem = action === 'read' ? `تعذّر فتح السجل السحابي (${code}) · البيانات محفوظة على الجهاز`
    : `تعذّر رفع تغييرات السجل (${code}) · البيانات محفوظة على الجهاز`;
  renderCloudStatus();
}

function refreshCloudViews(previousSettings) {
  if (previousSettings.sarToEgp !== state.settings.sarToEgp || previousSettings.egpPerUsd !== state.settings.egpPerUsd) {
    $('rateSarEgp').value = state.settings.sarToEgp;
    $('rateEgpUsd').value = state.settings.egpPerUsd;
  }
  renderBalance();
  if (activeTab === 'history') renderHistory();
  if (activeTab === 'results') renderResults();
}

async function receiveCloud(records) {
  if (cloudStopped) return;
  const previousSettings = state.settings;
  let changed = false;
  if (records.length && !await commit(current => {
    const seeded = seedCloudState(current, DEFAULT_SETTINGS);
    const merged = applyCloudRecords(seeded, records);
    changed = merged !== seeded;
    return merged;
  }, { track: false })) {
    reportCloudProblem({ code: 'local-write' }, 'write');
    return;
  }
  cloudReady = true;
  cloudProblem = '';
  if (changed) refreshCloudViews(previousSettings);
  renderCloudStatus();
  flushCloud();
}

function connectCloud() {
  if (!cloud || cloudStopped || cloudUnsubscribe) return;
  try {
    cloudUnsubscribe = cloud.subscribe(receiveCloud, error => {
      cloudUnsubscribe = null;
      cloudReady = false;
      reportCloudProblem(error, 'read');
    });
  } catch (error) {
    reportCloudProblem(error, 'read');
  }
}

async function flushCloud() {
  if (!cloudReady || cloudFlushing || cloudStopped || !navigator.onLine || !state.cloud) return;
  if (!Object.keys(state.cloud.pending).length) return;
  clearTimeout(cloudRetry);
  cloudFlushing = true;
  cloudProblem = '';
  renderCloudStatus();
  try {
    while (!cloudStopped && navigator.onLine) {
      const batch = Object.values(state.cloud.pending).slice(0, SYNC_BATCH_SIZE);
      if (!batch.length) break;
      const conflicts = await cloud.write(batch);
      if (cloudStopped) return;
      const previousSettings = state.settings;
      let changed = false;
      const saved = await commit(current => {
        const merged = applyCloudRecords(current, conflicts);
        changed = merged !== current;
        return acknowledgeCloudRecords(merged, batch);
      }, { track: false });
      if (!saved) throw new Error('Could not persist mox 1 sync progress');
      if (changed) refreshCloudViews(previousSettings);
      renderCloudStatus();
    }
  } catch (error) {
    reportCloudProblem(error, 'write');
    if (!cloudStopped && error?.code !== 'permission-denied') cloudRetry = setTimeout(flushCloud, 15000);
  } finally {
    cloudFlushing = false;
    if (!cloudStopped) renderCloudStatus();
  }
}

function metric(id, amount, currency = 'SAR') {
  $(id).innerHTML = `${money(amount)} <small>${currency}</small>`;
}

function renderBalance() {
  const total = summarize(state.history);
  metric('heroBalance', total.net);
  metric('historyBalance', total.net);
  metric('historyAdded', total.added);
  metric('historyDeducted', total.deducted);
}

function renderMarketRates() {
  const exchange = state.exchange;
  const rates = exchange?.rates || FALLBACK_RATES;
  $('rateSummary').textContent = exchange?.asOf
    ? `آخر نشر ${dateLabel(new Date(exchange.asOf))}`
    : exchange?.source === 'imported' ? 'أسعار مستوردة' : 'أسعار السوق التقديرية';
  $('marketUsdEgp').textContent = money(rates.EGP);
  $('marketSarEgp').textContent = money(rates.EGP / rates.SAR);
  rateStatus(exchange?.next > Date.now() ? `التحديث المتوقع ${dateLabel(new Date(exchange.next))}.`
    : exchange?.asOf ? 'الأسعار لآخر نشر متاح من المزوّد.' : 'اضغط تحديث لجلب آخر أسعار منشورة.');
}

function rateStatus(message, tone = 'ok') {
  const status = $('rateStatus');
  status.textContent = message;
  status.dataset.tone = tone;
}

function renderRates() {
  renderMarketRates();
  $('rateSarEgp').value = state.settings.sarToEgp;
  $('rateEgpUsd').value = state.settings.egpPerUsd;
}

function openTab(tab, scroll = true) {
  activeTab = tab;
  for (const button of $$('[data-tab]')) {
    const active = button.dataset.tab === tab;
    button.tabIndex = active ? 0 : -1;
    button.setAttribute('aria-selected', String(active));
    $(button.getAttribute('aria-controls')).hidden = !active;
  }
  if (tab === 'results') renderResults();
  if (tab === 'history') renderHistory();
  if (scroll) scrollTo($(`tab-${tab}`));
}

function updateDraftMeta() {
  const text = $('messages').value;
  $('clearDraft').disabled = !text;
  const count = text.trim().length;
  $('draftMeta').textContent = count ? `${count.toLocaleString('ar-EG')} حرف · مسودة على الجهاز` : 'المسودة بتتحفظ على الجهاز ده';
}

async function persistDraft() {
  clearTimeout(draftTimer);
  const text = $('messages').value;
  if (text !== state.draft.text) await commit(current => ({ ...current, draft: { ...current.draft, text } }));
}

async function setDraftText(text) {
  $('messages').value = text.slice(0, 300_000);
  updateDraftMeta();
  await persistDraft();
}

async function pasteMessages() {
  const input = $('messages');
  try {
    const pasted = (await navigator.clipboard.readText()).trim();
    if (!pasted) return notify('الحافظة فاضية. انسخ الرسائل الأول.', 'error');
    const containsText = input.value.trim();
    await setDraftText(containsText ? `${containsText}\n\n${pasted}` : pasted);
    input.focus();
    notify('تم لصق الرسائل.');
  } catch {
    input.focus();
    notify('استخدم أمر اللصق من لوحة المفاتيح أو اضغط مطولًا داخل مربع الرسائل.', 'error');
  }
}

async function convertMessages(event) {
  event.preventDefault();
  const text = $('messages').value;
  if (!text.trim()) {
    $('messages').focus();
    return notify('الصق رسائل البنك قبل التحويل.', 'error');
  }
  const { entries, skipped } = parseMessages(text);
  if (!entries.length) return notify('ملقتش عملية قابلة للتحويل. راجع الرسائل أو جرّب المثال.', 'error');
  clearTimeout(draftTimer);
  if (!await commit(current => ({ ...current, draft: { text, entries, skipped } }))) return;
  $('resultSearch').value = '';
  pages.result = 1;
  selectNew();
  notify(`تم استخراج ${entries.length} عملية. راجع الاختيار قبل الحفظ.`);
  openTab('results');
}

function recordedOccurrences(history) {
  const saved = new Map();
  for (const entry of history) {
    if (entry.source !== 'save_button') continue;
    const key = identity(entry);
    if (!saved.has(key)) saved.set(key, new Set());
    saved.get(key).add(entry.duplicateCount || 1);
  }
  return saved;
}

function isRecorded(saved, entry) {
  const ordinal = entry.duplicateCount || 1;
  const recorded = saved.get(identity(entry));
  return Boolean(recorded && (ordinal === 1 || recorded.has(ordinal)));
}

function results() {
  const { history, settings, exchange, draft: { entries } } = state;
  if (resultCache?.history === history && resultCache.settings === settings
    && resultCache.exchange === exchange && resultCache.entries === entries) return resultCache.rows;
  const rates = { ...FALLBACK_RATES, ...exchange?.rates };
  const saved = recordedOccurrences(history);
  const rows = entries.map((entry, index) => ({ ...calculate(entry, settings, rates), index, saved: isRecorded(saved, entry) }));
  resultCache = { history, settings, exchange, entries, rows };
  return rows;
}

const canSave = row => !row.saved && Number.isFinite(row.fixed_sar) && row.fixed_sar >= 0;

function selectNew() {
  selected = new Set(results().filter(row => canSave(row) && !row.isDuplicate).map(row => row.index));
}

function updateSelection(rows = results()) {
  const pending = rows.filter(row => selected.has(row.index) && canSave(row));
  let sar = 0, egp = 0, market = 0;
  for (const row of pending) {
    sar += row.fixed_sar;
    egp += row.fixed_egp;
    market += row.live_egp ?? 0;
  }
  metric('selectedSar', round(sar));
  metric('selectedEgp', round(egp), 'EGP');
  metric('selectedMarket', pending.length && pending.every(row => row.live_egp === null) ? null : round(market), 'EGP');
  $('selectionMeta').textContent = `${pending.length} مختارة من ${rows.length} عملية`;
  $('saveSelection').disabled = savingSelection || !pending.length;
  $('copySar').disabled = !pending.length;
  $('clearSelection').disabled = !pending.length;
}

function matchesQuery(query, ...values) {
  if (!query) return true;
  const text = searchText(values.join(' '));
  return query.split(' ').every(term => text.includes(term));
}

function wrapDetails(values) {
  return values.filter(([, value]) => value !== null && value !== undefined && String(value).trim() && value !== '—')
    .map(([label, value]) => `<div><dt>${esc(label)}</dt><dd><bdi>${esc(value)}</bdi></dd></div>`).join('');
}

const amountLabel = (amount, currency) => number(amount) === null ? null : `${money(amount)} ${currency}`;

function resultMarkup(row) {
  const estimated = number(row.due_sar) === null;
  const basis = row.due_sar_source === 'balance_diff_jpy' ? 'فرق الرصيدين' : estimated ? 'حسبة السعر الثابت' : 'المبلغ المستحق في الرسالة';
  const tag = row.saved ? '<span class="tag saved">محفوظة</span>'
    : row.isDuplicate ? '<span class="tag">رسالة مكررة</span>' : !canSave(row) ? '<span class="tag">تحتاج مراجعة</span>' : '';
  const details = wrapDetails([
    ['المصدر', basis], ['المبلغ الثابت بالجنيه', amountLabel(row.fixed_egp, 'EGP')],
    ['بسعر السوق بالجنيه', amountLabel(row.live_egp, 'EGP')], ['بسعر السوق بالريال', amountLabel(row.live_sar, 'SAR')],
    ['البطاقة', row.card], ['الحساب', row.account], ['عبر', row.channel], ['الدولة', row.country],
    ['رسوم التحويل', row.fx_fee], ['الضريبة', amountLabel(row.vat_sar, 'SAR')],
    ['رسوم العملية', amountLabel(row.operation_fee_sar, 'SAR')], ['الرصيد المتبقي', amountLabel(row.remaining_balance_sar, 'SAR')],
    ['المبلغ الوارد في الرسالة', row.due_sar_source === 'balance_diff_jpy' ? amountLabel(row.due_sar_original, 'SAR') : null]
  ]);
  return `<article class="record">
    <div class="record-main">
      <label class="record-pick"><input type="checkbox" data-result="${row.index}" aria-label="تحديد ${esc(row.merchant)}" ${selected.has(row.index) && canSave(row) ? 'checked' : ''} ${canSave(row) ? '' : 'disabled'}></label>
      <div><div class="record-title">${esc(row.merchant || 'عملية شراء')} ${tag}</div>
        <div class="record-meta"><bdi>${esc(amountLabel(row.amount, row.currency))}</bdi><bdi>${esc(row.date || 'تاريخ غير متاح')}</bdi></div></div>
      <strong class="record-value" dir="ltr">${money(row.fixed_sar)} <small>SAR</small></strong>
    </div>
    <details class="record-details"><summary>تفاصيل العملية</summary><dl class="detail-grid">${details}</dl></details>
  </article>`;
}

function pageSlice(kind, records) {
  const last = Math.max(1, Math.ceil(records.length / PAGE_SIZE));
  const page = pages[kind] = Math.min(pages[kind], last);
  const controls = $(kind+'Pages');
  controls.hidden = last === 1;
  controls.innerHTML = last > 1 ? `<button class="button secondary" type="button" data-page="-1" ${page <= 1 ? 'disabled' : ''}>السابقة</button>
    <span>صفحة ${page} من ${last}</span>
    <button class="button secondary" type="button" data-page="1" ${page >= last ? 'disabled' : ''}>التالية</button>` : '';
  return records.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
}

function filterResults(rows) {
  const query = searchText($('resultSearch').value);
  const filtered = rows.filter(row => matchesQuery(query, row.merchant, row.currency, row.card, row.date, row.amount));
  const order = $('resultSort').value;
  if (order === 'amount') filtered.sort((a, b) => (b.fixed_sar ?? -1) - (a.fixed_sar ?? -1));
  if (order === 'merchant') filtered.sort((a, b) => String(a.merchant).localeCompare(b.merchant, 'ar'));
  return filtered;
}

function renderResults() {
  const rows = results();
  $('resultCount').textContent = rows.length;
  $('resultCount').hidden = !rows.length;
  $('resultEmpty').hidden = Boolean(rows.length);
  $('resultContent').hidden = !rows.length;
  if (!rows.length) return;
  const skipped = state.draft.skipped;
  $('skippedPanel').hidden = !skipped.length;
  $('skippedSummary').textContent = `${skipped.length} نص يحتاج مراجعة`;
  $('skippedMessages').textContent = skipped.join('\n\n');
  const filtered = filterResults(rows);
  $('resultList').innerHTML = pageSlice('result', filtered).map(resultMarkup).join('') || '<p>مفيش عمليات مطابقة للبحث.</p>';
  $('exportResults').disabled = !filtered.length;
  updateSelection(rows);
}

async function saveSelection() {
  if (savingSelection) return;
  const rows = results().filter(row => selected.has(row.index) && canSave(row));
  if (!rows.length) return;
  const savedAt = new Date().toISOString();
  const savedDay = dayISO();
  const batchId = newId();
  const type = $('saveType').value;
  const history = rows.map(row => ({
    id: newId(), batchId, source: 'save_button', type, savedAt, savedDay, operationDate: row.date,
    merchant: row.merchant, amount: row.amount, currency: row.currency, card: row.card, account: row.account,
    channel: row.channel, country: row.country, liveEGP: row.live_egp, liveSAR: row.live_sar,
    fixedEGP: row.fixed_egp, fixedSAR: row.fixed_sar, sarToEGPRate: state.settings.sarToEgp,
    fxFee: row.fx_fee, vatSAR: row.vat_sar, operationFeeSAR: row.operation_fee_sar,
    dueSAR: row.due_sar, dueSAROriginal: row.due_sar_original, dueSARSource: row.due_sar_source,
    remainingBalanceSAR: row.remaining_balance_sar, duplicateCount: row.duplicateCount || 1,
    isDuplicate: Boolean(row.isDuplicate), manualId: row.manualId
  }));
  savingSelection = true;
  $('saveSelection').disabled = true;
  let inserted = 0;
  const saved = await commit(current => {
    const recorded = recordedOccurrences(current.history);
    const fresh = history.filter(entry => !isRecorded(recorded, entry));
    inserted = fresh.length;
    return { ...current, history: [...current.history, ...fresh] };
  });
  savingSelection = false;
  if (!saved) return updateSelection();
  selected.clear();
  pages.history = 1;
  resetHistoryFilters();
  renderBalance();
  notify(inserted ? `تم حفظ ${inserted} عملية في سجل الرصيد.` : 'العمليات المختارة محفوظة بالفعل.');
  openTab('history');
}

function historyMarkup(row, detailsOpen) {
  const added = row.type === 'add';
  const details = wrapDetails([
    ['المبلغ الأصلي', amountLabel(row.amount, row.currency || 'SAR')], ['تاريخ الحفظ', dateLabel(row.savedAt)],
    ['تاريخ العملية', row.operationDate], ['البطاقة', row.card], ['الحساب', row.account],
    ['الدولة', row.country], ['عبر', row.channel], ['رسوم التحويل', row.fxFee], ['الضريبة', amountLabel(row.vatSAR, 'SAR')],
    ['رسوم العملية', amountLabel(row.operationFeeSAR, 'SAR')], ['الرصيد المتبقي', amountLabel(row.remainingBalanceSAR, 'SAR')]
  ]);
  return `<article class="record history-record" data-history-id="${esc(row.id)}">
    <div class="record-main">
      <div><div class="record-title">${esc(row.merchant || row.note || 'عملية رصيد')} ${row.isDuplicate ? '<span class="tag">مكررة</span>' : ''}</div>
        <div class="record-meta"><span>${added ? 'إضافة' : 'خصم'}</span><bdi>${esc(row.operationDate || row.savedDay || '—')}</bdi></div></div>
      <strong class="record-value ${added ? '' : 'debit'}" dir="ltr">${added ? '+' : '−'}${money(row.fixedSAR)} <small>SAR</small></strong>
    </div>
    <details class="record-details"${detailsOpen ? ' open' : ''}><summary>تفاصيل العملية</summary><dl class="detail-grid">${details}</dl>
      <button class="text-button delete-action" type="button" data-delete="${esc(row.id)}">حذف العملية</button>
    </details>
  </article>`;
}

function renderHistory() {
  const from = $('historyFrom').value, to = $('historyTo').value, type = $('historyType').value;
  const query = searchText($('historySearch').value);
  filteredHistory = state.history.filter(row => {
    const day = row.savedDay || String(row.savedAt || '').slice(0, 10);
    return (!from || day >= from) && (!to || day <= to) && (!type || type === row.type)
      && matchesQuery(query, row.merchant, row.note, row.card, row.channel, row.country, row.account, row.currency, row.amount);
  }).sort((a, b) => String(b.savedAt || '').localeCompare(a.savedAt || ''));
  const total = summarize(filteredHistory);
  const open = new Set($$('#historyList .record-details[open]').map(details => details.closest('[data-history-id]').dataset.historyId));
  $('historyMeta').textContent = `${filteredHistory.length} من ${state.history.length} عملية · صافي المعروض ${money(total.net)} ريال`;
  $('historyList').innerHTML = pageSlice('history', filteredHistory).map(row => historyMarkup(row, open.has(row.id))).join('')
    || `<p>${state.history.length ? 'مفيش عمليات مطابقة للفلاتر.' : 'السجل فاضي. أضف رصيد أو احفظ عمليات من النتائج.'}</p>`;
  $('undoDelete').disabled = !state.deletedStack.length;
  $('undoBatch').disabled = !state.history.some(row => row.source === 'save_button');
  $('clearHistory').disabled = !state.history.length;
  $('exportCsv').disabled = !filteredHistory.length;
}

function markPeriod(period) {
  for (const button of $$('[data-period]')) button.setAttribute('aria-pressed', String(button.dataset.period === period));
}

function setPeriod(period) {
  const today = new Date();
  const start = new Date(today);
  if (period === 'week') start.setDate(start.getDate() - 6);
  if (period === 'month') start.setDate(1);
  $('historyFrom').value = period === 'all' ? '' : dayISO(start);
  $('historyTo').value = period === 'all' ? '' : dayISO(today);
  markPeriod(period);
  pages.history = 1;
}

function resetHistoryFilters() {
  $('historySearch').value = '';
  $('historyType').value = '';
  setPeriod('all');
}

async function deleteEntries(items, reason) {
  if (!items.length) return;
  const ids = new Set(items.map(item => item.id));
  let removed = [];
  if (!await commit(current => {
    removed = current.history.filter(item => ids.has(item.id));
    if (!removed.length) return current;
    const history = current.history.filter(item => !ids.has(item.id));
    const deletedStack = [...current.deletedStack, { id: newId(), reason, items: removed, deletedAt: new Date().toISOString() }].slice(-20);
    return { ...current, history, deletedStack };
  })) return;
  renderBalance();
  renderHistory();
  if (removed.length) notify(`تم حذف ${removed.length} عملية. تقدر تسترجعها من إدارة السجل.`);
}

async function undoDelete() {
  const id = state.deletedStack.at(-1)?.id;
  if (!id) return;
  let restored = [];
  if (!await commit(current => {
    const batch = current.deletedStack.find(item => item.id === id);
    if (!batch) return current;
    const ids = new Set(current.history.map(item => item.id));
    restored = batch.items.filter(item => !ids.has(item.id));
    return { ...current, history: [...current.history, ...restored], deletedStack: current.deletedStack.filter(item => item.id !== id) };
  })) return;
  renderBalance();
  renderHistory();
  notify(`تم استرجاع ${restored.length} عملية.`);
}

function openManual(mode) {
  manualMode = mode;
  const balance = mode === 'balance';
  $('manualForm').reset();
  $('manualDate').value = dayISO();
  $('manualCurrencyField').hidden = balance;
  $('manualCardField').hidden = balance;
  $('manualTypeField').hidden = !balance;
  $('manualError').hidden = true;
  $('manualTitle').textContent = balance ? 'إضافة أو خصم رصيد بالريال' : 'إضافة عملية للتحويل';
  $('manualSubmit').textContent = balance ? 'حفظ في السجل' : 'إضافة للنتائج';
  scrollTo();
  $('manualDialog').showModal();
  $('manualAmount').focus({ preventScroll: true });
}

async function submitManual(event) {
  event.preventDefault();
  const button = $('manualSubmit');
  if (button.disabled) return;
  const amount = $('manualAmount').valueAsNumber;
  if (!Number.isFinite(amount) || amount <= 0) return;
  button.disabled = true;
  try {
    await saveManual(amount);
  } finally {
    button.disabled = false;
  }
}

async function saveManual(amount) {
  const day = $('manualDate').value;
  const note = $('manualNote').value.trim();
  const id = newId();
  if (manualMode === 'balance') {
    const row = {
      id, batchId: id, source: 'manual', type: $('manualType').value, savedAt: new Date().toISOString(),
      savedDay: day, operationDate: day, merchant: note || 'إدخال يدوي', note, currency: 'SAR', amount, fixedSAR: amount
    };
    if (!await commit(current => ({ ...current, history: [...current.history, row] }))) return showManualError();
    renderBalance();
    resetHistoryFilters();
    notify('تم حفظ حركة الرصيد.');
    $('manualDialog').close();
    openTab('history');
    return;
  }
  const entry = {
    manualId: id, date: day, merchant: note || 'عملية تحويل يدوية', card: $('manualCard').value.trim(),
    currency: $('manualCurrency').value, amount, due_sar: null
  };
  if (!await commit(current => ({ ...current, draft: { ...current.draft, entries: [...current.draft.entries, entry] } }))) return showManualError();
  const count = state.draft.entries.length;
  selected.add(count - 1);
  $('resultSearch').value = '';
  pages.result = Math.ceil(count / PAGE_SIZE);
  notify('تمت إضافة العملية للنتائج.');
  $('manualDialog').close();
  openTab('results');
}

function showManualError() {
  $('manualError').textContent = $('notice').textContent;
  $('manualError').hidden = false;
}

function download(filename, value, type) {
  const url = URL.createObjectURL(new Blob([value], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importBackup(file) {
  if (!file) return;
  try {
    const backup = readBackup(JSON.parse(await file.text()));
    await persistDraft();
    let added;
    if (!await commit(current => {
      const merged = mergeBackup(current, backup);
      added = merged.added;
      return merged.state;
    })) return;
    $('messages').value = state.draft.text;
    updateDraftMeta();
    renderRates();
    renderBalance();
    selectNew();
    resetHistoryFilters();
    notify(`تم استيراد النسخة. اتضافت ${added} عملية للسجل.`);
    openTab('history');
  } catch {
    notify('تعذّر فتح الملف. اختار نسخة JSON صادرة من mox 1 أو moxx3.', 'error');
    scrollTo($('notice'));
  } finally {
    $('backupFile').value = '';
  }
}

function downloadCsv(filename, headers, rows) {
  const cell = value => {
    const text = String(value ?? '');
    const prefix = typeof value === 'string' && /^\s*[=+\-@\t\r]/.test(text) ? "'" : '';
    return '"' + prefix + text.replaceAll('"', '""') + '"';
  };
  download(`${filename}-${dayISO()}.csv`, '\uFEFF' + [headers, ...rows].map(row => row.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
}

function exportHistoryCsv() {
  const headers = ['type', 'saved_at', 'operation_date', 'merchant', 'card', 'channel', 'country', 'currency', 'amount', 'fx_fee',
    'vat_sar', 'operation_fee_sar', 'remaining_balance_sar', 'added_sar', 'deducted_sar', 'account', 'is_duplicate'];
  const rows = filteredHistory.map(row => [row.type, row.savedAt, row.operationDate, row.merchant || row.note, row.card, row.channel,
    row.country, row.currency, row.amount, row.fxFee, row.vatSAR, row.operationFeeSAR, row.remainingBalanceSAR,
    row.type === 'add' ? row.fixedSAR : '', row.type === 'deduct' ? row.fixedSAR : '', row.account, row.isDuplicate ? 'yes' : 'no']);
  downloadCsv('mox1-history', headers, rows);
}

function exportResultsCsv() {
  const columns = [
    'merchant', 'card', 'channel', 'date', 'country', 'amount', 'currency', 'account', 'due_sar', 'due_sar_source',
    'fx_fee', 'vat_sar', 'operation_fee_sar', 'remaining_balance_sar', 'live_sar', 'live_egp', 'fixed_sar', 'fixed_egp', 'saved'
  ];
  downloadCsv('mox1-results', columns, filterResults(results()).map(row => columns.map(column => row[column])));
}

async function refreshRates() {
  const button = $('refreshRates');
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = 'جارٍ التحديث…';
  rateStatus('جارٍ التحقق من آخر أسعار منشورة…');
  try {
    let exchange;
    try {
      exchange = validateMarketRates(await requestRates(new URL('../api/market-rates', location.href), 8500));
    } catch {
      exchange = parseProviderRates(await requestRates(PUBLIC_RATES_URL, 4500));
    }
    let previous;
    if (!await commit(current => {
      previous = current.exchange;
      return previous?.asOf > exchange.asOf ? current : { ...current, exchange };
    })) return rateStatus('وصلت الأسعار، لكن تعذّر حفظها على الجهاز.', 'error');
    renderMarketRates();
    if (activeTab === 'results') renderResults();
    if (previous?.asOf > exchange.asOf) rateStatus('الأسعار المحفوظة أحدث من الأسعار المتاحة حاليًا.');
    else if (previous?.asOf === exchange.asOf) rateStatus('اتأكدنا إن دي آخر أسعار نشرها المزوّد.');
    else rateStatus('تم تحديث أسعار السوق.');
  } catch {
    rateStatus(state.exchange ? 'تعذّر الاتصال بالمزوّد. التحويل بيستخدم آخر أسعار محفوظة.'
      : 'تعذّر الاتصال بالمزوّد. التحويل بيستخدم الأسعار التقديرية الموضّحة.', 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'تحديث أسعار السوق';
  }
}

function bindEvents() {
  for (const button of $$('[data-tab], [data-open-tab]')) {
    button.onclick = () => { notify(''); openTab(button.dataset.tab || button.dataset.openTab); };
  }
  document.querySelector('.tabs').onkeydown = event => {
    const buttons = $$('[data-tab]');
    const current = buttons.indexOf(event.target);
    if (current < 0) return;
    const direction = { ArrowLeft: 1, ArrowRight: -1 }[event.key];
    if (!direction && !['Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + direction + buttons.length) % buttons.length;
    buttons[next].click();
    buttons[next].focus({ preventScroll: true });
  };
  $('messages').oninput = () => {
    updateDraftMeta();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(persistDraft, 250);
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) persistDraft(); });
  window.addEventListener('pagehide', persistDraft);
  $('pasteMessages').onclick = pasteMessages;
  $('clearDraft').onclick = () => { setDraftText(''); $('messages').focus(); };
  $('loadExample').onclick = () => {
    if ($('messages').value.trim() && !confirm('تحب تستبدل النص الحالي بالمثال؟')) return;
    setDraftText(EXAMPLE);
    $('messages').focus();
  };
  $('convertForm').onsubmit = convertMessages;
  $('rateForm').onsubmit = async event => {
    event.preventDefault();
    const settings = { sarToEgp: $('rateSarEgp').valueAsNumber, egpPerUsd: $('rateEgpUsd').valueAsNumber };
    if (!await commit(current => ({ ...current, settings }))) return;
    if (activeTab === 'results') renderResults();
    notify('تم حفظ الأسعار الثابتة.');
  };
  $('refreshRates').onclick = refreshRates;
  $('mox1SyncNow').onclick = () => { connectCloud(); flushCloud(); };

  $('resultSearch').oninput = () => { pages.result = 1; renderResults(); };
  $('resultSort').onchange = () => { pages.result = 1; renderResults(); };
  $('resultList').onchange = event => {
    const checkbox = event.target.closest('[data-result]');
    if (!checkbox) return;
    const index = Number(checkbox.dataset.result);
    if (checkbox.checked) selected.add(index);
    else selected.delete(index);
    updateSelection();
  };
  $('selectEligible').onclick = () => { selectNew(); renderResults(); };
  $('clearSelection').onclick = () => { selected.clear(); renderResults(); };
  $('reviewSelection').onclick = () => scrollTo($('saveBar'));
  $('saveSelection').onclick = saveSelection;
  $('exportResults').onclick = exportResultsCsv;
  $('copySar').onclick = async () => {
    const text = results().filter(row => selected.has(row.index) && canSave(row)).map(row => row.fixed_sar.toFixed(2)).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      notify('تم نسخ مبالغ العمليات المختارة بالريال.');
    } catch {
      notify('المتصفح منع نسخ المبالغ تلقائيًا.', 'error');
    }
  };

  for (const [kind, render] of [['result', renderResults], ['history', renderHistory]]) {
    $(kind+'Pages').onclick = event => {
      const button = event.target.closest('[data-page]');
      if (!button) return;
      pages[kind] += Number(button.dataset.page);
      render();
      scrollTo($(kind+'List'));
    };
  }
  for (const button of $$('[data-period]')) button.onclick = () => { setPeriod(button.dataset.period); renderHistory(); };
  $('historySearch').oninput = $('historyType').onchange = () => { pages.history = 1; renderHistory(); };
  for (const id of ['historyFrom', 'historyTo']) $(id).onchange = () => { markPeriod('custom'); pages.history = 1; renderHistory(); };
  $('historyList').onclick = event => {
    const button = event.target.closest('[data-delete]');
    if (button) deleteEntries(state.history.filter(row => row.id === button.dataset.delete), 'عملية واحدة');
  };
  $('undoDelete').onclick = undoDelete;
  $('undoBatch').onclick = () => {
    const latest = state.history.filter(row => row.source === 'save_button').sort((a, b) => String(b.savedAt).localeCompare(a.savedAt))[0];
    if (latest && confirm('إزالة آخر دفعة من سجل الرصيد؟')) deleteEntries(state.history.filter(row => row.batchId === latest.batchId), 'آخر دفعة حفظ');
  };
  $('clearHistory').onclick = () => {
    if (confirm('تمسح كل عمليات سجل الرصيد؟ تقدر تسترجع آخر حذف.')) deleteEntries(state.history, 'مسح السجل');
  };

  for (const button of $$('[data-open-manual]')) button.onclick = () => openManual(button.dataset.openManual);
  $('closeManual').onclick = () => $('manualDialog').close();
  $('manualForm').onsubmit = submitManual;
  for (const button of $$('[data-import-backup]')) button.onclick = () => $('backupFile').click();
  $('backupFile').onchange = event => importBackup(event.target.files[0]);
  $('exportBackup').onclick = async () => {
    await persistDraft();
    download(`mox1-backup-${dayISO()}.json`, JSON.stringify(createBackup(state), null, 2), 'application/json');
  };
  $('exportCsv').onclick = exportHistoryCsv;
}

async function start() {
  document.body.classList.toggle('embedded', Boolean(window.frameElement));
  const hostWindow = window.frameElement ? parent : window;
  const measure = () => document.documentElement.style.setProperty('--visible-height', `${Math.max(210, hostWindow.innerHeight - 90)}px`);
  measure();
  hostWindow.addEventListener('resize', measure);
  window.addEventListener('pagehide', () => hostWindow.removeEventListener('resize', measure), { once: true });
  state = await loadWorkspace();
  if (cloud) await commit(current => seedCloudState(current, DEFAULT_SETTINGS), { track: false });
  $('messages').value = state.draft.text;
  updateDraftMeta();
  renderBalance();
  renderRates();
  selectNew();
  $('resultCount').textContent = state.draft.entries.length;
  $('resultCount').hidden = !state.draft.entries.length;
  bindEvents();
  renderCloudStatus();
  if (cloud) {
    const resumeCloud = () => { renderCloudStatus(); connectCloud(); flushCloud(); };
    window.addEventListener('online', resumeCloud);
    window.addEventListener('offline', renderCloudStatus);
    window.addEventListener('pagehide', event => {
      cloudStopped = true;
      clearTimeout(cloudRetry);
      cloudUnsubscribe?.();
      cloudUnsubscribe = null;
      if (event.persisted) cloudReady = false;
    });
    window.addEventListener('pageshow', event => {
      if (event.persisted) { cloudStopped = false; resumeCloud(); }
    });
    connectCloud();
  }
}

start().catch(error => {
  console.error('[mox 1] Startup failed', error);
  notify('تعذّر فتح سجل mox 1 على المتصفح ده. اتأكد إن حفظ بيانات الموقع متاح.', 'error');
}).finally(() => { $('mox1Workspace').inert = false; });
