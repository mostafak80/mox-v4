import {
  DEFAULT_SETTINGS, FALLBACK_RATES, calculate, compareOperations, dateLabel, dayISO, identity, latestOperation, money, number,
  operationDateText, operationMoment, parseMessages, parseOperationDate, round, searchText, summarize
} from './engine.js?v=34';
import { cleanPrefs, createBackup, loadWorkspace, mergeBackup, newId, readBackup, updateWorkspace } from './storage.js?v=34';
import { findGaps, historyRow, inboxRows, isRecorded, recordedOccurrences } from './ledger.js?v=34';
import { parseProviderRates, PUBLIC_RATES_URL, requestRates, validateMarketRates } from './market-rates.js';
import { acknowledgeCloudRecords, applyCloudRecords, seedCloudState, trackCloudChanges } from './sync-state.js?v=25';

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
let lastDeductCache;
const dayFormat = new Intl.DateTimeFormat('ar-EG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('ar-EG', { hour: 'numeric', minute: '2-digit' });
const relativeFormat = new Intl.RelativeTimeFormat('ar-EG', { numeric: 'auto' });

const dayTitle = day => {
  const [year, month, date] = day.split('-').map(Number);
  return year ? dayFormat.format(new Date(year, month - 1, date)) : 'تاريخ غير معروف';
};
const shortDayFormat = new Intl.DateTimeFormat('ar-EG', { day: 'numeric', month: 'long' });
const shortDay = day => {
  const [year, month, date] = day.split('-').map(Number);
  return year ? shortDayFormat.format(new Date(year, month - 1, date)) : '—';
};
const timeLabel = moment => moment.hasTime ? timeFormat.format(new Date(moment.time)) : 'بدون وقت';

function relativeAge(time) {
  const seconds = (time - Date.now()) / 1000;
  for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(seconds) >= size) return relativeFormat.format(Math.round(seconds / size), unit);
  }
  return 'الآن';
}

// The newest deduction by its own bank/manual time: new messages should start after it.
function lastDeduct() {
  if (lastDeductCache?.history !== state.history) {
    lastDeductCache = { history: state.history, row: latestOperation(state.history, 'deduct') };
  }
  return lastDeductCache.row;
}

// A deduction time precise enough to compare incoming messages against.
function checkpoint() {
  const row = lastDeduct();
  const moment = row && operationMoment(row);
  return moment && !moment.fromSave ? moment : null;
}

function isBeforeCheckpoint(entry, point) {
  const moment = point && parseOperationDate(entry.date);
  if (!moment) return false;
  return moment.hasTime && point.hasTime ? moment.time < point.time : moment.day < point.day;
}

// The date as the bank message wrote it, so it can be matched by eye in the SMS list.
const bankDateText = row => {
  const moment = operationMoment(row);
  const raw = String(row.operationDate ?? row.date ?? '').trim();
  return moment.fromSave || /^\d{4}-/.test(normalizeDigits(raw)) ? operationDateText(moment) : raw;
};
const normalizeDigits = value => value.replace(/[٠-٩]/g, digit => '٠١٢٣٤٥٦٧٨٩'.indexOf(digit));

function renderCheckpoint() {
  const row = lastDeduct();
  const hero = $('heroLastDeduct');
  const strip = $('convertCheckpoint');
  hero.hidden = strip.hidden = !row;
  renderSpotlight(row);
  if (!row) return;
  const moment = operationMoment(row);
  const when = `${shortDay(moment.day)}${moment.hasTime ? ' · ' + timeLabel(moment) : ''}`;
  hero.innerHTML = `آخر خصم: <bdi>${esc(when)}</bdi>`;
  strip.innerHTML = `<div class="checkpoint-text">
      <span class="checkpoint-label">ابدأ من بعد آخر خصم مسجّل</span>
      <span><b>${esc(row.merchant || row.note || 'عملية خصم')}</b> · <bdi class="stamp" dir="ltr">${esc(bankDateText(row))}</bdi> · <bdi dir="ltr">−${money(row.fixedSAR)} SAR</bdi></span>
    </div>
    <button class="text-button" type="button" data-copy-checkpoint>نسخ التاريخ</button>`;
}

function renderSpotlight(row) {
  const panel = $('lastDeduct');
  if (!row) {
    panel.innerHTML = `<div class="spot-head"><h2 id="lastDeductTitle">آخر عملية خصم</h2></div>
      <p>لسه مفيش خصومات في السجل. أول ما تحفظ عملية خصم هيظهر هنا تاريخها ووقتها عشان تعرف تبدأ منين المرة الجاية.</p>`;
    return;
  }
  const moment = operationMoment(row);
  const original = row.currency && row.currency !== 'SAR' ? amountLabel(row.amount, row.currency) : null;
  const facts = [original, row.card && `بطاقة ${row.card}`, row.country].filter(Boolean);
  panel.innerHTML = `<div class="spot-head">
      <h2 id="lastDeductTitle">آخر عملية خصم مسجّلة</h2>
      <span class="spot-age">${moment.fromSave ? 'اتسجلت' : 'حصلت'} ${esc(relativeAge(moment.time))}</span>
    </div>
    <div class="spot-body">
      <div class="spot-when">
        <span class="spot-time">${esc(timeLabel(moment))}</span>
        <span class="spot-date">${esc(dayTitle(moment.day))}</span>
      </div>
      <div class="spot-what">
        <strong>${esc(row.merchant || row.note || 'عملية خصم')}</strong>
        ${facts.length ? `<span>${facts.map(value => `<bdi>${esc(value)}</bdi>`).join(' · ')}</span>` : ''}
      </div>
      <strong class="spot-amount" dir="ltr">−${money(row.fixedSAR)} <small>SAR</small></strong>
    </div>
    <div class="spot-foot">
      <span>${moment.fromSave ? 'وقت الحفظ (العملية مكانش فيها تاريخ)' : row.source === 'manual' ? 'تاريخ العملية' : 'زي ما مكتوب في رسالة البنك'}: <bdi class="stamp" dir="ltr">${esc(bankDateText(row))}</bdi></span>
      <span class="spot-actions">
        <button class="button secondary" type="button" data-copy-checkpoint>نسخ التاريخ</button>
        <button class="button secondary" type="button" data-show-last>عرضها في السجل</button>
      </span>
    </div>
    <p class="spot-hint">الرسائل اللي هتضيفها لازم تكون بعد التاريخ والوقت ده. ${row.savedAt ? `اتسجلت في mox 1 ${esc(dateLabel(row.savedAt))}.` : ''}</p>`;
}

async function copyCheckpoint() {
  const row = lastDeduct();
  if (!row) return;
  try {
    await navigator.clipboard.writeText(bankDateText(row));
    notify('تم نسخ تاريخ ووقت آخر خصم.');
  } catch {
    notify(`تاريخ آخر خصم: ${bankDateText(row)}`);
  }
}

function showLastDeduct() {
  const row = lastDeduct();
  if (!row) return;
  resetHistoryFilters();
  openTab('history', false);
  const position = filteredHistory.indexOf(row);
  pages.history = Math.floor(position / PAGE_SIZE) + 1;
  renderHistory();
  const record = $('historyList').querySelector(`[data-history-id="${CSS.escape(row.id)}"]`);
  if (!record) return;
  record.querySelector('.record-details').open = true;
  record.classList.add('flash');
  setTimeout(() => record.classList.remove('flash'), 2200);
  record.scrollIntoView({ block: 'center' });
}

function notify(message, tone = 'ok') {
  const notice = $('notice');
  notice.textContent = message;
  notice.dataset.tone = tone;
  notice.hidden = !message;
}

// Inside MOX the frame is as tall as its content, so "fixed" means the top of the
// whole frame. Place dialogs in the part of the frame on screen, between the
// app header and the bottom nav.
function visibleArea() {
  if (!window.frameElement) return { top: 0, bottom: innerHeight };
  const frameTop = window.frameElement.getBoundingClientRect().top;
  const edge = selector => {
    const element = parent.document.querySelector(selector);
    const box = element?.getBoundingClientRect();
    return box && box.height > 0 && parent.getComputedStyle(element).visibility !== 'hidden' ? box : null;
  };
  const header = edge('#mobileAppHeader');
  const nav = edge('.mobile-nav');
  return {
    top: Math.max(0, (header ? header.bottom : 0) - frameTop),
    bottom: (nav ? nav.top : parent.innerHeight) - frameTop
  };
}

function showDialog(dialog) {
  const host = window.frameElement ? parent : window;
  const root = host.document.documentElement;
  const place = () => {
    const { top, bottom } = visibleArea();
    const start = Math.max(12, top + 10);
    dialog.style.top = `${start}px`;
    dialog.style.maxHeight = `${Math.max(220, bottom - start - 10)}px`;
  };
  place();
  // The page behind stays put while the dialog is open; if it moves anyway, the dialog follows.
  const overflow = root.style.overflow;
  root.style.overflow = 'hidden';
  host.addEventListener('scroll', place, { passive: true });
  dialog.addEventListener('close', () => {
    root.style.overflow = overflow;
    host.removeEventListener('scroll', place);
  }, { once: true });
  dialog.showModal();
}

function scrollTo(element = $('mox1Workspace')) {
  element.scrollIntoView({ block: 'start' });
}

const undoSteps = [], redoSteps = [];
let movingStep = false;
const sameValue = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

function balanceStep(before, after) {
  const changes = [];
  for (const field of ['history', 'deletedStack']) {
    if (before[field] === after[field]) continue;
    const old = new Map(before[field].map(row => [row.id, row]));
    const next = new Map(after[field].map(row => [row.id, row]));
    const ids = [...new Set([...old.keys(), ...next.keys()])].filter(id => !sameValue(old.get(id), next.get(id)));
    if (!ids.length) continue;
    const touched = new Set(ids);
    const positions = rows => rows.flatMap((row, index) => touched.has(row.id) ? [[index, row]] : []);
    changes.push({ field, touched, from: positions(before[field]), to: positions(after[field]) });
  }
  return changes;
}

function replayBalance(current, changes, forward) {
  const next = { ...current };
  for (const { field, touched, from, to } of changes) {
    const expected = new Map((forward ? from : to).map(([, row]) => [row.id, row]));
    const actual = new Map(current[field].map(row => [row.id, row]));
    for (const id of touched) if (!sameValue(expected.get(id), actual.get(id))) return null;
    const rows = current[field].filter(row => !touched.has(row.id));
    for (const [index, row] of forward ? to : from) rows.splice(index, 0, row);
    next[field] = rows;
  }
  return next;
}

function renderStepButtons() {
  if (!$('balanceUndo')) return;
  $('balanceUndo').disabled = movingStep || !undoSteps.length;
  $('balanceRedo').disabled = movingStep || !redoSteps.length;
}

async function moveBalanceStep(forward) {
  const source = forward ? redoSteps : undoSteps;
  if (movingStep || !source.length) return;
  movingStep = true;
  renderStepButtons();
  let applied = false;
  const step = source.at(-1);
  const saved = await commit(current => {
    const next = source.at(-1) === step && replayBalance(current, step, forward);
    applied = Boolean(next);
    return next || current;
  }, { record: false });
  movingStep = false;
  if (saved && applied) {
    source.pop();
    (forward ? undoSteps : redoSteps).push(step);
    notify(forward ? 'تمت إعادة العملية.' : 'تم التراجع عن العملية.');
  } else if (saved) {
    source.length = 0;
    notify('السجل اتغيّر. مفيش عملية اتعدّلت.', 'error');
  }
  renderStepButtons();
  renderBalance();
  renderHistory();
  if (activeTab === 'results') renderResults();
}

function installStepButtons() {
  const bar = document.createElement('div');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'تعديلات سجل الرصيد');
  bar.style.cssText = 'display:flex;justify-content:center;gap:8px;margin:10px 0;flex-wrap:wrap';
  for (const [forward, label] of [[false, 'تراجع'], [true, 'إعادة']]) {
    const button = document.createElement('button');
    button.id = forward ? 'balanceRedo' : 'balanceUndo';
    button.type = 'button';
    button.className = 'button secondary';
    button.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:42px;flex:1;max-width:170px';
    button.innerHTML = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="transform:scaleX(${forward ? 1 : -1})"><path d="M9 4 3 10l6 6M3 10h11a7 7 0 0 1 7 7v3"/></svg>${label}`;
    button.onclick = () => moveBalanceStep(forward);
    bar.append(button);
  }
  document.querySelector('.tabs').before(bar);
  renderStepButtons();
}

function commit(update, { track = true, record = track } = {}) {
  const write = writeQueue.then(async () => {
    try {
      let step;
      state = await updateWorkspace(stored => {
        const current = stored ? { prefs: cleanPrefs(), ...stored } : state;
        const before = cloud && track ? seedCloudState(current, DEFAULT_SETTINGS) : current;
        const after = update(before);
        if (record) step = balanceStep(before, after);
        return cloud && track ? trackCloudChanges(before, after, { at: Date.now(), id: newId() }) : after;
      });
      if (step?.length) {
        undoSteps.push(step);
        if (undoSteps.length > 30) undoSteps.shift();
        redoSteps.length = 0;
        renderStepButtons();
      }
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
      await cloud.write(batch);
      if (cloudStopped) return;
      const saved = await commit(current => acknowledgeCloudRecords(current, batch), { track: false });
      if (!saved) throw new Error('Could not persist mox 1 sync progress');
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
  $(id).classList.toggle('negative', number(amount) < 0);
  $(id).innerHTML = `${money(amount)} <small>${currency}</small>`;
}

function renderBalance() {
  const total = summarize(state.history);
  metric('heroBalance', total.net);
  metric('historyBalance', total.net);
  metric('historyAdded', total.added);
  metric('historyDeducted', total.deducted);
  renderCheckpoint();
  renderAlerts(total.net);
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
  $('ratePanel').hidden = tab === 'history';
  if (tab === 'results') renderResults();
  if (tab === 'history') renderHistory();
  placeFloatingSave();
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

async function convertMessages(event, { autoSave = false } = {}) {
  event?.preventDefault();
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
  if (autoSave) {
    const rows = results();
    const doubtful = rows.filter(row => !row.saved && (!canSave(row) || row.isDuplicate || row.beforeCheckpoint)).length + skipped.length;
    const fresh = rows.filter(row => selected.has(row.index)).length;
    if (!doubtful && fresh) {
      $('saveType').value = 'deduct';
      return saveSelection();
    }
    notify(fresh || doubtful ? `مقدرتش أحفظ لوحدي: فيه ${doubtful} عملية محتاجة قرارك (مكررة، قبل آخر خصم، أو مش مفهومة). راجعها واحفظ.`
      : 'كل العمليات دي متسجلة قبل كده.', fresh || doubtful ? 'error' : 'ok');
    return openTab('results');
  }
  notify(`تم استخراج ${entries.length} عملية. راجع الاختيار قبل الحفظ.`);
  openTab('results');
}

function results() {
  const { history, settings, exchange, draft: { entries } } = state;
  if (resultCache?.history === history && resultCache.settings === settings
    && resultCache.exchange === exchange && resultCache.entries === entries) return resultCache.rows;
  const rates = { ...FALLBACK_RATES, ...exchange?.rates };
  const saved = recordedOccurrences(history);
  const point = checkpoint();
  const rows = entries.map((entry, index) => {
    const recorded = isRecorded(saved, entry);
    return { ...calculate(entry, settings, rates), index, saved: recorded, beforeCheckpoint: !recorded && isBeforeCheckpoint(entry, point) };
  });
  resultCache = { history, settings, exchange, entries, rows };
  return rows;
}

const canSave = row => !row.saved && Number.isFinite(row.fixed_sar) && row.fixed_sar >= 0;

function selectNew({ includeBeforeCheckpoint = false } = {}) {
  selected = new Set(results()
    .filter(row => canSave(row) && !row.isDuplicate && (includeBeforeCheckpoint || !row.beforeCheckpoint))
    .map(row => row.index));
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
  $('floatSaveMeta').innerHTML = `${pending.length} مختارة · <bdi dir="ltr">${money(round(sar))} SAR</bdi>`;
  $('floatSaveButton').textContent = $('saveType').value === 'add' ? 'احفظ كإضافة' : 'احفظ كخصم';
  $('floatSaveButton').disabled = savingSelection || !pending.length;
  placeFloatingSave();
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

const amountLabel = (amount, currency) => number(amount) === null ? null : `${money(amount)}${currency ? ' ' + currency : ''}`;

function resultMarkup(row) {
  const estimated = number(row.due_sar) === null;
  const basis = !row.currency ? 'العملة غير مذكورة في الرسالة'
    : row.currencyMissing && row.currency === 'SAR' && estimated ? 'المبلغ الأصلي بالريال السعودي'
    : row.due_sar_source === 'balance_diff_jpy' ? 'فرق الرصيدين'
    : row.amount_check === 'needs_review' ? 'المبالغ مش متطابقة مع سعر التحويل'
    : row.amount_check === 'corrected' ? 'المبلغ المستحق بعد تصحيح العلامة العشرية'
    : estimated ? 'حسبة السعر الثابت' : 'المبلغ المستحق في الرسالة';
  const tag = row.saved ? '<span class="tag saved">محفوظة</span>'
    : row.isDuplicate ? '<span class="tag">رسالة مكررة</span>' : !canSave(row) ? '<span class="tag">تحتاج مراجعة</span>'
      : row.beforeCheckpoint ? '<span class="tag old">قبل آخر خصم</span>'
        : row.amount_check === 'corrected' ? '<span class="tag">العلامة العشرية اتصلّحت</span>' : '';
  const details = wrapDetails([
    ['المصدر', basis], ['المبلغ الثابت بالجنيه', amountLabel(row.fixed_egp, 'EGP')],
    ['بسعر السوق بالجنيه', amountLabel(row.live_egp, 'EGP')], ['بسعر السوق بالريال', amountLabel(row.live_sar, 'SAR')],
    ['البطاقة', row.card], ['الحساب', row.account], ['عبر', row.channel], ['الدولة', row.country],
    ['رسوم التحويل', row.fx_fee], ['سعر التحويل', row.exchange_rate], ['الضريبة', amountLabel(row.vat_sar, 'SAR')],
    ['رسوم العملية', amountLabel(row.operation_fee_sar, 'SAR')], ['الرصيد المتبقي', amountLabel(row.remaining_balance_sar, 'SAR')],
    ['المبلغ الوارد في الرسالة', row.due_sar_source === 'balance_diff_jpy' || row.amount_check ? amountLabel(row.due_sar_original, 'SAR') : null]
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
  const order = $('resultSort').value;
  const filtered = rows.filter(row => {
    if ((order === 'saved' && !row.saved) || (order === 'unsaved' && row.saved)) return false;
    return matchesQuery(query, row.merchant, row.currency, row.card, row.date, row.amount);
  });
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
  const older = rows.filter(row => row.beforeCheckpoint).length;
  const last = lastDeduct();
  $('resultCheckpoint').hidden = !older;
  if (older) {
    $('resultCheckpoint').innerHTML = `${older} عملية تاريخها قبل آخر خصم مسجّل (<bdi class="stamp" dir="ltr">${esc(bankDateText(last))}</bdi>)، فمتحددتش تلقائيًا. حددها بنفسك لو محتاج تسجلها.`;
  }
  const filtered = filterResults(rows);
  $('resultList').innerHTML = pageSlice('result', filtered).map(resultMarkup).join('') || '<p>مفيش عمليات مطابقة للاختيار الحالي.</p>';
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
  const history = rows.map(row => historyRow(row, {
    id: newId(), batchId, source: 'save_button', type, savedAt, savedDay, sarToEGPRate: state.settings.sarToEgp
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

function historyMarkup(row, { detailsOpen, grouped, latest }) {
  const added = row.type === 'add';
  const moment = operationMoment(row);
  const original = row.currency && row.currency !== 'SAR' ? amountLabel(row.amount, row.currency) : null;
  const when = grouped ? timeLabel(moment) : `${dayTitle(moment.day)}${moment.hasTime ? ' · ' + timeLabel(moment) : ''}`;
  const details = wrapDetails([
    ['تاريخ العملية', row.operationDate ? bankDateText(row) : null], ['اتسجلت في', dateLabel(row.savedAt)],
    ['المبلغ الأصلي', amountLabel(row.amount, row.currency || 'SAR')], ['البطاقة', row.card], ['الحساب', row.account],
    ['الدولة', row.country], ['عبر', row.channel], ['رسوم التحويل', row.fxFee], ['الضريبة', amountLabel(row.vatSAR, 'SAR')],
    ['رسوم العملية', amountLabel(row.operationFeeSAR, 'SAR')], ['الرصيد المتبقي في البنك', amountLabel(row.remainingBalanceSAR, 'SAR')],
    ['ملاحظة', row.note && row.note !== row.merchant ? row.note : null], ['المصدر', row.source === 'manual' ? 'إدخال يدوي' : row.source === 'save_button' ? 'رسالة بنك' : null]
  ]);
  const tags = [latest && '<span class="tag latest">آخر خصم</span>', row.isDuplicate && '<span class="tag">مكررة</span>'].filter(Boolean).join(' ');
  return `<article class="record history-record ${added ? 'is-add' : 'is-deduct'}" data-history-id="${esc(row.id)}">
    <div class="record-main">
      <span class="kind" aria-hidden="true">${added ? '+' : '−'}</span>
      <div class="record-body"><div class="record-title"><span>${esc(row.merchant || row.note || 'عملية رصيد')}</span>${tags ? ' ' + tags : ''}</div>
        <div class="record-meta"><span class="kind-label">${added ? 'إضافة' : 'خصم'}</span><bdi class="time"${moment.fromSave ? ' title="وقت الحفظ"' : ''}>${esc(when)}</bdi>${original ? `<bdi>${esc(original)}</bdi>` : ''}${row.card ? `<bdi>${esc(row.card)}</bdi>` : ''}</div></div>
      <strong class="record-value ${added ? '' : 'debit'}" dir="ltr">${added ? '+' : '−'}${money(row.fixedSAR)} <small>SAR</small></strong>
    </div>
    <details class="record-details"${detailsOpen ? ' open' : ''}><summary>تفاصيل العملية</summary><dl class="detail-grid">${details}</dl>
      <div class="record-actions"><button class="text-button" type="button" data-edit="${esc(row.id)}">تعديل</button><button class="text-button delete-action" type="button" data-delete="${esc(row.id)}">حذف العملية</button></div>
    </details>
  </article>`;
}

const historySorters = {
  newest: (a, b) => compareOperations(b, a),
  oldest: compareOperations,
  amount: (a, b) => (number(b.fixedSAR) ?? 0) - (number(a.fixedSAR) ?? 0) || compareOperations(b, a),
  saved: (a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')) || compareOperations(b, a)
};

function dayHeader(day, totals) {
  const { count, added, deducted } = totals.get(day);
  const parts = [`${count.toLocaleString('ar-EG')} ${count === 1 ? 'عملية' : 'عمليات'}`];
  if (deducted) parts.push(`<span class="debit" dir="ltr">−${money(deducted / 100)}</span>`);
  if (added) parts.push(`<span class="credit" dir="ltr">+${money(added / 100)}</span>`);
  return `<div class="day-head"><h3>${esc(dayTitle(day))}</h3><span>${parts.join(' · ')}</span></div>`;
}

function renderHistory() {
  const from = $('historyFrom').value, to = $('historyTo').value, type = $('historyType').value;
  const sort = historySorters[$('historySort').value] ? $('historySort').value : 'newest';
  const query = searchText($('historySearch').value);
  filteredHistory = state.history.filter(row => {
    const { day } = operationMoment(row);
    return (!from || day >= from) && (!to || day <= to) && (!type || type === row.type)
      && matchesQuery(query, row.merchant, row.note, row.card, row.channel, row.country, row.account, row.currency, row.amount, row.fixedSAR, row.operationDate);
  }).sort(historySorters[sort]);
  const total = summarize(filteredHistory);
  const open = new Set($$('#historyList .record-details[open]').map(details => details.closest('[data-history-id]').dataset.historyId));
  $('historyMeta').textContent = `${filteredHistory.length} من ${state.history.length} عملية · صافي المعروض ${money(total.net)} ريال`;
  const grouped = sort === 'newest' || sort === 'oldest';
  const totals = new Map();
  if (grouped) {
    for (const row of filteredHistory) {
      const { day } = operationMoment(row);
      const entry = totals.get(day) || { count: 0, added: 0, deducted: 0 };
      entry.count++;
      entry[row.type === 'add' ? 'added' : 'deducted'] += Math.round((number(row.fixedSAR) ?? 0) * 100);
      totals.set(day, entry);
    }
  }
  const latest = lastDeduct();
  let currentDay;
  $('historyList').innerHTML = pageSlice('history', filteredHistory).map(row => {
    const { day } = operationMoment(row);
    const header = grouped && day !== currentDay ? dayHeader(day, totals) : '';
    currentDay = day;
    return header + historyMarkup(row, { detailsOpen: open.has(row.id), grouped, latest: row === latest });
  }).join('')
    || `<p class="empty-line">${state.history.length ? 'مفيش عمليات مطابقة للفلاتر.' : 'السجل فاضي. أضف رصيد أو احفظ عمليات من النتائج.'}</p>`;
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
  $('historySort').value = 'newest';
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

let editing = null;

function openManual(mode, row = null) {
  manualMode = mode;
  editing = mode === 'edit' ? { row, date: '', time: '' } : null;
  const balance = mode === 'balance' || mode === 'edit';
  $('manualForm').reset();
  const now = new Date();
  $('manualDate').value = dayISO(now);
  $('manualTime').value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  $('manualCurrencyField').hidden = balance;
  $('manualCardField').hidden = balance;
  $('manualTypeField').hidden = !balance;
  $('manualError').hidden = true;
  $('manualTitle').textContent = editing ? 'تعديل العملية' : balance ? 'إضافة أو خصم رصيد بالريال' : 'إضافة عملية للتحويل';
  $('manualSubmit').textContent = editing ? 'حفظ التعديل' : balance ? 'حفظ في السجل' : 'إضافة للنتائج';
  $('manualAmount').closest('label').firstChild.textContent = editing ? 'المبلغ بالريال' : 'المبلغ';
  if (editing) {
    const moment = operationMoment(row);
    const date = new Date(moment.time);
    editing.date = moment.day || dayISO(date);
    editing.time = moment.hasTime ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}` : '';
    $('manualAmount').value = number(row.fixedSAR);
    $('manualType').value = row.type;
    $('manualDate').value = editing.date;
    $('manualTime').value = editing.time;
    $('manualNote').value = row.merchant || row.note || '';
  }
  showDialog($('manualDialog'));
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
  const time = $('manualTime').value;
  const operationDate = time ? `${day} ${time}` : day;
  const note = $('manualNote').value.trim();
  const id = newId();
  if (editing) return saveEdit(amount, { day, time, operationDate, note });
  if (manualMode === 'balance') {
    const row = {
      id, batchId: id, source: 'manual', type: $('manualType').value, savedAt: new Date().toISOString(),
      savedDay: day, operationDate, merchant: note || 'إدخال يدوي', note, currency: 'SAR', amount, fixedSAR: amount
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
    manualId: id, date: operationDate, merchant: note || 'عملية تحويل يدوية', card: $('manualCard').value.trim(),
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

async function saveEdit(amount, { day, time, operationDate, note }) {
  const { row } = editing;
  const dateChanged = day !== editing.date || time !== editing.time;
  const changes = {
    type: $('manualType').value, fixedSAR: round(amount), editedAt: new Date().toISOString(),
    ...(row.source === 'manual' && { amount: round(amount), note }),
    ...(note && { merchant: note }),
    ...(dateChanged && { operationDate, savedDay: day })
  };
  if (!await commit(current => ({
    ...current, history: current.history.map(item => item.id === row.id ? { ...item, ...changes } : item)
  }))) return showManualError();
  editing = null;
  $('manualDialog').close();
  renderBalance();
  renderHistory();
  notify('تم حفظ التعديل.');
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
  const headers = ['type', 'saved_at', 'operation_date', 'operation_at', 'merchant', 'card', 'channel', 'country', 'currency', 'amount', 'fx_fee',
    'vat_sar', 'operation_fee_sar', 'remaining_balance_sar', 'added_sar', 'deducted_sar', 'account', 'is_duplicate'];
  const rows = filteredHistory.map(row => [row.type, row.savedAt, row.operationDate, operationMoment(row).fromSave ? '' : operationDateText(operationMoment(row)), row.merchant || row.note, row.card, row.channel,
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

// ---------- Alerts: low balance and balance gaps (missing bank messages) ----------
function pendingGaps(current) {
  const { dismissedGaps, gapsIgnoredThrough } = cleanPrefs(current.prefs);
  const recorded = new Set(current.history.map(row => row.id));
  return findGaps(current.history, dismissedGaps).filter(gap =>
    !recorded.has('gap-' + encodeURIComponent(gap.key)) &&
    (gapsIgnoredThrough === null || operationMoment(gap.after).time > gapsIgnoredThrough));
}

async function addMissingAmount(button) {
  const gap = gaps().find(item => item.key === button.dataset.addGap);
  if (!gap || button.disabled || !confirm(`راجعت رسائل البنك؟ رصيدك هيزيد بمبلغ ${money(gap.missing)} ريال بتاريخ العملية التانية. تأكيد الإضافة؟`)) return;
  button.disabled = true;
  let added = false;
  const saved = await commit(current => {
    const match = pendingGaps(current).find(item => item.key === gap.key && item.missing === gap.missing);
    if (!match) return current;
    const id = 'gap-' + encodeURIComponent(match.key);
    const note = 'إضافة المبلغ الناقص';
    const row = {
      id, batchId: id, source: 'manual', type: 'add', savedAt: new Date().toISOString(),
      savedDay: operationMoment(match.after).day, operationDate: match.after.operationDate,
      merchant: note, note, card: match.after.card || '', currency: 'SAR',
      amount: match.missing, fixedSAR: match.missing
    };
    added = true;
    return { ...current, history: [...current.history, row] };
  });
  button.disabled = false;
  if (!saved) return;
  renderBalance();
  renderHistory();
  notify(added ? `تمت إضافة ${money(gap.missing)} ريال للرصيد.` : 'الفرق اتغيّر أو اتسجّل قبل كده. مفيش إضافة جديدة.');
}

let gapCache;

function gaps() {
  const dismissed = state.prefs.dismissedGaps;
  const through = state.prefs.gapsIgnoredThrough;
  if (gapCache?.history !== state.history || gapCache.dismissed !== dismissed || gapCache.through !== through) {
    gapCache = { history: state.history, dismissed, through, list: pendingGaps(state) };
  }
  return gapCache.list;
}

function renderAlerts(balance) {
  const low = state.prefs.lowBalance;
  const isLow = low !== null && state.history.length > 0 && balance < low;
  $('heroAlert').hidden = !isLow;
  $('heroAlert').textContent = isLow ? `⚠ الرصيد أقل من ${money(low)} ريال` : '';
  $('heroBalance').closest('.hero-balance').classList.toggle('is-low', isLow);
  $('lowBalanceInput').value = low ?? '';
  const list = gaps();
  const panel = $('gapPanel');
  panel.hidden = !list.length;
  if (list.length) {
    const point = row => `<b>${esc(row.merchant || 'عملية')}</b> <bdi class="stamp" dir="ltr">${esc(bankDateText(row))}</bdi>`;
    panel.innerHTML = `<div class="spot-head"><h2 id="gapTitle">غالبًا فيه رسالة خصم ناقصة</h2><span class="spot-age">${list.length}</span></div>
      ${list.length > 1 ? `<button class="button secondary gap-all" type="button" data-dismiss-all-gaps>مش ناقصة، تجاهل الكل (${list.length})</button>` : ''}
      <p>رصيد البنك في الرسائل دي نازل أكتر من المبالغ المسجلة. راجع رسائلك قبل الإضافة. الزر هيزوّد رصيدك بقيمة الفرق.</p>
      <ul class="gap-list">${list.slice(0, 5).map(gap => `<li>
        <span>بين ${point(gap.before)} و ${point(gap.after)}</span>
        <span class="gap-missing">ناقص حوالي <bdi dir="ltr">${money(gap.missing)} SAR</bdi> · بطاقة <bdi>${esc(gap.after.card || '—')}</bdi></span>
        <span class="gap-math">الرصيد نزل من <bdi dir="ltr">${money(gap.before.remainingBalanceSAR)}</bdi> لـ <bdi dir="ltr">${money(gap.after.remainingBalanceSAR)}</bdi>، والمسجّل <bdi dir="ltr">${money(number(gap.after.dueSAR))}</bdi></span>
        <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;justify-content:space-between">
          <button class="button primary" type="button" data-add-gap="${esc(gap.key)}">＋ إضافة المبلغ الناقص</button>
          <button class="text-button" type="button" data-dismiss-gap="${esc(gap.key)}">مش ناقصة، تجاهل</button>
        </div>
      </li>`).join('')}</ul>`;
  }
  if (window.parent !== window) {
    parent.postMessage({ type: 'mox1:status', balance, lowBalance: isLow, gaps: list.length }, location.origin);
  }
}

async function savePrefs(update) {
  return commit(current => ({ ...current, prefs: cleanPrefs({ ...cleanPrefs(current.prefs), ...update(cleanPrefs(current.prefs)) }) }), { track: false });
}

// ---------- Floating save bar: keeps "save" under the thumb while scrolling results ----------
function placeFloatingSave() {
  const bar = $('floatSave');
  const { top: visibleTop, bottom: visibleBottom } = visibleArea();
  const saveBar = $('saveBar').getBoundingClientRect();
  const workspace = $('mox1Workspace').getBoundingClientRect();
  const offscreen = saveBar.bottom < visibleTop || saveBar.top > visibleBottom;
  const show = activeTab === 'results' && !$('resultContent').hidden && !$('floatSaveButton').disabled
    && offscreen && workspace.bottom > visibleTop + 120 && matchMedia('(max-width: 900px)').matches;
  bar.hidden = !show;
  if (!show) return;
  const top = Math.min(visibleBottom, workspace.bottom) - bar.offsetHeight - 10;
  bar.style.top = `${Math.max(visibleTop + 10, top) + (window.frameElement ? 0 : scrollY)}px`;
}

// ---------- iPhone inbox: bank messages sent by the Shortcut ----------
const inbox = cloud?.inbox || null;
let inboxUnsubscribe;
let inboxBusy = false;
let inboxPending = [];
const inboxHandled = new Set();
const INBOX_URL = new URL('../api/mox1-inbox', location.href).href;

function connectInbox() {
  if (!inbox || cloudStopped || inboxUnsubscribe) return;
  try {
    inboxUnsubscribe = inbox.subscribe(messages => {
      inboxPending = messages.filter(message => !inboxHandled.has(message.id));
      processInbox();
    }, error => {
      inboxUnsubscribe = null;
      console.warn('[mox 1] iPhone inbox unavailable', error?.code || error?.name);
    });
  } catch (error) {
    console.warn('[mox 1] iPhone inbox unavailable', error?.code || error?.name);
  }
}

async function processInbox() {
  if (inboxBusy || cloudStopped || !inboxPending.length) return;
  inboxBusy = true;
  const batch = inboxPending;
  inboxPending = [];
  try {
    const tests = batch.filter(message => message.source === 'test');
    const real = batch.filter(message => message.source !== 'test');
    let recorded = 0, review = [];
    if (real.length) {
      const rates = { ...FALLBACK_RATES, ...state.exchange?.rates };
      const saved = await commit(current => {
        const result = inboxRows(real, current.history, { settings: current.settings, rates });
        recorded = result.rows.length;
        review = result.review;
        const prefs = cleanPrefs({ ...cleanPrefs(current.prefs), inboxLast: { at: Date.now(), count: real.length } });
        const draft = review.length ? { ...current.draft, entries: [...current.draft.entries, ...review] } : current.draft;
        return { ...current, history: recorded ? [...current.history, ...result.rows] : current.history, draft, prefs };
      }, { record: false });
      if (!saved) {
        inboxPending = [...batch, ...inboxPending];
        return;
      }
    }
    batch.forEach(message => inboxHandled.add(message.id));
    await inbox.remove(batch.map(message => message.id)).catch(error => {
      console.warn('[mox 1] Could not clear the iPhone inbox', error?.code || error?.name);
    });
    if (tests.length) {
      $('iphoneTestResult').textContent = '✓ الربط شغال: رسالة التجربة وصلت لحسابك.';
      notify('✓ رسالة التجربة وصلت من الآيفون. الربط شغال.');
    }
    if (recorded || review.length) {
      renderBalance();
      if (activeTab === 'history') renderHistory();
      if (activeTab === 'results') renderResults();
      $('resultCount').textContent = state.draft.entries.length;
      $('resultCount').hidden = !state.draft.entries.length;
      notify(`📩 اتسجلت ${recorded} عملية خصم من رسائل الآيفون${review.length ? ` و${review.length} محتاجة مراجعة في النتائج` : ''}.`);
      if (window.parent !== window && recorded) parent.postMessage({ type: 'mox1:recorded', count: recorded }, location.origin);
    }
    renderIphoneStatus();
  } catch (error) {
    console.warn('[mox 1] iPhone inbox processing failed', error);
  } finally {
    inboxBusy = false;
    if (inboxPending.length) processInbox();
  }
}

let inboxKey = '';
const inboxToken = () => inboxKey && inbox ? `${inbox.uid}.${inboxKey}` : '';
// The whole Shortcut setup is this one link: the token rides in it, the message is the body.
const readyUrl = () => inboxToken() ? `${INBOX_URL}?t=${inboxToken()}` : '';

function renderIphoneStatus() {
  const status = $('iphoneStatus');
  const last = state.prefs.inboxLast;
  if (!cloud) status.textContent = 'محتاج تسجيل دخول بحساب Google عشان الرسائل توصل لحسابك.';
  else if (!inboxKey) status.textContent = 'اربط الآيفون مرة واحدة، وكل رسالة خصم توصلك تتسجل هنا لوحدها.';
  else status.textContent = last ? `✓ مربوط · آخر رسائل وصلت ${relativeAge(last.at)}` : '✓ مربوط · مستني أول رسالة من الآيفون';
  $('openIphone').textContent = inboxKey ? 'إعدادات الربط' : 'ربط الآيفون';
}

function renderIphoneDialog() {
  $('iphoneNeedsLogin').hidden = Boolean(inbox);
  $('iphoneSteps').hidden = !inbox;
  const token = inboxToken();
  $('iphoneUrl').hidden = !token;
  $('iphoneUrl').textContent = readyUrl();
  $('copyUrl').hidden = !token;
  $('makeToken').textContent = token ? 'تغيير الرابط' : 'اعمل الرابط';
  $('makeToken').className = `button ${token ? 'secondary' : 'primary'}`;
  $('iphoneTokenHint').textContent = token
    ? 'ده رابطك، فيه رمز خاص بحسابك. متبعتهوش لحد.'
    : 'اضغط «اعمل الرابط» مرة واحدة. الرابط هيبقى فيه رمز خاص بحسابك، فمتبعتهوش لحد.';
  $('testIphone').disabled = !token;
}

async function openIphone() {
  renderIphoneDialog();
  showDialog($('iphoneDialog'));
  if (inbox && !inboxKey) {
    inboxKey = await inbox.readKey().catch(() => '');
    renderIphoneDialog();
    renderIphoneStatus();
  }
}

async function makeToken() {
  if (!inbox) return;
  if (inboxKey && !confirm('تغيير الرابط هيوقف الاختصار القديم لحد ما تحط الرابط الجديد فيه. تكمل؟')) return;
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const key = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  try {
    await inbox.saveKey(key);
    inboxKey = key;
    renderIphoneDialog();
    renderIphoneStatus();
    $('iphoneTestResult').textContent = 'اتعمل الرابط. اضغط «نسخ الرابط».';
  } catch (error) {
    $('iphoneTestResult').textContent = `تعذّر عمل الرابط (${error?.code || 'unknown'}). اتأكد من الإنترنت وحاول تاني.`;
  }
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    $('iphoneTestResult').textContent = `✓ اتنسخ ${label}.`;
  } catch {
    $('iphoneTestResult').textContent = `انسخ ${label} يدوي من المربع.`;
  }
}

async function testIphone() {
  const token = inboxToken();
  if (!token) return;
  $('testIphone').disabled = true;
  $('iphoneTestResult').textContent = 'بنبعت رسالة تجربة…';
  try {
    // Sent exactly the way the Shortcut sends it: the ready link, the message as the body.
    const response = await fetch(`${readyUrl()}&test=1`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: EXAMPLE.split('\n\n')[0]
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 401) $('rulesStep').open = true;
    $('iphoneTestResult').textContent = response.ok
      ? 'اتبعتت. مستنيين توصل لحسابك…'
      : body.message || 'الموقع مردش. لو بتجرب على localhost، التجربة بتشتغل على الموقع المرفوع بس.';
  } catch {
    $('iphoneTestResult').textContent = 'تعذّر الاتصال. التجربة بتشتغل على الموقع المرفوع (mox-v4.vercel.app).';
  } finally {
    $('testIphone').disabled = false;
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
  $('selectEligible').onclick = () => {
    selectNew({ includeBeforeCheckpoint: true });
    if ($('resultSort').value === 'saved') {
      $('resultSort').value = 'unsaved';
      pages.result = 1;
    }
    renderResults();
  };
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
  $('historySearch').oninput = $('historyType').onchange = $('historySort').onchange = () => { pages.history = 1; renderHistory(); };
  for (const id of ['historyFrom', 'historyTo']) $(id).onchange = () => { markPeriod('custom'); pages.history = 1; renderHistory(); };
  $('historyList').onclick = event => {
    const button = event.target.closest('[data-delete]');
    if (button) deleteEntries(state.history.filter(row => row.id === button.dataset.delete), 'عملية واحدة');
    const edit = event.target.closest('[data-edit]');
    const row = edit && state.history.find(item => item.id === edit.dataset.edit);
    if (row) openManual('edit', row);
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
  document.addEventListener('click', async event => {
    if (event.target.closest('[data-copy-checkpoint]')) copyCheckpoint();
    if (event.target.closest('[data-show-last]')) showLastDeduct();
    const addGap = event.target.closest('[data-add-gap]');
    if (addGap) return addMissingAmount(addGap);
    const gap = event.target.closest('[data-dismiss-gap]');
    if (gap && await savePrefs(prefs => ({ dismissedGaps: [...prefs.dismissedGaps, gap.dataset.dismissGap] }))) renderBalance();
    if (event.target.closest('[data-dismiss-all-gaps]')) {
      const list = gaps();
      if (!list.length || !confirm(`هتتجاهل ${list.length} تحذير. أي رسالة ناقصة بعد آخر عملية فيهم هتظهر عادي. تكمل؟`)) return;
      const through = Math.max(...list.map(item => operationMoment(item.after).time));
      if (await savePrefs(() => ({ gapsIgnoredThrough: through }))) renderBalance();
    }
  });

  $('convertAndSave').onclick = () => convertMessages(null, { autoSave: true });
  $('floatSaveButton').onclick = saveSelection;
  $('saveType').onchange = () => updateSelection();
  $('alertForm').onsubmit = async event => {
    event.preventDefault();
    const value = $('lowBalanceInput').value.trim();
    if (!await savePrefs(() => ({ lowBalance: value === '' ? null : Number(value) }))) return;
    renderBalance();
    notify(value === '' ? 'اتلغى تنبيه الرصيد.' : `هنبّهك لما الرصيد يقل عن ${money(Number(value))} ريال.`);
  };

  $('openIphone').onclick = openIphone;
  $('closeIphone').onclick = () => $('iphoneDialog').close();
  $('makeToken').onclick = makeToken;
  $('copyUrl').onclick = () => copyText(readyUrl(), 'الرابط');
  $('copyRules').onclick = async () => {
    try {
      const response = await fetch(new URL('../firestore.rules', location.href), { cache: 'no-store' });
      if (!response.ok) throw new Error('rules unavailable');
      await copyText(await response.text(), 'القواعد');
    } catch {
      $('iphoneTestResult').textContent = 'تعذّر تحميل القواعد. انسخها من ملف firestore.rules في المشروع.';
    }
  };
  $('testIphone').onclick = testIphone;

  const host = window.frameElement ? parent : window;
  host.addEventListener('scroll', placeFloatingSave, { passive: true });
  host.addEventListener('resize', placeFloatingSave);
  window.addEventListener('pagehide', () => {
    host.removeEventListener('scroll', placeFloatingSave);
    host.removeEventListener('resize', placeFloatingSave);
  }, { once: true });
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
  installStepButtons();
  bindEvents();
  renderCloudStatus();
  renderIphoneStatus();
  if (cloud) {
    const resumeCloud = () => { renderCloudStatus(); connectCloud(); flushCloud(); };
    window.addEventListener('online', resumeCloud);
    window.addEventListener('offline', renderCloudStatus);
    window.addEventListener('pagehide', event => {
      cloudStopped = true;
      clearTimeout(cloudRetry);
      cloudUnsubscribe?.();
      cloudUnsubscribe = null;
      inboxUnsubscribe?.();
      inboxUnsubscribe = null;
      if (event.persisted) cloudReady = false;
    });
    window.addEventListener('pageshow', event => {
      if (event.persisted) { cloudStopped = false; resumeCloud(); connectInbox(); }
    });
    connectCloud();
    connectInbox();
    inbox?.readKey().then(key => { inboxKey = key; renderIphoneStatus(); }).catch(() => {});
  }
}

start().catch(error => {
  console.error('[mox 1] Startup failed', error);
  notify('تعذّر فتح سجل mox 1 على المتصفح ده. اتأكد إن حفظ بيانات الموقع متاح.', 'error');
}).finally(() => { $('mox1Workspace').inert = false; });
