// ============================================================
// app.js — MOX-V4 Main Application
// ============================================================
// Architecture: IndexedDB (local cache) + Firestore (cloud sync)
// Authentication: Google Sign-In via Firebase Auth
// RTL Arabic UI — all user-facing text in Arabic.
// ============================================================

import {
  initAuth, showLoginScreen, hideLoginScreen,
  signOutUser, renderUserProfile, getCurrentUser
} from './auth.js';

import {
  initCloudSync, stopCloudSync, loadCloudState, syncTransaction, createMox1CloudBridge,
  syncDeleteTransaction, syncPreset, syncDeletePreset, syncSettings,
  syncFixedExpense, syncDeleteFixedExpense, syncVariableExpense,
  syncDeleteVariableExpense, syncTransactionBatch, syncPresetBatch,
  syncClearAllTransactions,
  syncAuditEntry, mergeTransactions, mergePresets, getLastSyncMeta,
  updateSyncMeta, onSyncStatusChange, getSyncStatus, SyncStatus,
  initNetworkMonitor, setPendingCount
} from './cloud-sync.js?v=25';

import {
  isMigrated, markMigrated, showMigrationDialog, closeMigrationDialog,
  showMigrationError, runMigration
} from './migration.js?v=25';

(() => {
  'use strict';

  // ============================================================
  // Constants
  // ============================================================
  const APP_NAME   = 'MOX-V4';
  const DB_VERSION = 1;
  const STORE      = 'kv';
  const STATE_KEY  = 'state';
  const MAX_BACKUPS = 5;

  const COLORS = ['#6c7cff','#2dd4bf','#38bdf8','#f59e0b','#fb7185','#a78bfa','#34d399','#f472b6','#60a5fa','#f97316','#22c55e','#e879f9'];

  // IndexedDB name is per-user to prevent data bleed on logout.
  let DB_NAME = 'mox-v4-db'; // updated with uid after login

  // Legacy keys for one-time migration from old localStorage-based app.
  const legacyKeys = {
    rows:            'profit_calculator_rows_v7',
    presets:         'profit_calculator_presets_v7',
    fixedExpenses:   'profit_calculator_fixed_expenses_v2',
    variableExpenses:'profit_variable_expenses_v1',
    serviceColors:   'profit_service_colors_v1',
    walletRate:      'profit_wallet_dollar_rate_v2',
    expenseRate:     'profit_expenses_dollar_rate_v2',
  };

  // ============================================================
  // Runtime State
  // ============================================================
  let db;
  let state;
  let walletParsed = [];
  let historySort  = { key: 'date', dir: 'desc' };
  let lastUndo     = null;
  let bulkPresetMode      = false;
  let bulkPresetSelection = new Set();
  let historySelectionMode = false;
  let historySelected      = new Set();
  let historyPage = 1;
  let historyBulkSaving = false;
  const HISTORY_PAGE_SIZE = 100;
  let quickCart    = [];
  let quickCartSaving = false;
  let cashierTab = 'cart';
  let cashierFavoritesOnly = false;
  let amountSaving = false;
  let manualSaving = false;
  let manualSavePreferenceBeforeCopy = null;
  let atomicWriteFinished = null;
  let _isOnline    = navigator.onLine;

  // ============================================================
  // DOM Helpers
  // ============================================================
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const nowIso  = () => new Date().toISOString();
  const todayISO = () => localDateISO(new Date());
  const uid = (prefix='id') => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2,9)}`;
  const num = (v) => Number(v) || 0;
  const qty = (v) => Math.max(1, Math.floor(Number(v) || 1));
  const fmt = (v, digits = 2) => num(v).toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits});
  const fmtSmart = (v) => { const n = num(v); return n % 1 === 0 ? fmt(n, 0) : fmt(n, 2); };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":"&#39;",'"':'&quot;'}[m]));
  const normalize = (v) => String(v ?? '').toLowerCase().normalize('NFKC').replace(/[أإآ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').replace(/\s+/g,' ').trim();
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  function localDateISO(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth()+1).padStart(2,'0');
    const d = String(date.getDate()).padStart(2,'0');
    return `${y}-${m}-${d}`;
  }
  function parseISO(s) {
    const m = String(s||'').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? new Date(+m[1], +m[2]-1, +m[3]) : null;
  }
  function addDays(date,n){ const d=new Date(date);d.setDate(d.getDate()+n);return d; }
  function startOfMonth(date){ return new Date(date.getFullYear(),date.getMonth(),1); }
  function endOfMonth(date){ return new Date(date.getFullYear(),date.getMonth()+1,0); }
  function dateLabel(s){ const d=parseISO(s);return d?`${d.getDate()}/${d.getMonth()+1}`:''; }
  function transactionRecordedTime(transaction) {
    const recorded = new Date(transaction.createdAt);
    return Number.isNaN(recorded.getTime()) ? '' : recorded.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  }
  function fullDateLabel(s){ const d=parseISO(s);return d?d.toLocaleDateString('ar-EG',{day:'numeric',month:'short',year:'numeric'}):''; }
  function englishDigits(v){ return String(v??'').replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/٫/g,'.').replace(/٬/g,','); }
  const normalizePresetText = value => normalize(englishDigits(value).replace(/[\u0640\u064b-\u065f\u0670]/g, ''));
  function presetMatchesQuery(preset, query) {
    const text = normalizePresetText(`${preset.item} ${preset.offer} ${preset.paid}`);
    return query.split(' ').every(term => text.includes(term));
  }

  function hashText(text){
    let h=2166136261;
    for(const ch of String(text)){ h^=ch.charCodeAt(0); h=Math.imul(h,16777619); }
    return Math.abs(h>>>0);
  }
  function serviceColor(name){
    const saved=state?.settings?.serviceColors?.[name];
    return saved || COLORS[hashText(name) % COLORS.length];
  }

  // ============================================================
  // State Shape
  // ============================================================
  function emptyState() {
    return {
      version: 3,
      transactions: [],
      presets: [],
      fixedExpenses: [],
      variableExpenses: [],
      closings: [],
      audit: [],
      settings: {
        walletRate: 53,
        expenseRate: 53,
        serviceColors: {},
        migratedLegacy: false,
        lastView: 'today',
        quickPresetServiceFilter: '',
        presetSortOrder: 'natural-asc'
      },
      meta: { createdAt: nowIso(), updatedAt: nowIso() }
    };
  }

  // ============================================================
  // IndexedDB — user-scoped
  // ============================================================
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE);
      };
      req.onsuccess = () => { db = req.result; resolve(db); };
      req.onerror  = () => reject(req.error);
    });
  }
  function idbGet(key){ return new Promise((resolve,reject)=>{ const tx=db.transaction(STORE,'readonly'),req=tx.objectStore(STORE).get(key);req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error); }); }
  function idbSet(key,value){
    if (key === STATE_KEY && atomicWriteFinished) {
      const database = db;
      // A navigation or sync update can arrive while a ledger change is being saved.
      // Persist the settled state so a rolled-back change cannot leak into that write.
      return atomicWriteFinished.then(() => {
        if (database === db) return idbSet(key, sanitizeState(state));
      });
    }
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(STORE,'readwrite');
      tx.objectStore(STORE).put(value,key);
      tx.oncomplete=()=>resolve();
      tx.onerror=()=>reject(tx.error);
      tx.onabort=()=>reject(tx.error||new Error('aborted'));
    });
  }
  function idbDelete(key){ return new Promise((resolve,reject)=>{ const tx=db.transaction(STORE,'readwrite');tx.objectStore(STORE).delete(key);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error); }); }
  function idbKeys(){ return new Promise((resolve,reject)=>{ const tx=db.transaction(STORE,'readonly'),req=tx.objectStore(STORE).getAllKeys();req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error); }); }

  // ============================================================
  // Normalize / Sanitize
  // ============================================================
  function normalizeTransaction(r) {
    return {
      id:              r.id || uid('tx'),
      date:            String(r.date || todayISO()).slice(0,10),
      item:            String(r.item || '').trim(),
      offer:           String(r.offer || '').trim(),
      paid:            num(r.paid),
      deducted:        num(r.deducted),
      quantity:        qty(r.quantity),
      note:            String(r.note || ''),
      source:          r.source || 'manual',
      externalRef:     r.externalRef || r.ref || '',
      archived:        Boolean(r.archived),
      // Classification support for unclassified wallet imports.
      classificationStatus: r.classificationStatus || ((String(r.item||'').trim() && String(r.offer||'').trim()) ? 'classified' : 'unclassified'),
      createdAt:       r.createdAt || nowIso(),
      updatedAt:       r.updatedAt || r.createdAt || nowIso()
    };
  }
  function normalizePreset(p){
    return { id:p.id||uid('preset'),item:String(p.item||'').trim(),offer:String(p.offer||'').trim(),paid:num(p.paid),deducted:num(p.deducted),customOrder:num(p.customOrder||p.order||0),active:p.active!==false,usageCount:num(p.usageCount),lastUsedAt:p.lastUsedAt||'',createdAt:p.createdAt||nowIso(),updatedAt:p.updatedAt||p.createdAt||nowIso() };
  }
  function normalizeFixedExpense(e){
    return { id:e.id||uid('fx'),name:String(e.name||'').trim(),amount:num(e.amount),recurrence:['once','monthly','yearly'].includes(e.recurrence)?e.recurrence:'monthly',startDate:String(e.startDate||e.date||todayISO()).slice(0,10),note:String(e.note||''),createdAt:e.createdAt||nowIso() };
  }
  function normalizeVariableExpense(e){
    return { id:e.id||uid('vx'),name:String(e.name||'').trim(),amount:num(e.amount),date:String(e.date||todayISO()).slice(0,10),note:String(e.note||''),category:e.category||'أخرى',createdAt:e.createdAt||nowIso() };
  }
  function sanitizeState(s) {
    const base=emptyState(), x={...base,...(s||{})};
    x.transactions=(x.transactions||x.rows||[]).map(normalizeTransaction);
    x.presets=(x.presets||[]).map(normalizePreset);
    x.fixedExpenses=(x.fixedExpenses||x.expenses||[]).map(normalizeFixedExpense);
    x.variableExpenses=(x.variableExpenses||[]).map(normalizeVariableExpense);
    x.closings=Array.isArray(x.closings)?x.closings:[];
    x.audit=Array.isArray(x.audit)?x.audit.slice(-500):[];
    x.settings={...base.settings,...(x.settings||{})};
    x.meta={...base.meta,...(x.meta||{})};
    delete x.rows; delete x.expenses;
    return x;
  }

  function readJsonStorage(key, fallback=[]) { try { const raw=localStorage.getItem(key);return raw?JSON.parse(raw):fallback; } catch { return fallback; } }

  // ============================================================
  // Legacy localStorage migration (one-time, per device)
  // ============================================================
  async function migrateLegacy() {
    const s=emptyState();
    const rows=readJsonStorage(legacyKeys.rows,[]);
    const presets=readJsonStorage(legacyKeys.presets,[]);
    const fixed=readJsonStorage(legacyKeys.fixedExpenses,[]);
    const variable=readJsonStorage(legacyKeys.variableExpenses,[]);
    const colors=readJsonStorage(legacyKeys.serviceColors,{});
    if(rows.length||presets.length||fixed.length||variable.length){
      s.transactions=rows.map(normalizeTransaction);
      s.presets=presets.map(normalizePreset);
      s.fixedExpenses=fixed.map(e=>normalizeFixedExpense({...e,recurrence:e.recurrence||'monthly',startDate:e.startDate||todayISO()}));
      s.variableExpenses=variable.map(normalizeVariableExpense);
      s.settings.serviceColors=colors||{};
      s.settings.walletRate=num(localStorage.getItem(legacyKeys.walletRate))||53;
      s.settings.expenseRate=num(localStorage.getItem(legacyKeys.expenseRate))||53;
      s.settings.migratedLegacy=true;
      audit(s,'ترحيل تلقائي','',`تم ترحيل ${s.transactions.length} عملية و${s.presets.length} عرض من النسخة القديمة.`);
      await idbSet(STATE_KEY,s);
      await createSafetySnapshot('legacy-migration',s);
      toast('تم نقل بيانات النسخة القديمة إلى MOX-V4 تلقائيًا.','success',5000);
    }
    return s;
  }

  // ============================================================
  // Audit Log
  // ============================================================
  function audit(target, action, date, details) {
    target.audit||=[];
    target.audit.push({id:uid('audit'),at:nowIso(),action,date:date||'',details:typeof details==='string'?details:JSON.stringify(details||{})});
    target.audit=target.audit.slice(-500);
  }

  // Helper to read un-scoped legacy IndexedDB databases (e.g. mox-v2-db)
  async function readLegacyIndexedDB(name) {
    // Avoid creating an empty database as a side effect of probing.
    try {
      if (typeof indexedDB.databases === 'function') {
        const existing = await indexedDB.databases();
        if (!existing.some(d => d.name === name)) return null;
      }
    } catch { /* databases() unsupported — probe anyway */ }
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(name);
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const legacyDb = req.result;
          if (!legacyDb.objectStoreNames.contains(STORE)) {
            legacyDb.close();
            return resolve(null);
          }
          try {
            const tx = legacyDb.transaction(STORE, 'readonly');
            const store = tx.objectStore(STORE);
            const getReq = store.get(STATE_KEY);
            getReq.onsuccess = () => {
              const val = getReq.result;
              legacyDb.close();
              resolve(val || null);
            };
            getReq.onerror = () => { legacyDb.close(); resolve(null); };
          } catch {
            legacyDb.close();
            resolve(null);
          }
        };
      } catch {
        resolve(null);
      }
    });
  }

  // ============================================================
  // Load / Save State (IndexedDB)
  // ============================================================
  // allowLegacy: guest sessions may adopt old un-scoped databases from this
  // device. Signed-in sessions never silently inherit device-local data —
  // that transfer only happens through the explicit migration dialog.
  async function loadState(allowLegacy = true) {
    let saved = await idbGet(STATE_KEY);
    if (!saved && allowLegacy) {
      // Check for existing data in un-scoped IndexedDB from MOX-V2 / previous versions
      const legacyIdbState = (await readLegacyIndexedDB('mox-v2-db')) || (await readLegacyIndexedDB('mox-v4-db'));
      if (legacyIdbState && (legacyIdbState.transactions?.length || legacyIdbState.presets?.length)) {
        saved = legacyIdbState;
      }
    }
    if (saved) state = sanitizeState(saved);
    else if (allowLegacy) state = sanitizeState(await migrateLegacy());
    else state = sanitizeState(emptyState());
    await idbSet(STATE_KEY, state);
  }

  async function saveState(reason='update') {
    state.meta.updatedAt = nowIso();
    state.meta.reason    = reason;
    const clean = sanitizeState(state);
    await idbSet(STATE_KEY, clean);
    renderStorageInfo();
    return clean;
  }

  function cleanBackupState(source=state) {
    const s=sanitizeState(JSON.parse(JSON.stringify(source)));
    s.audit=s.audit.slice(-250);
    return s;
  }

  async function createSafetySnapshot(label='auto', source=state) {
    const key=`backup:${Date.now()}`;
    await idbSet(key,{label,at:nowIso(),state:cleanBackupState(source)});
    const keys=(await idbKeys()).filter(k=>String(k).startsWith('backup:')).sort().reverse();
    for(const old of keys.slice(MAX_BACKUPS)) await idbDelete(old);
  }

  async function restoreLatestSafety() {
    const keys=(await idbKeys()).filter(k=>String(k).startsWith('backup:')).sort().reverse();
    if(!keys.length) return toast('لا توجد نسخة أمان محفوظة.','error');
    if(!confirm('استرجاع آخر نسخة أمان؟ سيتم أخذ نسخة من الوضع الحالي أولًا.')) return;
    await createSafetySnapshot('before-safety-restore');
    const snap=await idbGet(keys[0]);
    state=sanitizeState(snap.state);
    await saveState('restore-safety');
    _cloudSync(async()=>{
      const { uploadFullState: upload } = await import('./cloud-sync.js?v=25');
      await upload(state,()=>{});
    });
    renderAll();
    toast('تم استرجاع آخر نسخة أمان.','success');
  }

  // ============================================================
  // Financial Calculations
  // ============================================================
  function txFinancials(t){ const q=qty(t.quantity); return {income:num(t.paid)*q,cost:num(t.deducted)*q,profit:(num(t.paid)-num(t.deducted))*q,quantity:q}; }
  function rangeRows(from='',to='',includeArchived=false){ return state.transactions.filter(t=>(includeArchived||!t.archived)&&t.classificationStatus!=='unclassified'&&(!from||t.date>=from)&&(!to||t.date<=to)); }
  function rangeVariableExpenses(from='',to=''){ return state.variableExpenses.filter(e=>(!from||e.date>=from)&&(!to||e.date<=to)); }
  function monthIndex(date){ return date.getFullYear()*12+date.getMonth(); }
  function fixedExpenseOccurrences(e,from,to){
    const start=parseISO(e.startDate),f=parseISO(from),end=parseISO(to);
    if(!start||!f||!end||end<f) return 0;
    if(e.recurrence==='once') return e.startDate>=from&&e.startDate<=to?1:0;
    if(e.recurrence==='monthly'){ const firstMonth=Math.max(monthIndex(start),monthIndex(f));const lastMonth=monthIndex(end);return Math.max(0,lastMonth-firstMonth+1); }
    if(e.recurrence==='yearly'){ let count=0;for(let y=Math.max(start.getFullYear(),f.getFullYear());y<=end.getFullYear();y++){const d=new Date(y,start.getMonth(),Math.min(start.getDate(),new Date(y,start.getMonth()+1,0).getDate()));if(d>=start&&d>=f&&d<=end)count++;}return count; }
    return 0;
  }
  function fixedExpenseTotal(from,to){ return state.fixedExpenses.reduce((s,e)=>s+num(e.amount)*fixedExpenseOccurrences(e,from,to),0); }
  function statsForRange(from,to){ const rows=rangeRows(from,to);const tx=rows.map(txFinancials);const income=tx.reduce((s,x)=>s+x.income,0),cost=tx.reduce((s,x)=>s+x.cost,0);const variable=rangeVariableExpenses(from,to).reduce((s,e)=>s+num(e.amount),0);const fixed=from&&to?fixedExpenseTotal(from,to):0;return {rows,income,cost,variable,fixed,profit:income-cost-variable-fixed,count:rows.reduce((s,r)=>s+qty(r.quantity),0)}; }
  function repairLegacyFixedExpenseStartDates(){
    if(state?.settings?.fixedExpenseHistoryRepaired) return false;
    const dates=state.transactions.map(t=>t.date).filter(Boolean).sort();
    if(!dates.length){state.settings.fixedExpenseHistoryRepaired=true;return false;}
    const earliest=parseISO(dates[0]);
    if(!earliest){state.settings.fixedExpenseHistoryRepaired=true;return false;}
    const earliestMonth=localDateISO(new Date(earliest.getFullYear(),earliest.getMonth(),1));
    const todayStart=new Date();todayStart.setHours(0,0,0,0);
    let changed=false;
    // Only backdate expenses with a missing or non-historical start date.
    // A deliberately past-dated startDate is respected as-is.
    state.fixedExpenses.forEach(e=>{
      if(e.recurrence!=='monthly')return;
      const sd=parseISO(e.startDate);
      if(!e.startDate||!sd||sd>=todayStart){e.startDate=earliestMonth;changed=true;}
    });
    state.settings.fixedExpenseHistoryRepaired=true;
    return changed;
  }

  // ============================================================
  // Toast Notifications
  // ============================================================
  function toast(message, type='success', duration=3200, undoFn=null) {
    const openDialog=document.querySelector('dialog[open]');
    let host=$('toastHost');
    if(openDialog){
      host=openDialog.querySelector('.dialog-toast-host');
      if(!host){host=document.createElement('div');host.className='dialog-toast-host';openDialog.appendChild(host);}
    }
    if(!host) return;
    const el=document.createElement('div');el.className=`toast ${type}`;
    el.innerHTML=`<div style="display:flex;gap:10px;align-items:center;justify-content:space-between"><span>${esc(message)}</span>${undoFn?'<button class="mini-btn">تراجع</button>':''}</div>`;
    host.appendChild(el);
    if(undoFn) el.querySelector('button').onclick=async()=>{await undoFn();el.remove();};
    setTimeout(()=>el.remove(),duration);
  }
  window.moxToast = toast;

  function setDialogError(dialogId, message='', focusId=''){
    const dialog=$(dialogId); if(!dialog) return;
    const box=dialog.querySelector('.dialog-error');
    if(box){box.textContent=message;box.classList.toggle('hidden',!message);}
    if(focusId&&message) setTimeout(()=>$(focusId)?.focus(),30);
  }
  function closeDialog(id){ const d=$(id);if(d?.open)d.close();setDialogError(id,''); }

  // ============================================================
  // Navigation
  // ============================================================
  let mox1FrameObserver;

  function resizeMox1Frame() {
    const frame = $('mox1Frame');
    const workspace = frame.contentDocument?.getElementById('mox1Workspace');
    if (!workspace || !$('view-mox1').classList.contains('active')) return;
    const height = Math.ceil(workspace.getBoundingClientRect().height);
    if (height) frame.style.height = `${height}px`;
  }

  function openMox1() {
    const frame = $('mox1Frame');
    if (!frame.hasAttribute('src')) {
      frame.dataset.storageScope = DB_NAME;
      const user = getCurrentUser();
      frame.mox1Cloud = user && DB_NAME === `mox-v4-${user.uid}` ? createMox1CloudBridge(user.uid) : null;
      frame.onload = () => {
        mox1FrameObserver?.disconnect();
        const workspace = frame.contentDocument?.getElementById('mox1Workspace');
        if (!workspace) return;
        resizeMox1Frame();
        mox1FrameObserver = new ResizeObserver(resizeMox1Frame);
        mox1FrameObserver.observe(workspace);
      };
      frame.src = './mox1/index.html?v=26';
    }
    resizeMox1Frame();
  }

  function goView(name) {
    if(!$(`view-${name}`)) name='today';
    $('view-today').classList.remove('mobile-smart-view');
    $$('.view').forEach(v=>v.classList.toggle('active',v.id===`view-${name}`));
    $$('.nav-item,.mobile-nav button[data-view]').forEach(b=>b.classList.toggle('active',b.dataset.view===name));
    state.settings.lastView=name; saveState('view');
    $('viewTitle').textContent={today:'اليوم',add:'إضافة عملية',history:'سجل العمليات',reports:'التقارير',settings:'الإعدادات',mox1:'mox 1'}[name]||APP_NAME;
    if(name==='today')   renderToday();
    if(name==='add')     renderAdd();
    if(name==='history') renderHistory();
    if(name==='reports') renderReports();
    if(name==='settings') renderSettings();
    if(name==='mox1') openMox1();
    if (name === 'mox1' && location.hash !== '#mox1') window.history.replaceState(null, '', '#mox1');
    if (name !== 'mox1' && location.hash === '#mox1') window.history.replaceState(null, '', location.pathname + location.search);
    updateMobileHeader();
    window.scrollTo({top:0,behavior:'instant'});
  }
  // mox 1 reports its balance and missing bank messages so the nav can flag them.
  // lastMox1Status: { balance (SAR), lowBalance, gaps } once mox 1 has loaded, else null.
  let lastMox1Status = null;
  function setMox1Badge(status) {
    if (!status) lastMox1Status = null;
    const alert = status?.lowBalance ? 'رصيد mox 1 قليل' : status?.gaps ? 'فيه رسالة خصم ناقصة في mox 1' : '';
    for (const button of $$('[data-view="mox1"]')) {
      button.classList.toggle('mox1-alert', Boolean(alert));
      if (alert) button.setAttribute('title', alert);
      else button.removeAttribute('title');
    }
  }
  window.addEventListener('message', event => {
    if (event.origin !== location.origin || event.source !== $('mox1Frame')?.contentWindow) return;
    if (event.data?.type === 'mox1:status') { lastMox1Status = event.data; setMox1Badge(event.data); }
    if (event.data?.type === 'mox1:recorded' && !$('view-mox1').classList.contains('active')) {
      toast(`📩 اتسجلت ${event.data.count} عملية خصم من رسائل الآيفون في mox 1.`);
    }
  });
  // Following a #mox1 link while the app is already open switches to mox 1.
  window.addEventListener('hashchange', () => {
    if (location.hash === '#mox1' && state && !$('view-mox1')?.classList.contains('active')) goView('mox1');
  });
  function setSettingsTab(tab) {
    $$('.settings-tab').forEach(b=>b.classList.toggle('active',b.dataset.tab===tab));
    $$('.settings-pane').forEach(p=>p.classList.toggle('active',p.id===`settings-${tab}`));
    if(tab==='presets') renderPresetManager();
    if(tab==='expenses') renderExpenses();
    if(tab==='data') renderStorageInfo();
    if(tab==='account') renderAccountTab();
  }

  // ============================================================
  // Sync Status UI
  // ============================================================
  function renderSyncStatus() {
    let el = $('moxSyncStatus');
    if (!el) {
      el = document.createElement('div');
      el.id = 'moxSyncStatus';
      el.className = 'mox-sync-status';
      const topbar = document.querySelector('.topbar .top-actions');
      if (topbar) topbar.prepend(el);
    }

    const user = getCurrentUser();
    if (!user) {
      el.title = 'الوضع المحلي — انقر لتسجيل الدخول بحساب Google';
      el.onclick = () => showLoginScreen();
      el.innerHTML = `
        <span class="sync-dot guest"></span>
        <span>وضع محلي</span>
        <button id="moxTopSyncLoginBtn" class="mox-top-login-btn" type="button" title="تسجيل الدخول لتفعيل المزامنة السحابية">تسجيل الدخول ☁️</button>
      `;
      const btn = el.querySelector('#moxTopSyncLoginBtn');
      if (btn) btn.onclick = (e) => { e.stopPropagation(); showLoginScreen(); };
      updateMobileHeader();
      return;
    }

    el.title = 'انقر لإدارة الحساب والمزامنة السحابية';
    el.onclick = () => {
      goView('settings');
      setSettingsTab('account');
    };

    const { status, pendingCount } = getSyncStatus();
    const labels = {
      [SyncStatus.ONLINE]:  `<span class="sync-dot online"></span> متصل — تمت المزامنة`,
      [SyncStatus.SYNCING]: `<span class="sync-dot syncing"></span> جارٍ المزامنة…`,
      [SyncStatus.PENDING]: `<span class="sync-dot pending"></span> ${pendingCount} تغيير في انتظار المزامنة`,
      [SyncStatus.OFFLINE]: `<span class="sync-dot offline"></span> بدون إنترنت`,
      [SyncStatus.ERROR]:   `<span class="sync-dot error"></span> فشل في المزامنة`,
    };
    el.innerHTML = labels[status] || labels[SyncStatus.OFFLINE];
    updateMobileHeader();
  }

  // ============================================================
  // Dashboard (Today)
  // ============================================================
  function renderToday() {
    renderMobileToday();
    const t=todayISO(),y=localDateISO(addDays(new Date(),-1));
    const s=statsForRange(t,t),sy=statsForRange(y,y);
    $('kpiIncome').textContent=fmt(s.income);$('kpiCost').textContent=fmt(s.cost);$('kpiProfit').textContent=fmt(s.profit);$('kpiCount').textContent=s.count;
    renderDelta($('kpiIncomeDelta'),s.income,sy.income,'عن أمس');renderDelta($('kpiCostDelta'),s.cost,sy.cost,'عن أمس',true);renderDelta($('kpiProfitDelta'),s.profit,sy.profit,'عن أمس');
    $('kpiAvg').textContent=s.count?`متوسط الربح ${fmt(s.profit/s.count)} EGP`:'لا توجد عمليات اليوم';
    renderRevenueChart('revenueChart',7);renderProductDonut(s.rows);renderRecentTransactions(state.transactions);renderSmartInsights();
    renderUnclassifiedBadge();
    renderSyncStatus();
    updateMobileHeader();
  }
  function renderDelta(el,current,previous,label,inverse=false){
    if(!previous){el.className='kpi-delta neutral';el.textContent=current?'لا توجد مقارنة أمس':'—';return;}
    const pct=((current-previous)/Math.abs(previous))*100;const good=inverse?pct<=0:pct>=0;
    el.className=`kpi-delta ${good?'up':'down'}`;el.textContent=`${pct>=0?'+':''}${fmt(pct,1)}% ${label}`;
  }
  function dailySeries(days,fromDate=new Date()){
    const out=[];for(let i=days-1;i>=0;i--){const d=localDateISO(addDays(fromDate,-i));const s=statsForRange(d,d);out.push({date:d,income:s.income,profit:s.profit});}return out;
  }
  function renderRevenueChart(id,days=7,from='',to=''){
    const el=$(id);if(!el)return;
    let series;
    if(from&&to){const fd=parseISO(from),td=parseISO(to);series=[];for(let d=new Date(fd);d<=td;d=addDays(d,1)){const iso=localDateISO(d),s=statsForRange(iso,iso);series.push({date:iso,income:s.income,profit:s.profit});}if(series.length>31){const step=Math.ceil(series.length/31);series=series.filter((_,i)=>i%step===0||i===series.length-1);}}
    else series=dailySeries(days);
    const w=900,h=260,pad={l:18,r:18,t:18,b:34};const max=Math.max(1,...series.flatMap(x=>[x.income,x.profit]));
    const x=i=>pad.l+(series.length===1?0:(i*(w-pad.l-pad.r)/(series.length-1)));const y=v=>pad.t+(h-pad.t-pad.b)*(1-v/max);
    const line=key=>series.map((s,i)=>`${i?'L':'M'}${x(i).toFixed(1)},${y(Math.max(0,s[key])).toFixed(1)}`).join(' ');
    const area=key=>`${line(key)} L${x(series.length-1)},${h-pad.b} L${x(0)},${h-pad.b} Z`;
    const grid=[0,.25,.5,.75,1].map(r=>`<line class="chart-grid-line" x1="${pad.l}" x2="${w-pad.r}" y1="${pad.t+(h-pad.t-pad.b)*r}" y2="${pad.t+(h-pad.t-pad.b)*r}"/>`).join('');
    const labels=series.map((s,i)=>`<text class="chart-label" text-anchor="middle" x="${x(i)}" y="${h-8}">${dateLabel(s.date)}</text>`).join('');
    el.innerHTML=`<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><defs><linearGradient id="incomeGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2dd4bf" stop-opacity=".24"/><stop offset="1" stop-color="#2dd4bf" stop-opacity="0"/></linearGradient><linearGradient id="profitGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6c7cff" stop-opacity=".14"/><stop offset="1" stop-color="#6c7cff" stop-opacity="0"/></linearGradient></defs>${grid}<path class="chart-area-income" d="${area('income')}"/><path class="chart-area-profit" d="${area('profit')}"/><path class="chart-income" d="${line('income')}"/><path class="chart-profit" d="${line('profit')}"/>${labels}</svg>`;
  }
  function renderProductDonut(rows){
    const map=new Map();rows.forEach(r=>map.set(r.item,(map.get(r.item)||0)+qty(r.quantity)));
    const arr=[...map.entries()].sort((a,b)=>b[1]-a[1]).slice(0,5);const total=arr.reduce((s,x)=>s+x[1],0);$('donutTotal').textContent=total;
    if(!total){$('productDonut').style.background='conic-gradient(#243047 0 100%)';$('donutLegend').innerHTML='<div class="empty-state">لا توجد عمليات اليوم.</div>';return;}
    let start=0;const stops=[];arr.forEach(([name,count])=>{const pct=count/total*100,color=serviceColor(name);stops.push(`${color} ${start}% ${start+pct}%`);start+=pct;});
    $('productDonut').style.background=`conic-gradient(${stops.join(',')})`;
    $('donutLegend').innerHTML=arr.map(([name,count])=>`<div class="donut-legend-item"><span class="donut-legend-name"><i class="donut-swatch" style="background:${serviceColor(name)}"></i>${esc(name||'غير محدد')}</span><b>${count}</b></div>`).join('');
  }
  function renderRecentTransactions(rows){
    const data=[...rows].filter(r=>!r.archived).sort((a,b)=>`${b.date}${b.createdAt}`.localeCompare(`${a.date}${a.createdAt}`)).slice(0,5);
    $('recentTransactions').innerHTML=data.length?data.map(t=>{const f=txFinancials(t);const unclassified=t.classificationStatus==='unclassified';return `<button type="button" data-details="${esc(t.id)}" class="activity-item${unclassified?' unclassified-item':''}"><span class="activity-icon" style="color:${serviceColor(t.item||'?')}">${esc((t.item||'?').slice(0,1))}</span><span class="activity-main"><b>${esc(t.item||'معاملة واردة')} ${t.offer?'— '+esc(t.offer):''}</b><span>${fullDateLabel(t.date)}${t.note?` · ${esc(t.note)}`:''}</span></span><span class="activity-amount"><strong>+${fmt(f.income)}</strong><small>${unclassified?'<span class="review-pill">تحتاج مراجعة</span>':`ربح ${fmt(f.profit)}`}</small></span></button>`}).join(''):'<div class="empty-state">لا توجد عمليات حتى الآن.</div>';
  }

  // ============================================================
  // Unclassified Transactions (Wallet Receipts Needing Review)
  // ============================================================
  function getUnclassifiedTransactions() {
    return state.transactions.filter(t => t.classificationStatus === 'unclassified' && !t.archived);
  }

  function renderUnclassifiedBadge() {
    const count = getUnclassifiedTransactions().length;
    // Update nav badge.
    $$('.unclassified-badge').forEach(el => {
      el.textContent = count > 0 ? String(count) : '';
      el.classList.toggle('hidden', count === 0);
    });
    // Update section header if visible.
    const badge = $('unclassifiedCount');
    if (badge) badge.textContent = String(count);
    const section = $('view-unclassified');
    if (section) {
      section.classList.toggle('hidden', count === 0);
      if (count > 0) renderUnclassifiedSection();
    }
  }

  function renderUnclassifiedSection() {
    const list = $('unclassifiedList');
    if (!list) return;
    const items = getUnclassifiedTransactions().sort((a,b) => b.date.localeCompare(a.date));
    if (!items.length) {
      list.innerHTML = '<div class="empty-state">✓ لا توجد معاملات تحتاج مراجعة.</div>';
      return;
    }
    list.innerHTML = items.map(t => {
      const suggestions = rankPresetSuggestions({ amount: t.paid, sender: t.note });
      const sugHtml = suggestions.slice(0,3).map(s => `
        <button class="classify-suggestion-btn mini-btn ${s.confidence>=75?'high-confidence':''}" data-classify-tx="${esc(t.id)}" data-classify-preset="${esc(s.preset.id)}">
          ${esc(s.preset.item)} — ${esc(s.preset.offer)} <em>${s.confidence}%</em>
        </button>`).join('');
      return `
        <div class="unclassified-card glass" data-tx-id="${esc(t.id)}">
          <div class="unclassified-header">
            <div>
              <strong class="unclassified-amount">${fmt(t.paid)} EGP</strong>
              <span class="unclassified-meta">${esc(t.note||t.externalRef||'')} · ${fullDateLabel(t.date)}</span>
            </div>
            <span class="review-pill">تحتاج مراجعة</span>
          </div>
          <div class="unclassified-suggestions">
            <small>اقتراحات MOX Smart:</small>
            <div class="classify-suggestions-row">${sugHtml||'<small>لا يوجد اقتراح مناسب</small>'}</div>
          </div>
          <details class="unclassified-manual">
            <summary>اختيار يدوي</summary>
            <select class="control classify-preset-select" data-tx-id="${esc(t.id)}">
              <option value="">— اختر عرضًا —</option>
              ${sortedPresets().map(p=>`<option value="${esc(p.id)}">${esc(p.item)} — ${esc(p.offer)} | ${fmt(p.paid)}</option>`).join('')}
            </select>
            <button class="btn btn-primary btn-sm classify-apply-btn" data-tx-id="${esc(t.id)}">تطبيق</button>
          </details>
        </div>`;
    }).join('');

    // Bind suggestion buttons.
    $$('[data-classify-tx]').forEach(btn => {
      btn.onclick = () => classifyTransaction(btn.dataset.classifyTx, btn.dataset.classifyPreset);
    });
    // Bind manual selects.
    $$('.classify-apply-btn').forEach(btn => {
      btn.onclick = () => {
        const sel = list.querySelector(`.classify-preset-select[data-tx-id="${btn.dataset.txId}"]`);
        if (sel?.value) classifyTransaction(btn.dataset.txId, sel.value);
        else toast('اختر عرضًا أولًا.','error');
      };
    });
  }

  async function classifyTransaction(txId, presetId) {
    const t = state.transactions.find(x => x.id === txId);
    const p = state.presets.find(x => x.id === presetId);
    if (!t || !p) return toast('لم يتم العثور على العملية أو العرض.','error');

    const before = {...t};
    t.item   = p.item;
    t.offer  = p.offer;
    t.deducted = p.deducted;
    t.classificationStatus = 'classified';
    t.updatedAt = nowIso();

    p.usageCount = num(p.usageCount) + qty(t.quantity);
    p.lastUsedAt = nowIso();
    p.updatedAt  = nowIso();

    audit(state, 'تصنيف عملية محفظة', t.date, { before, preset: p.id, item: p.item, offer: p.offer });
    await saveState('classify-wallet-tx');

    // Sync to cloud.
    try {
      await syncTransaction(t);
      await syncPreset(p);
    } catch(e) { console.warn('[MOX Sync] classify sync failed:', e); }

    renderAll();
    renderUnclassifiedBadge();
    toast(`تم تصنيف العملية: ${p.item} — ${p.offer}`,'success');
  }

  // ============================================================
  // Add / Cashier View
  // ============================================================
  function extractOfferNumber(offer, paid = 0) {
    if (!offer) return num(paid);
    // Convert Arabic-Indic digits (٠-٩) to Latin (0-9) and strip thousand separators
    const norm = String(offer).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/,/g, '');
    const m = norm.match(/(\d+(?:\.\d+)?)/);
    if (m) {
      const v = parseFloat(m[1]);
      if (!isNaN(v)) return v;
    }
    return num(paid);
  }

  function comparePresets(a, b) {
    const order = state?.settings?.presetSortOrder || 'natural-asc';

    // 1. Group by service (item) in natural Arabic alphabetical order
    const itemCmp = (a.item || '').localeCompare(b.item || '', 'ar', { sensitivity: 'base' });
    if (itemCmp !== 0) return itemCmp;

    // 2. Sorting within the same service based on user preference:
    if (order === 'custom') {
      const ordA = num(a.customOrder || a.order || 0);
      const ordB = num(b.customOrder || b.order || 0);
      if (ordA > 0 && ordB > 0 && ordA !== ordB) {
        return ordA - ordB;
      }
      if (ordA > 0 && ordB <= 0) return -1;
      if (ordB > 0 && ordA <= 0) return 1;
      // Fallback within custom if customOrder not set or equal: natural-asc
      const valA = extractOfferNumber(a.offer, a.paid);
      const valB = extractOfferNumber(b.offer, b.paid);
      if (valA !== valB) return valA - valB;
      const paidDiff = num(a.paid) - num(b.paid);
      if (paidDiff !== 0) return paidDiff;
    } else if (order === 'usage') {
      const usageDiff = num(b.usageCount || 0) - num(a.usageCount || 0);
      if (usageDiff !== 0) return usageDiff;
    } else if (order === 'recent') {
      const timeDiff = new Date(b.lastUsedAt || 0) - new Date(a.lastUsedAt || 0);
      if (timeDiff !== 0) return timeDiff;
    } else if (order === 'natural-desc') {
      const valA = extractOfferNumber(a.offer, a.paid);
      const valB = extractOfferNumber(b.offer, b.paid);
      if (valA !== valB) return valB - valA;
      const paidDiff = num(b.paid) - num(a.paid);
      if (paidDiff !== 0) return paidDiff;
    } else if (order === 'price-asc') {
      const paidDiff = num(a.paid) - num(b.paid);
      if (paidDiff !== 0) return paidDiff;
    } else if (order === 'price-desc') {
      const paidDiff = num(b.paid) - num(a.paid);
      if (paidDiff !== 0) return paidDiff;
    } else if (order === 'alpha') {
      return (a.offer || '').localeCompare(b.offer || '', 'ar', { numeric: true });
    } else {
      // Default: 'natural-asc' (تصاعدي: 60، 120، 325...)
      const valA = extractOfferNumber(a.offer, a.paid);
      const valB = extractOfferNumber(b.offer, b.paid);
      if (valA !== valB) return valA - valB;
      const paidDiff = num(a.paid) - num(b.paid);
      if (paidDiff !== 0) return paidDiff;
    }

    // Tie-breaker
    const costDiff = num(a.deducted) - num(b.deducted);
    if (costDiff !== 0) return costDiff;

    return (a.offer || '').localeCompare(b.offer || '', 'ar', { numeric: true });
  }

  function setPresetSortOrder(order) {
    if (!order) order = 'natural-asc';
    state.settings.presetSortOrder = order;
    if ($('presetSortOrderSelect')) $('presetSortOrderSelect').value = order;
    if ($('cashierSort')) $('cashierSort').value = order;
    saveState('preset-sort-order').catch(() => {});
    _cloudSync(() => syncSettings(state.settings));
    renderRecentPresets();
    renderPresetManager();
    renderMobileCashier();
  }

  function sortedPresets(){
    return [...state.presets].filter(p => p.active !== false).sort(comparePresets);
  }
  function updateServiceArrows(rail = 'cashierServiceChips', right = 'cashierServiceStart', left = 'cashierServiceEnd') {
    const chips = $(rail);
    const offset = Math.abs(chips.scrollLeft);
    $(right).disabled = quickCartSaving || offset <= 1;
    $(left).disabled = quickCartSaving || offset >= chips.scrollWidth - chips.clientWidth - 1;
  }

  function bindServiceRail(rail, right, left) {
    const chips = $(rail);
    const update = () => updateServiceArrows(rail, right, left);
    const scroll = direction => chips.scrollBy({
      left: direction * Math.max(100, chips.clientWidth * .8),
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
    });
    chips.addEventListener('scroll', update, { passive: true });
    new ResizeObserver(update).observe(chips);
    $(right).onclick = () => scroll(1);
    $(left).onclick = () => scroll(-1);
  }

  function renderServiceChips(presets, selected) {
    const counts = new Map();
    for (const preset of presets) counts.set(preset.item, (counts.get(preset.item) || 0) + 1);
    const services = [['', presets.length], ...[...counts].filter(([name]) => name).sort(([a], [b]) => a.localeCompare(b, 'ar'))];
    const chips = $('cashierServiceChips');
    const signature = JSON.stringify(services);
    if (signature !== chips.dataset.services) {
      chips.dataset.services = signature;
      chips.innerHTML = services.map(([name, count]) =>
        `<button type="button" data-service="${esc(name)}"><span>${esc(name || 'كل الخدمات')}</span><small>${count}</small></button>`).join('');
      const active = [...chips.children].find(button => button.dataset.service === selected);
      if (active && selected && cashierTab === 'cart' && $('view-add').classList.contains('active')) {
        active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    [...chips.children].forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.service === selected));
      button.disabled = quickCartSaving;
    });
    updateServiceArrows();
  }

  function setCashierTab(tab, focus = false) {
    cashierTab = tab;
    $$('[data-cashier-tab]').forEach(button => {
      const active = button.dataset.cashierTab === tab;
      button.tabIndex = active ? 0 : -1;
      button.setAttribute('aria-selected', String(active));
      $(button.getAttribute('aria-controls')).classList.toggle('hidden', !active);
      if (active && focus) button.focus({ preventScroll: true });
    });
    if (tab === 'cart') requestAnimationFrame(() => updateServiceArrows());
    updateCartSummary();
  }

  function openCashier(tab = 'cart') {
    if (quickCartSaving || manualSaving || amountSaving) return;
    setCashierTab(tab);
    setMobileInputTab(tab);
    goView('add');
  }

  function showCashierCart() {
    if (quickCartSaving) return;
    setCashierTab('cart');
    const panel = $('desktopCashierCart');
    panel.focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'start' });
  }
  function renderAdd(){
    $('addDate').value ||= todayISO();
    $('manualDate').value ||= todayISO();
    $('mobManualDate').value ||= todayISO();
    $('mobCartBatchDate').value ||= todayISO();
    $('amountOnlyDate').value ||= todayISO();
    const services = [...new Set(state.presets.filter(p => p.active !== false).map(p => p.item).filter(Boolean))];
    $('manualServicesList').replaceChildren(...services.sort((a, b) => a.localeCompare(b, 'ar')).map(name => new Option(name)));
    renderManualEntry();
    renderManualEntry('mobManual');
    renderRecentPresets();
    renderMobileCashier();
    renderQuickCart();
  }
  function renderRecentPresets(){
    const all = sortedPresets();
    const savedService = state.settings.quickPresetServiceFilter;
    const service = all.some(p => p.item === savedService) ? savedService : '';
    const favorites = new Set(state.settings.favoritePresets || []);
    const filtered = all.filter(p => (!service || p.item === service) && (!cashierFavoritesOnly || favorites.has(p.id)));
    const wrap = $('recentPresets');
    const focus = document.activeElement?.dataset;
    const focusKey = document.activeElement?.closest('#recentPresets') ? focus.presetId || focus.favoritePreset : null;
    wrap.classList.toggle('bulk-mode', bulkPresetMode);
    wrap.innerHTML = filtered.length ? filtered.map(p => {
      const selected = bulkPresetSelection.has(p.id), favorite = favorites.has(p.id);
      return `<div class="cashier-offer">
        <button type="button" class="recent-preset-card ${selected ? 'selected' : ''}" data-preset-id="${esc(p.id)}" ${bulkPresetMode ? `aria-pressed="${selected}"` : ''} ${quickCartSaving ? 'disabled' : ''}>
          <i class="service-bar" style="--service-color:${serviceColor(p.item)}" aria-hidden="true"></i>
          <span class="cashier-offer-copy">
            <small class="cashier-offer-service">${esc(p.item)}</small>
            <b>${esc(p.offer)}</b>
            <span class="cashier-offer-money"><span><bdi>${fmtSmart(p.paid)}</bdi> ج.م</span><small>ربح <bdi>${fmtSmart(p.paid-p.deducted)}</bdi></small></span>
          </span>
          <strong>${bulkPresetMode ? `<span class="bulk-check">${selected ? '✓' : '＋'}</span>` : '<span class="offer-cart-count" aria-label="عدد الشحنات في السلة">+</span>'}</strong>
        </button>
        <button type="button" class="cashier-favorite" data-favorite-preset="${esc(p.id)}" aria-label="المفضلة، ${esc(p.item)} ${esc(p.offer)}" aria-pressed="${favorite}" ${quickCartSaving ? 'disabled' : ''}>${favorite ? '★' : '☆'}</button>
      </div>`;
    }).join('') : `<div class="empty-state">${cashierFavoritesOnly ? 'مافيش عروض مفضلة في الخدمة دي.' : 'مافيش عروض للخدمة دي.'}</div>`;
    if (focusKey) {
      const attribute = focus.favoritePreset ? 'favoritePreset' : 'presetId';
      [...wrap.querySelectorAll('button')].find(button => button.dataset[attribute] === focusKey)?.focus({ preventScroll: true });
    }
    const bulk = $('bulkPresetModeBtn');
    bulk.textContent = bulkPresetMode ? 'إنهاء التحديد' : 'تحديد متعدد';
    bulk.setAttribute('aria-pressed', String(bulkPresetMode));
    $('cashierFavoriteFilter').setAttribute('aria-pressed', String(cashierFavoritesOnly));
    $('cashierSort').value = state.settings.presetSortOrder || 'natural-asc';
    $('quickPresetFilterMeta').textContent = `${filtered.length} من ${all.length} عرض`;
    renderServiceChips(all, service);
    renderBulkPresetBar();
    syncOfferCartCounts();
  }

  async function toggleCashierFavorite(id) {
    if (quickCartSaving) return;
    const favorites = new Set(state.settings.favoritePresets || []);
    if (favorites.has(id)) favorites.delete(id);
    else favorites.add(id);
    state.settings.favoritePresets = [...favorites];
    renderRecentPresets();
    await saveState('favorite-preset');
    _cloudSync(() => syncSettings(state.settings));
  }
  function toggleBulkPresetMode(force){ if(quickCartSaving)return;bulkPresetMode=typeof force==='boolean'?force:!bulkPresetMode;if(!bulkPresetMode)bulkPresetSelection.clear();renderRecentPresets(); }
  function toggleBulkPreset(id){ if(quickCartSaving)return;if(bulkPresetSelection.has(id))bulkPresetSelection.delete(id);else bulkPresetSelection.add(id);renderRecentPresets(); }
  function renderBulkPresetBar(){
    const bar=$('bulkPresetBar');if(!bar)return;
    const chosen=[...bulkPresetSelection].map(id=>state.presets.find(p=>p.id===id)).filter(Boolean);
    const income=chosen.reduce((s,p)=>s+num(p.paid),0),cost=chosen.reduce((s,p)=>s+num(p.deducted),0);
    bar.classList.toggle('hidden',!bulkPresetMode);
    bar.innerHTML=bulkPresetMode?`<div class="bulk-summary"><b>${chosen.length} عرض محدد</b><span>داخل ${fmt(income)} · مصروف ${fmt(cost)} · ربح ${fmt(income-cost)}</span></div><div class="bulk-actions"><button type="button" class="btn btn-ghost" id="clearBulkPresetsBtn">إلغاء التحديد</button><button type="button" class="btn btn-primary" id="addBulkPresetsBtn" ${chosen.length?'':'disabled'}>＋ إضافة المحدد مرة واحدة</button></div>`:'';
    if($('clearBulkPresetsBtn'))$('clearBulkPresetsBtn').onclick=()=>{bulkPresetSelection.clear();renderRecentPresets()};
    if($('addBulkPresetsBtn'))$('addBulkPresetsBtn').onclick=addBulkPresets;
  }
  function addBulkPresets(){ if(quickCartSaving)return;const chosen=[...bulkPresetSelection].map(id=>state.presets.find(p=>p.id===id&&p.active!==false)).filter(Boolean);if(!chosen.length)return toast('حدد عرض واحد على الأقل.','error');chosen.forEach(p=>addToQuickCart(p.id,false));bulkPresetSelection.clear();bulkPresetMode=false;renderQuickCart();renderRecentPresets();toast(`تمت إضافة ${chosen.length} عروض للسلة. اضغط حفظ العمليات لما تخلص.`); }
  function renderPresetSearch(){
    const q=normalizePresetText($('quickPresetSearch').value),box=$('presetDropdown');
    if(!q){box.classList.add('hidden');box.innerHTML='';return;}
    const matches=sortedPresets().filter(p=>presetMatchesQuery(p,q)).slice(0,12);
    box.innerHTML=matches.length?matches.map(p=>`<button class="preset-option" data-id="${esc(p.id)}"><span><b>${esc(p.item)} — ${esc(p.offer)}</b><small>الداخل ${fmt(p.paid)} · المصروف ${fmt(p.deducted)}</small></span><span class="preset-money">${fmt(p.paid)} EGP</span></button>`).join(''):'<div class="empty-state">لا يوجد عرض مطابق.</div>';
    box.classList.remove('hidden');$$('#presetDropdown [data-id]').forEach(b=>b.onclick=()=>{
      if (bulkPresetMode) toggleBulkPreset(b.dataset.id);
      else addToQuickCart(b.dataset.id);
      $('quickPresetSearch').value='';
      box.classList.add('hidden');
      $('quickPresetSearch').focus({ preventScroll: true });
    });
  }

  // ============================================================
  // Transactions (Add / Edit / Delete / Archive)
  // ============================================================
  async function addTransaction(data, reason='إضافة عملية') {
    const t = normalizeTransaction({...data, id:data.id||uid('tx'), createdAt:data.createdAt||nowIso(), updatedAt:nowIso()});
    const previousAudit = [...state.audit];
    state.transactions.push(t);
    audit(state, reason, t.date, {item:t.item, offer:t.offer, paid:t.paid, deducted:t.deducted, quantity:t.quantity});
    try {
      await saveState(reason);
    } catch (error) {
      state.transactions = state.transactions.filter(row => row.id !== t.id);
      state.audit = previousAudit;
      throw error;
    }
    _cloudSync(() => syncTransaction(t), { useFirestoreCache: true });
    return t;
  }

  async function saveAmountOnly(event, mobile = false) {
    event.preventDefault();
    if (amountSaving || manualSaving || quickCartSaving || historyBulkSaving) return;
    const input = $(mobile ? 'mobAmountOnlyInput' : 'amountOnlyInput');
    const note = $(mobile ? 'mobAmountOnlyNote' : 'amountOnlyNote');
    const paid = input.valueAsNumber;
    if (!Number.isFinite(paid) || paid <= 0) return toast('اكتب مبلغ صحيح أكبر من الصفر.', 'error');
    amountSaving = true;
    const button = $(mobile ? 'mobSaveAmountOnlyBtn' : 'saveAmountOnlyBtn');
    button.disabled = true;
    try {
      const receipt = await addTransaction({
        date: mobile ? todayISO() : $('amountOnlyDate').value, paid, deducted: 0, quantity: 1,
        note: note.value.trim(), source: 'مبلغ سريع', classificationStatus: 'unclassified'
      }, 'تسجيل مبلغ سريع');
      input.value = '';
      note.value = '';
      renderAll();
      toast(`تم تسجيل ${fmt(paid)} ج.م. العملية جاهزة للتصنيف من السجل.`, 'success', 5000, async () => {
        const entry = state.transactions.find(t => t.id === receipt.id && t.updatedAt === receipt.updatedAt);
        if (!entry) return;
        state.transactions = state.transactions.filter(t => t !== entry);
        await saveState('undo-amount-only');
        _cloudSync(() => syncDeleteTransaction(receipt.id));
        renderAll();
      });
    } catch (error) {
      console.error('Amount save failed', error);
      toast('تعذّر حفظ المبلغ. جرّب مرة تانية.', 'error');
    } finally {
      amountSaving = false;
      button.disabled = false;
    }
  }

  function addToQuickCart(id, render=true){ if(quickCartSaving)return;const p=state.presets.find(x=>x.id===id&&x.active!==false);if(!p)return;const row=quickCart.find(x=>x.id===id);if(row)row.quantity++;else quickCart.push({id:p.id,item:p.item,offer:p.offer,paid:p.paid,deducted:p.deducted,quantity:1});if(render){renderQuickCart(id);syncOfferCartCounts();} }
  function syncOfferCartCounts(){
    $$('#recentPresets [data-preset-id], #mobCartPresetsGrid [data-preset-id], #mobTopPresetsRow [data-preset-id]').forEach(button=>{
      const count=quickCart.find(row=>row.id===button.dataset.presetId)?.quantity||0;
      button.classList.toggle('in-cart',count>0);
      const badge=button.querySelector('.offer-cart-count, .mob-preset-cart-badge');
      if (badge && !(mobileCartBulkMode && badge.classList.contains('mob-preset-cart-badge'))) badge.textContent = count || (badge.classList.contains('mob-preset-cart-badge') ? '＋' : '+');
    });
  }
  function changeCartQty(id,delta){ if(quickCartSaving)return;const row=quickCart.find(x=>x.id===id);if(!row)return;row.quantity=Math.max(1,row.quantity+delta);renderQuickCart(id);syncOfferCartCounts(); }
  function removeCartItem(id){ if(quickCartSaving)return;quickCart=quickCart.filter(x=>x.id!==id);renderQuickCart();syncOfferCartCounts(); }
  function cartTotals(){ return quickCart.reduce((t,r)=>({count:t.count+r.quantity,income:t.income+r.paid*r.quantity,cost:t.cost+r.deducted*r.quantity}),{count:0,income:0,cost:0}); }
  function updateCartSummary(){
    const t=cartTotals();
    if($('cartSummary')) $('cartSummary').textContent=`${fmt(t.count,0)} شحنة · ${fmt(quickCart.length,0)} عرض`;
    if($('addIncomePreview')) $('addIncomePreview').textContent=fmt(t.income);
    if($('addCostPreview')) $('addCostPreview').textContent=fmt(t.cost);
    if($('addProfitPreview')) {
      $('addProfitPreview').textContent=fmt(t.income-t.cost);
      $('addProfitPreview').classList.toggle('negative',t.income<t.cost);
    }
    const save=$('saveQuickTransaction');
    if(save) {
      save.disabled=quickCartSaving||!t.count;
      save.textContent=quickCartSaving?'جارٍ حفظ العمليات…':t.count?`حفظ العمليات · ${fmt(t.count,0)} شحنة`:'حفظ العمليات';
      save.setAttribute('aria-busy',String(quickCartSaving));
    }
    if($('clearQuickCart')) $('clearQuickCart').disabled=quickCartSaving||!t.count;

    $('cashierCartBadge').textContent = t.count ? fmt(t.count,0) : '';
    $('cashierFloatCount').textContent = `${fmt(t.count,0)} شحنة`;
    $('cashierFloatProfit').textContent = `ربح ${fmt(t.income-t.cost)} ج.م`;
    $('cashierFloatCart').classList.toggle('hidden', !t.count || cashierTab !== 'cart');
    $('cashierFloatSave').disabled = quickCartSaving || !t.count;

    // Mobile Elements Sync
    const mobCountBadge = $('mobCartTopCountBadge');
    if (mobCountBadge) {
      mobCountBadge.textContent = t.count;
      mobCountBadge.classList.toggle('hidden', t.count === 0);
    }
    const mobFloatBadge = $('mobFloatingCartBadge');
    if (mobFloatBadge) mobFloatBadge.textContent = t.count;

    const mobFloatCount = $('mobFloatingCartCount');
    if (mobFloatCount) mobFloatCount.textContent = t.count ? `الإجمالي ${fmt(t.income)} EGP` : 'سلة العمليات فارغة';

    const mobFloatProfit = $('mobFloatingCartProfit');
    if (mobFloatProfit) mobFloatProfit.textContent = `${fmt(t.count,0)} شحنة · ربح ${fmt(t.income - t.cost)}`;

    const mobFloatBar = $('mobFloatingCartBar');
    if (mobFloatBar) {
      const barVisible = t.count > 0 && mobileInputTab === 'cart';
      mobFloatBar.classList.toggle('visible', barVisible);
      mobFloatBar.inert = !barVisible;
    }

    const mobSheetSummary = $('mobSheetCartSummary');
    if (mobSheetSummary) mobSheetSummary.textContent = `${fmt(t.count,0)} شحنة · ${fmt(quickCart.length,0)} عرض مختار`;

    if ($('mobCartIncomePreview')) $('mobCartIncomePreview').textContent = fmt(t.income);
    if ($('mobCartCostPreview')) $('mobCartCostPreview').textContent = fmt(t.cost);
    if ($('mobCartProfitPreview')) {
      $('mobCartProfitPreview').textContent = fmt(t.income - t.cost);
      $('mobCartProfitPreview').classList.toggle('negative', t.income < t.cost);
    }

    const mobSaveBtn = $('mobQuickSaveCartBtn');
    if (mobSaveBtn) {
      mobSaveBtn.disabled = quickCartSaving || !t.count;
      mobSaveBtn.textContent = quickCartSaving ? 'جارٍ الحفظ…' : (t.count ? `حفظ (${fmt(t.count,0)})` : 'حفظ العمليات');
    }

    const mobSaveSheetBtn = $('mobSaveCartSheetBtn');
    if (mobSaveSheetBtn) {
      mobSaveSheetBtn.disabled = quickCartSaving || !t.count;
      mobSaveSheetBtn.textContent = quickCartSaving ? 'جارٍ حفظ العمليات…' : (t.count ? `حفظ العمليات · ${fmt(t.count,0)} شحنة` : 'حفظ العمليات');
    }
    $('mobClearCartSheetBtn').disabled = quickCartSaving || !t.count;
  }

  function renderQuickCart(changedId=''){
    const box=$('quickCart');
    if(box){
      const active=document.activeElement;
      const focused=active?.closest('[data-cart-id]');
      const focusId=focused?.dataset.cartId,focusAction=active?.dataset.cartAction;
      const existing=new Map([...box.querySelectorAll('[data-cart-id]')].map(el=>[el.dataset.cartId,el]));
      box.querySelector('.cart-empty')?.remove();
      for(const row of quickCart){
        let el=existing.get(row.id);
        if(el)existing.delete(row.id);
        else{
          el=document.createElement('div');el.className='cart-card';el.dataset.cartId=row.id;el.setAttribute('role','listitem');
          el.innerHTML=`<div class="cart-item-copy"><span class="cart-service"></span><b class="cart-offer"></b><small class="cart-unit-cost"></small></div>
            <label class="cart-price"><span>الداخل / شحنة</span><input class="control ltr" data-cart-action="price" type="number" min="0" step="0.01" required inputmode="decimal"></label>
            <div class="cart-stepper"><button type="button" data-cart-action="minus" aria-label="تقليل عدد الشحنات">−</button><output class="cart-quantity" aria-label="عدد الشحنات"></output><button type="button" data-cart-action="plus" aria-label="زيادة عدد الشحنات">+</button></div>
            <div class="cart-line-total"><small>إجمالي الداخل</small><b></b><small>EGP</small></div>
            <button type="button" class="cart-remove" data-cart-action="remove" aria-label="حذف العرض من السلة">×</button>`;
          el.style.setProperty('--service-color',serviceColor(row.item));
          el.querySelector('.cart-service').textContent=row.item;
          el.querySelector('.cart-offer').textContent=row.offer;
          el.querySelector('.cart-unit-cost').textContent=`المصروف / شحنة: ${fmt(row.deducted)} EGP`;
          el.querySelector('input').value=row.paid;
          el.querySelector('input').setAttribute('aria-label',`الداخل لكل شحنة ${row.item} ${row.offer}`);
          box.append(el);
        }
        el.querySelector('.cart-quantity').textContent=row.quantity;
        const priceInput = el.querySelector('input');
        if (priceInput !== active) priceInput.value = Number.isFinite(row.paid) ? row.paid : '';
        el.querySelector('.cart-line-total b').textContent=fmt(row.paid*row.quantity);
        el.querySelectorAll('button,input').forEach(control=>control.disabled=quickCartSaving);
        el.querySelector('[data-cart-action="minus"]').disabled=quickCartSaving||row.quantity<=1;
        if(changedId===row.id&&!matchMedia('(prefers-reduced-motion: reduce)').matches){
          el.querySelector('.cart-quantity').animate?.([{transform:'scale(1.25)',color:'#fff'},{transform:'scale(1)',color:'#a5b4fc'}],{duration:180});
        }
      }
      existing.forEach(el=>el.remove());
      if(!quickCart.length)box.innerHTML='<div class="cart-empty"><span class="cart-empty-icon" aria-hidden="true">＋</span><b>ابدأ بأول عرض</b><p>اختار من العروض السريعة أو ابحث فوق.<br>كل عرض هيظهر هنا وتقدر تزود عدد شحناته.</p></div>';
      if(focusId&&focusAction&&!document.contains(active)){
        const row=[...box.querySelectorAll('[data-cart-id]')].find(el=>el.dataset.cartId===focusId);
        (row?.querySelector(`[data-cart-action="${focusAction}"]`)||box.querySelector('button:not(:disabled)')||$('quickPresetSearch')).focus();
      }
    }
    if (!$('sheetMobileCart').classList.contains('hidden')) renderMobileCartList();
    updateCartSummary();
  }
  function setCashierSaving(saving){
    quickCartSaving=saving;
    $$('#view-add .cashier-layout button, #view-add .cashier-layout input, #cashierSort').forEach(el=>el.disabled=saving);
    $$('#mobPaneCart button, #mobPaneCart select, #mobPaneCart input, #mobCartBatchDate, #mobCartBatchNote').forEach(control => control.disabled = saving);
    renderQuickCart();
    updateServiceArrows();
    updateServiceArrows('mobCartServiceChips', 'mobServiceRight', 'mobServiceLeft');
  }

  async function saveQuickTransaction() {
    if(quickCartSaving||manualSaving||amountSaving||historyBulkSaving||!quickCart.length)return;
    if(!$('addDate').reportValidity())return;
    for(const input of $$('#quickCart input'))if(!input.reportValidity())return;
    return saveCartBatch($('addDate').value, $('addNote').value.trim());
  }

  async function saveCartBatch(date, note) {
    if (quickCartSaving || manualSaving || amountSaving || historyBulkSaving || !quickCart.length) return;
    if(quickCart.some(r=>!Number.isSafeInteger(r.quantity)||r.quantity<1||!Number.isFinite(r.paid)||r.paid<0||!Number.isFinite(r.deducted)||r.deducted<0))return toast('راجع الكميات والأسعار في السلة.','error');
    const created=[],usageBefore=new Map(),previousMeta={...state.meta},previousAudit=[...state.audit];
    const target = state;
    let finishWrite;
    setCashierSaving(true);
    try{
      for(const row of quickCart){
        for(let i=0;i<row.quantity;i++)created.push(normalizeTransaction({date,item:row.item,offer:row.offer,paid:row.paid,deducted:row.deducted,quantity:1,note,source:'cashier',classificationStatus:'classified'}));
        const preset=state.presets.find(p=>p.id===row.id);
        if(preset){usageBefore.set(preset.id,{usageCount:preset.usageCount,lastUsedAt:preset.lastUsedAt,updatedAt:preset.updatedAt});preset.usageCount=num(preset.usageCount)+row.quantity;preset.lastUsedAt=nowIso();preset.updatedAt=nowIso();}
      }
      state.transactions=state.transactions.concat(created);
      audit(state,'حفظ سلة العمليات',date,{count:created.length,offers:quickCart.map(r=>({item:r.item,offer:r.offer,quantity:r.quantity}))});
      state.meta.updatedAt=nowIso();state.meta.reason='cashier-batch';
      const write = idbSet(STATE_KEY, sanitizeState(target));
      atomicWriteFinished = new Promise(resolve => { finishWrite = resolve; });
      await write;
    }catch(error){
      const ids=new Set(created.map(t=>t.id));
      state.transactions=state.transactions.filter(t=>!ids.has(t.id));
      usageBefore.forEach((before,id)=>{const p=state.presets.find(p=>p.id===id);if(p)Object.assign(p,before);});
      state.audit=previousAudit;state.meta=previousMeta;
      setCashierSaving(false);
      toast('تعذر الحفظ. السلة محفوظة أمامك؛ جرّب مرة تانية.','error',6000);
      console.error('Cashier batch save failed',error);
      return;
    } finally {
      atomicWriteFinished = null;
      finishWrite?.();
    }

    // Read the latest revisions if the upload was deferred while offline.
    _cloudSync(async () => {
      const ids = new Set(created.map(row => row.id));
      await syncTransactionBatch(
        target.transactions.filter(row => ids.has(row.id)),
        target.presets.filter(preset => usageBefore.has(preset.id))
      );
    }, { useFirestoreCache: true });

    quickCart=[];bulkPresetSelection.clear();bulkPresetMode=false;
    mobileCartBulkSelection.clear();
    mobileCartBulkMode = false;
    $('addNote').value='';$('quickPresetSearch').value='';$('presetDropdown').classList.add('hidden');
    setCashierSaving(false);renderAll();renderStorageInfo();
    toast(`تم حفظ ${created.length} شحنة، كل شحنة في صف مستقل في السجل.`,'success',5000);
    return true;
  }

  // Both manual forms use the same rules and commit the sale and preset together.
  const sameManualPrices = (preset, entry) => preset.paid === entry.paid && preset.deducted === entry.deducted;
  const manualPresetTerms = preset => JSON.stringify([preset.id, preset.paid, preset.deducted]);

  function readManualEntry(prefix = 'manual') {
    return {
      item: $(prefix+'Item').value.trim(),
      offer: $(prefix+'Offer').value.trim(),
      paid: $(prefix+'Paid').valueAsNumber,
      deducted: $(prefix+'Cost').valueAsNumber,
      quantity: $(prefix+'Qty').valueAsNumber,
      date: $(prefix+'Date').value,
      note: $(prefix+'Note').value.trim()
    };
  }

  function manualPresetPlan(entry) {
    const item = normalizePresetText(entry.item), offer = normalizePresetText(entry.offer);
    if (!item || !offer) return { kind: 'empty' };
    const matches = state.presets.filter(p => normalizePresetText(p.item) === item && normalizePresetText(p.offer) === offer);
    const exact = matches.find(p => p.active !== false && sameManualPrices(p, entry));
    if (exact) return { kind: 'reuse', preset: exact };
    if (!matches.length) return { kind: 'create' };
    if (matches.length === 1 && matches[0].active !== false) return { kind: 'change', preset: matches[0] };
    return { kind: 'manage' };
  }

  function renderManualEntry(prefix = 'manual') {
    const entry = readManualEntry(prefix);
    const { paid, deducted, quantity } = entry;
    const income = paid * quantity, expense = deducted * quantity, profit = income - expense;
    for (const [suffix, amount] of [['Income', income], ['Expense', expense], ['Profit', profit]]) {
      $(prefix+suffix).textContent = Number.isFinite(amount) ? fmt(amount) : '—';
    }
    $(prefix+'Profit').parentElement.dataset.result = profit < 0 ? 'loss' : profit > 0 ? 'profit' : 'neutral';
    const margin = $(prefix+'Margin');
    const marginPercent = profit / income * 100;
    const showMargin = income > 0 && Number.isFinite(marginPercent);
    margin.textContent = showMargin ? `هامش ${fmtSmart(Math.round(marginPercent * 10) / 10)}٪` : '';
    margin.classList.toggle('hidden', !showMargin);

    const item = normalizePresetText(entry.item), offer = normalizePresetText(entry.offer);
    const suggestions = item || offer ? state.presets.flatMap(preset => {
      const itemName = normalizePresetText(preset.item), offerName = normalizePresetText(preset.offer);
      if (preset.active === false || !itemName.includes(item) || !offerName.includes(offer)) return [];
      const exact = itemName === item && offerName === offer;
      if (exact && sameManualPrices(preset, entry)) return [];
      return [{ preset, score: exact ? 2 : itemName === item ? 1 : 0 }];
    }).sort((a, b) => b.score - a.score || num(b.preset.usageCount) - num(a.preset.usageCount)).slice(0, 3).map(({ preset }) => preset) : [];
    const box = $(prefix+'Suggestions');
    const signature = JSON.stringify(suggestions.map(p => [p.id, p.item, p.offer, p.paid, p.deducted]));
    if (box.dataset.signature !== signature) {
      box.dataset.signature = signature;
      box.innerHTML = suggestions.length ? `<span class="manual-suggestions-label">استخدم أسعار عرض جاهز</span>${suggestions.map(p => `
        <button type="button" class="manual-suggestion" data-manual-preset="${esc(p.id)}">
          <b>${esc(p.item)} · ${esc(p.offer)}</b>
          <small>الداخل ${fmtSmart(p.paid)} · المصروف ${fmtSmart(p.deducted)} ج.م</small>
        </button>`).join('')}` : '';
    }
    box.classList.toggle('hidden', !suggestions.length);

    const save = $(prefix+'SavePreset').checked;
    const plan = manualPresetPlan(entry);
    const showUpdate = save && plan.kind === 'change' && Number.isFinite(paid) && Number.isFinite(deducted);
    const update = $(prefix+'UpdatePreset');
    $(prefix+'UpdateOption').classList.toggle('hidden', !showUpdate);
    const terms = showUpdate ? manualPresetTerms(plan.preset) : '';
    if (update.dataset.terms !== terms) {
      update.dataset.terms = terms;
      update.checked = false;
    }
    const messages = {
      empty: 'العرض الجديد هيظهر في الكاشير وفي إدارة العروض.',
      create: 'هيتضاف عرض جاهز بأسعار الوحدة اللي كتبتها.',
      reuse: 'العرض موجود بنفس الأسعار. هيتسجّل استخدامه في المكتبة.',
      change: `السعر المحفوظ ${fmtSmart(plan.preset?.paid)} ج.م والمصروف ${fmtSmart(plan.preset?.deducted)} ج.م.`,
      manage: 'فيه عرض محفوظ بنفس الاسم. تقدر تراجع نسخه وأسعاره من إدارة العروض.'
    };
    const status = $(prefix+'PresetStatus');
    let statusText = messages[plan.kind];
    if (!save) statusText = 'هيتحفظ تسجيل العملية فقط.';
    else if (plan.kind === 'change' && !showUpdate) statusText = 'العرض موجود. اكتب الأسعار أو اختار السعر المحفوظ.';
    if (status.textContent !== statusText) status.textContent = statusText;

    const button = $(prefix === 'manual' ? 'saveManualBtn' : 'mobSaveManualBtn');
    button.disabled = manualSaving;
    let label = 'حفظ العملية';
    if (save && (plan.kind === 'create' || plan.kind === 'empty')) label = 'حفظ العملية والعرض';
    if (showUpdate && update.checked) label = 'حفظ العملية وتحديث العرض';
    button.textContent = manualSaving ? 'جارٍ الحفظ…' : label;
  }

  function bindManualEntry(prefix = 'manual') {
    const form = $(prefix+'Form');
    form.oninput = event => {
      if (['Item', 'Offer', 'Paid', 'Cost', 'SavePreset'].some(field => event.target.id === prefix+field)) {
        $(prefix+'UpdatePreset').checked = false;
      }
      renderManualEntry(prefix);
    };
    $(prefix+'Suggestions').onclick = event => {
      const button = event.target.closest('[data-manual-preset]');
      const preset = state.presets.find(p => p.id === button?.dataset.manualPreset && p.active !== false);
      if (!preset) return;
      $(prefix+'Item').value = preset.item;
      $(prefix+'Offer').value = preset.offer;
      $(prefix+'Paid').value = preset.paid;
      $(prefix+'Cost').value = preset.deducted;
      $(prefix+'UpdatePreset').checked = false;
      renderManualEntry(prefix);
      $(prefix+'Paid').focus();
    };
    form.onsubmit = event => {
      event.preventDefault();
      saveManualEntry(prefix);
    };
  }

  async function saveManualEntry(prefix = 'manual') {
    if (manualSaving || quickCartSaving || amountSaving || historyBulkSaving) return;
    const entry = readManualEntry(prefix);
    for (const field of ['Item', 'Offer']) {
      const input = $(prefix+field);
      if (!normalizePresetText(input.value)) {
        input.focus();
        return toast('اكتب اسم الخدمة والعرض.','error');
      }
    }
    if (!Number.isSafeInteger(entry.quantity) || !Number.isFinite(entry.paid * entry.quantity + entry.deducted * entry.quantity)) {
      return toast('راجع الكمية وأسعار الوحدة.','error');
    }
    const save = $(prefix+'SavePreset').checked;
    const { kind, preset } = manualPresetPlan(entry);
    const update = $(prefix+'UpdatePreset');
    const updatePrices = save && kind === 'change' && update.checked && update.dataset.terms === manualPresetTerms(preset);
    const at = nowIso();
    const service = preset || state.presets.find(p => p.active !== false && normalizePresetText(p.item) === normalizePresetText(entry.item));
    const sale = normalizeTransaction({
      ...entry, item: service?.item || entry.item, offer: preset?.offer || entry.offer,
      source: 'manual', createdAt: at, updatedAt: at
    });
    let savedPreset;
    if (save && kind === 'create') {
      savedPreset = normalizePreset({
        item: sale.item, offer: sale.offer, paid: sale.paid, deducted: sale.deducted,
        usageCount: entry.quantity, lastUsedAt: at, createdAt: at, updatedAt: at
      });
    } else if (save && (kind === 'reuse' || updatePrices)) {
      savedPreset = {
        ...preset, paid: entry.paid, deducted: entry.deducted, usageCount: num(preset.usageCount) + entry.quantity,
        lastUsedAt: at, updatedAt: at
      };
    }

    const target = state;
    const previousAudit = target.audit, previousMeta = target.meta;
    manualSaving = true;
    renderManualEntry();
    renderManualEntry('mobManual');
    target.transactions.push(sale);
    if (savedPreset) {
      if (preset) target.presets = target.presets.map(p => p === preset ? savedPreset : p);
      else target.presets.push(savedPreset);
    }
    target.audit = [...previousAudit];
    audit(target, 'إضافة يدوية', sale.date, {
      item: sale.item, offer: sale.offer, paid: sale.paid, deducted: sale.deducted, quantity: sale.quantity,
      ...(savedPreset && { preset: savedPreset.id, presetAction: updatePrices ? 'update' : kind })
    });
    const auditEntry = target.audit.at(-1);
    target.meta = { ...previousMeta, updatedAt: at, reason: 'manual-entry' };
    const savedMeta = target.meta;
    let finishWrite;
    try {
      const write = idbSet(STATE_KEY, sanitizeState(target));
      atomicWriteFinished = new Promise(resolve => { finishWrite = resolve; });
      await write;
    } catch (error) {
      target.transactions = target.transactions.filter(t => t.id !== sale.id);
      if (savedPreset) target.presets = target.presets.flatMap(p => p !== savedPreset ? [p] : preset ? [preset] : []);
      target.audit = target.audit.at(-1) === auditEntry ? previousAudit : target.audit.filter(a => a !== auditEntry);
      if (target.meta === savedMeta && target.meta.reason === 'manual-entry') target.meta = previousMeta;
      console.error('[MOX] Manual entry save failed', error);
      toast('تعذر الحفظ. البيانات لسه في النموذج، جرّب تاني.','error');
      return;
    } finally {
      atomicWriteFinished = null;
      finishWrite?.();
      manualSaving = false;
      renderManualEntry();
      renderManualEntry('mobManual');
    }
    if (state !== target) return;

    _cloudSync(async () => {
      // Use the latest records if a transient failure delayed the upload.
      const transaction = target.transactions.find(t => t.id === sale.id);
      if (!transaction) return;
      const offer = savedPreset && target.presets.find(p => p.id === savedPreset.id);
      return syncTransactionBatch([transaction], offer ? [offer] : []);
    }, { useFirestoreCache: true });
    $(prefix+'Form').reset();
    $(prefix+'Date').value = entry.date;
    if (prefix === 'manual') {
      $(prefix+'SavePreset').checked = manualSavePreferenceBeforeCopy ?? save;
      manualSavePreferenceBeforeCopy = null;
    } else {
      $(prefix+'SavePreset').checked = save;
    }
    renderAll();
    renderStorageInfo();
    $(prefix+'Item').focus();
    toast(updatePrices ? 'تم حفظ العملية وتحديث سعر العرض الجاهز.'
      : kind === 'create' && savedPreset ? 'تم حفظ العملية وإضافة العرض للعروض الجاهزة.'
      : 'تم حفظ العملية.', 'success');
  }

  // ============================================================
  // Wallet Import — Vodafone Cash Parsing
  // ============================================================
  function parseWalletMessages(text){
    const raw=String(text||'');const out=[];let m;
    const ar=/تم استلام مبلغ\s*([\d.,٠-٩۰-۹]+)\s*جنيه\s+من رقم\s*([0-9٠-٩۰-۹]+)(?:\s+المسجل بإسم\s*([\s\S]*?)\s+على رقم محفظتك)?[\s\S]*?رصيدك الحالي:\s*([\d.,٠-٩۰-۹]+)\s*جنيه[\s\S]*?تاريخ العملية:\s*([0-9٠-٩۰-۹]{1,2}:[0-9٠-٩۰-۹]{2})\s*([0-9٠-٩۰-۹]{2})-([0-9٠-٩۰-۹]{2})-([0-9٠-٩۰-۹]{2})[\s\S]*?رقم العملية:\s*([0-9٠-٩۰-۹]+)/g;
    while((m=ar.exec(raw))){const amount=num(englishDigits(m[1]).replace(/,/g,'')),dd=englishDigits(m[6]),mm=englishDigits(m[7]),yy=englishDigits(m[8]);out.push({amount,sender:englishDigits(m[2]),name:(m[3]||'').trim(),balance:num(englishDigits(m[4]).replace(/,/g,'')),time:englishDigits(m[5]),date:`20${yy}-${String(mm).padStart(2,'0')}-${String(dd).padStart(2,'0')}`,ref:englishDigits(m[9])});}
    const en=/([A-Za-z]{3})\s+(\d{1,2}),\s+(\d{4})\s+(\d{1,2}:\d{2}:\d{2}\s+[AP]M):\s+Received\s+EGP([\d.,]+)\s+from\s+([0-9]+)[\s\S]*?Ref:\s*([0-9]+)\s+Available Balance:\s*([\d.,]+)/g;
    const monthMap={Jan:1,Feb:2,Mar:3,Apr:4,May:5,Jun:6,Jul:7,Aug:8,Sep:9,Oct:10,Nov:11,Dec:12};
    while((m=en.exec(raw))){const mon=monthMap[m[1]]||1;out.push({amount:num(m[5].replace(/,/g,'')),sender:m[6],name:'',balance:num(m[8].replace(/,/g,'')),time:m[4],date:`${m[3]}-${String(mon).padStart(2,'0')}-${String(m[2]).padStart(2,'0')}`,ref:m[7]});}
    const map=new Map();out.forEach(x=>map.set(x.ref||`${x.date}-${x.time}-${x.amount}`,x));return [...map.values()].sort((a,b)=>`${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`));
  }

  function clamp(v,min,max){ return Math.max(min,Math.min(max,v)); }
  function median(values){ const a=values.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return 0;const m=Math.floor(a.length/2);return a.length%2?a[m]:(a[m-1]+a[m])/2; }
  function roundUp5(v){ return Math.ceil(num(v)/5)*5; }
  function presetKey(item,offer){ return `${normalize(item)}||${normalize(offer)}`; }

  function rankPresetSuggestions(message){
    const amount=num(message?.amount);
    const active=state.presets.filter(p=>p.active!==false);
    if(!active.length||!amount) return [];
    const senderTokens=[message?.sender,message?.name].filter(Boolean).map(normalize).filter(Boolean);
    const senderHistory=new Map();
    if(senderTokens.length){
      state.transactions.filter(t=>!t.archived&&t.source==='wallet').forEach(t=>{
        const note=normalize(t.note||'');
        if(senderTokens.some(token=>token.length>=4&&note.includes(token))){ const key=presetKey(t.item,t.offer);senderHistory.set(key,(senderHistory.get(key)||0)+1); }
      });
    }
    return active.map(p=>{
      const base=num(p.paid),diff=amount-base,absDiff=Math.abs(diff);
      let score=18;
      if(absDiff<.01) score+=72;
      else if(diff>=0&&diff<=15) score+=Math.max(35,62-diff*1.8);
      else if(diff<0&&absDiff<=5) score+=32-absDiff*3;
      else score+=Math.max(0,26-(absDiff/Math.max(amount,1))*100);
      if(base>amount&&absDiff>10) score-=18;
      const historyCount=senderHistory.get(presetKey(p.item,p.offer))||0;
      score+=Math.min(18,historyCount*6);
      score+=Math.min(8,Math.log2(num(p.usageCount)+1)*1.8);
      const confidence=clamp(Math.round(score),5,99);
      let reason='أقرب عرض للمبلغ';
      if(absDiff<.01) reason='مطابق تمامًا للمبلغ المستلم';
      else if(diff>0&&diff<=15) reason=`العميل زود ${fmt(diff,0)} جنيه فوق سعر العرض`;
      else if(diff<0&&absDiff<=5) reason=`التحويل أقل من السعر بـ ${fmt(absDiff,0)} جنيه`;
      else reason=`فرق ${fmt(absDiff)} جنيه عن سعر العرض`;
      if(historyCount) reason+=` · نفس المرسل استخدمه ${historyCount} مرة قبل كده`;
      return {preset:p,confidence,reason,diff,historyCount};
    }).sort((a,b)=>b.confidence-a.confidence||Math.abs(a.diff)-Math.abs(b.diff)).slice(0,3);
  }

  function suggestPreset(amountOrMessage){ const message=typeof amountOrMessage==='object'?amountOrMessage:{amount:amountOrMessage};return rankPresetSuggestions(message)[0]?.preset||null; }

  function analyzeWallet(messageId = 'walletMessages'){
    walletParsed=parseWalletMessages($(messageId).value).map(x=>{
      const suggestions=rankPresetSuggestions(x),top=suggestions[0];
      return {...x,suggestions,presetId:top&&top.confidence>=38?top.preset.id:'',confidence:top?.confidence||0,suggestionReason:top?.reason||'لم أجد عرضًا مناسبًا'};
    });
    renderWalletPreview();
    const confident=walletParsed.filter(x=>x.confidence>=75).length;
    toast(walletParsed.length?`تم تحليل ${walletParsed.length} رسالة · ${confident} اقتراح بثقة عالية.`:'لم أجد رسائل قابلة للتحليل.',walletParsed.length?'success':'error');
  }

  function renderWalletPreview(){
    renderMobileWalletPreview();
    const wrap=$('walletPreviewWrap'),stats=$('walletImportStats');if(!walletParsed.length){wrap.classList.add('hidden');stats.classList.add('hidden');return;}
    const existing=new Set(state.transactions.map(t=>t.externalRef).filter(Boolean));const fresh=walletParsed.filter(x=>!existing.has(x.ref));const total=walletParsed.reduce((s,x)=>s+x.amount,0);
    const high=walletParsed.filter(x=>x.confidence>=75).length,review=walletParsed.filter(x=>x.confidence<55).length;
    stats.innerHTML=`<span class="stat-chip">الرسائل: <b>${walletParsed.length}</b></span><span class="stat-chip">الجديدة: <b>${fresh.length}</b></span><span class="stat-chip ai-chip">اقتراح قوي: <b>${high}</b></span><span class="stat-chip ${review?'warn-chip':''}">تحتاج مراجعة: <b>${review}</b></span><span class="stat-chip">إجمالي المستلم: <b>${fmt(total)}</b></span>`;stats.classList.remove('hidden');wrap.classList.remove('hidden');
    $('walletPreviewBody').innerHTML=walletParsed.map((x,i)=>{const p=state.presets.find(z=>z.id===x.presetId);const duplicate=existing.has(x.ref);const profit=p?x.amount-num(p.deducted):0;const level=x.confidence>=75?'high':x.confidence>=55?'medium':'low';const alts=(x.suggestions||[]).slice(1,3).map(s=>`${s.preset.item} ${s.preset.offer}`).join(' · ');return `<tr style="opacity:${duplicate?.55:1}"><td>${esc(dateLabel(x.date))}</td><td>${esc(x.name||x.sender)}</td><td class="money income">${fmt(x.amount)}</td><td><div class="wallet-smart-box"><div class="ai-confidence ${level}"><span>MOX Smart</span><b>${x.confidence}%</b></div><small>${esc(x.suggestionReason||'')}</small>${alts&&x.confidence<75?`<em>بدائل: ${esc(alts)}</em>`:''}</div><select class="control wallet-preset-select" data-i="${i}"><option value="">— بدون ربط —</option>${sortedPresets().map(y=>`<option value="${y.id}" ${y.id===x.presetId?'selected':''}>${esc(y.item)} — ${esc(y.offer)} | ${fmt(y.paid)}</option>`).join('')}</select></td><td class="money cost">${p?fmt(p.deducted):'—'}</td><td class="money profit">${p?fmt(profit):'—'}</td><td>${duplicate?'<span class="pill" style="color:#fda4af;border-color:rgba(251,113,133,.2)">مكرر</span>':x.confidence<55?'<span class="pill review-pill">راجع</span>':'<span class="pill">جديد</span>'}</td></tr>`;}).join('');
    $$('.wallet-preset-select').forEach(s=>s.onchange=()=>{walletParsed[+s.dataset.i].presetId=s.value;renderWalletPreview();});
  }

  /**
   * Import wallet rows.
   * CHANGED: Every valid receipt is now saved, even without a matched preset.
   * Unmatched ones are saved as classificationStatus='unclassified'.
   */
  async function importWalletRows(){
    const existing=new Set(state.transactions.map(t=>t.externalRef).filter(Boolean));
    let added=0,skipped=0;
    const created=[];
    for(const x of walletParsed){
      if(existing.has(x.ref)){skipped++;continue;}
      const p=state.presets.find(z=>z.id===x.presetId);
      let t;
      if(p){
        // Classified: preset matched.
        t = normalizeTransaction({
          date:x.date, item:p.item, offer:p.offer, paid:x.amount, deducted:p.deducted, quantity:1,
          note:[x.name||x.sender,`Ref ${x.ref}`].filter(Boolean).join(' · '),
          source:'wallet', externalRef:x.ref, classificationStatus:'classified'
        });
        p.usageCount=num(p.usageCount)+1; p.lastUsedAt=nowIso(); p.updatedAt=nowIso();
      } else {
        // Unclassified: no preset matched — save anyway, mark for review.
        t = normalizeTransaction({
          date:x.date, item:'', offer:'', paid:x.amount, deducted:0, quantity:1,
          note:[x.name||x.sender,x.ref?`Ref ${x.ref}`:''].filter(Boolean).join(' · '),
          source:'wallet', externalRef:x.ref, classificationStatus:'unclassified'
        });
      }
      state.transactions.push(t);
      created.push(t);
      existing.add(x.ref);
      added++;
    }
    if(added){
      audit(state,'استيراد محفظة','',{count:added,refs:created.map(t=>t.externalRef)});
      await saveState('wallet-import-batch');
      // Cloud sync.
      _cloudSync(() => syncTransactionBatch(created));
    }
    renderAll();
    renderWalletPreview();
    renderUnclassifiedBadge();
    const unclassifiedCount = created.filter(t=>t.classificationStatus==='unclassified').length;
    toast(
      `تمت إضافة ${added} عملية${skipped?`، وتخطي ${skipped}`:''}.${unclassifiedCount?` · ${unclassifiedCount} تحتاج مراجعة وتحديد الخدمة.`:''}`,
      added?'success':'error',
      5000
    );
    return added;
  }

  // ============================================================
  // Smart Features
  // ============================================================
  function detectAnomalies(){
    const rows=state.transactions.filter(t=>!t.archived&&t.classificationStatus!=='unclassified');
    const groups=new Map();
    rows.forEach(t=>{const k=presetKey(t.item,t.offer),arr=groups.get(k)||[];arr.push(t);groups.set(k,arr)});
    const groupStats=new Map();
    groups.forEach((arr,k)=>{const profits=arr.map(t=>txFinancials(t).profit/qty(t.quantity));const paid=arr.map(t=>num(t.paid));groupStats.set(k,{count:arr.length,medianProfit:median(profits),medianPaid:median(paid)});});
    const duplicateIds=new Set();
    const seenExternalRefs=new Map();
    rows.forEach(t=>{const ref=String(t.externalRef||'').trim();if(!ref)return;if(seenExternalRefs.has(ref))duplicateIds.add(t.id);else seenExternalRefs.set(ref,t.id);});
    const dupGroups=new Map();
    rows.filter(t=>!String(t.externalRef||'').trim()).forEach(t=>{
      const sig=[t.date,normalize(t.item),normalize(t.offer),num(t.paid).toFixed(2),num(t.deducted).toFixed(2),qty(t.quantity),normalize(t.note),t.source||''].join('|');
      const arr=dupGroups.get(sig)||[];arr.push(t);dupGroups.set(sig,arr);
    });
    dupGroups.forEach(arr=>{if(arr.length<2)return;arr.sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));for(let i=1;i<arr.length;i++){const prev=new Date(arr[i-1].createdAt).getTime(),cur=new Date(arr[i].createdAt).getTime();if(Number.isFinite(prev)&&Number.isFinite(cur)&&Math.abs(cur-prev)<=30*1000)duplicateIds.add(arr[i].id);}});
    const presetMap=new Map(state.presets.map(p=>[presetKey(p.item,p.offer),p]));
    const sevRank={high:3,medium:2,low:1};
    const anomalies=[];
    rows.forEach(t=>{
      const f=txFinancials(t),reasons=[];let severity='low';
      const push=(level,text)=>{reasons.push(text);if(sevRank[level]>sevRank[severity])severity=level};
      if(f.profit<0) push('high',`خسارة ${fmt(Math.abs(f.profit))} EGP`);
      else if(f.income>0&&f.profit/f.income<.04) push('medium',`هامش ربح منخفض ${(f.profit/f.income*100).toFixed(1)}%`);
      if(duplicateIds.has(t.id)) push('high','احتمال عملية مكررة خلال 10 دقائق');
      if(qty(t.quantity)>=5) push('medium',`كمية كبيرة: ${qty(t.quantity)}`);
      const p=presetMap.get(presetKey(t.item,t.offer));
      if(p){const diff=num(t.paid)-num(p.paid),limit=Math.max(15,num(p.paid)*.2);const isExpectedWalletExtra=t.source==='wallet'&&diff>=0&&diff<=15;if(!isExpectedWalletExtra&&Math.abs(diff)>limit)push('medium',`الداخل مختلف عن العرض المحفوظ بـ ${fmt(Math.abs(diff))} EGP`);}
      const gs=groupStats.get(presetKey(t.item,t.offer));
      if(gs?.count>=5&&gs.medianProfit>0){const unitProfit=f.profit/qty(t.quantity),dev=Math.abs(unitProfit-gs.medianProfit);if(dev>Math.max(20,Math.abs(gs.medianProfit)*.8))push('low','ربح غير معتاد مقارنة بنفس العرض');}
      if(reasons.length) anomalies.push({id:t.id,transaction:t,severity,reasons,score:sevRank[severity]*100+reasons.length});
    });
    return anomalies.sort((a,b)=>b.score-a.score||String(b.transaction.date).localeCompare(String(a.transaction.date)));
  }

  function getSmartPricingSuggestions(){
    const now=new Date(),from=localDateISO(addDays(now,-89));
    const recent=state.transactions.filter(t=>!t.archived&&t.date>=from&&t.date<=todayISO()&&t.classificationStatus!=='unclassified');
    const groups=new Map();
    recent.forEach(t=>{const k=presetKey(t.item,t.offer),arr=groups.get(k)||[];arr.push(t);groups.set(k,arr)});
    const suggestions=[];
    state.presets.filter(p=>p.active!==false).forEach(p=>{
      const arr=groups.get(presetKey(p.item,p.offer))||[];if(arr.length<3)return;
      let units=0,income=0,cost=0,profit=0;
      arr.forEach(t=>{const f=txFinancials(t);units+=f.quantity;income+=f.income;cost+=f.cost;profit+=f.profit});
      if(!units)return;
      const avgCost=cost/units;const currentPrice=num(p.paid),avgProfit=currentPrice-avgCost,margin=currentPrice?avgProfit/currentPrice:0;
      const baseCost=Math.max(num(p.deducted),avgCost);const desiredProfit=Math.max(10,baseCost*.12);let target=roundUp5(baseCost+desiredProfit);
      const highVolume=units>=12;
      if(highVolume&&margin<.18)target=Math.max(target,roundUp5(num(p.paid)+5));
      if(avgCost>num(p.deducted)+3)target=Math.max(target,roundUp5(avgCost+desiredProfit));
      if(target<=num(p.paid)) return;
      const shouldSuggest=margin<.14||avgProfit<desiredProfit*.95||(highVolume&&margin<.18)||avgCost>num(p.deducted)+3;
      if(!shouldSuggest)return;
      const reasons=[];
      if(margin<.14)reasons.push(`هامش الربح ${(margin*100).toFixed(1)}%`);
      if(highVolume)reasons.push(`مبيعات قوية: ${units} وحدة/90 يوم`);
      if(avgCost>num(p.deducted)+3)reasons.push(`متوسط التكلفة الفعلي ${fmt(avgCost)}`);
      if(avgProfit<desiredProfit*.95)reasons.push(`ربح الوحدة ${fmt(avgProfit)} أقل من المستهدف`);
      suggestions.push({preset:p,current:num(p.paid),target,units,margin,avgProfit,avgCost,reasons,priority:(target-num(p.paid))*Math.max(1,units)});
    });
    return suggestions.sort((a,b)=>b.priority-a.priority).slice(0,12);
  }

  function smartSeverityLabel(level){return level==='high'?'عالي':level==='medium'?'متوسط':'ملاحظة'}

  function renderSmartInsights(){
    const anomalies=detectAnomalies(),pricing=getSmartPricingSuggestions();
    if($('smartAnomalyCount'))$('smartAnomalyCount').textContent=String(anomalies.length);
    if($('smartPricingCount'))$('smartPricingCount').textContent=String(pricing.length);
    const high=anomalies.filter(a=>a.severity==='high').length,medium=anomalies.filter(a=>a.severity==='medium').length;
    const totalTx=state.transactions.filter(t=>!t.archived).length;
    const score=totalTx?clamp(Math.round(100-(high*12+medium*5+Math.max(0,anomalies.length-high-medium)*2)),35,100):100;
    if($('smartHealthScore'))$('smartHealthScore').innerHTML=`<strong>${score}</strong><span>سلامة البيانات</span>`;
    if($('smartAnomalies'))$('smartAnomalies').innerHTML=anomalies.length?anomalies.slice(0,5).map(a=>{const t=a.transaction;return `<div class="smart-list-item anomaly-${a.severity}"><div class="smart-list-icon">!</div><div class="smart-list-main"><b>${esc(t.item)} — ${esc(t.offer)}</b><span>${esc(a.reasons.join(' · '))}</span><small>${dateLabel(t.date)} · داخل ${fmt(txFinancials(t).income)} · ربح ${fmt(txFinancials(t).profit)}</small></div><div class="smart-list-side"><em>${smartSeverityLabel(a.severity)}</em><button class="mini-btn" data-smart-tx="${t.id}">مراجعة</button></div></div>`}).join(''):'<div class="smart-empty"><span>✓</span><b>مفيش عمليات شاذة واضحة</b><small>المراجعة الذكية مش لاقية أخطاء مهمة حاليًا.</small></div>';
    if($('smartPricing'))$('smartPricing').innerHTML=pricing.length?pricing.slice(0,5).map(s=>`<div class="smart-list-item pricing-suggestion"><div class="smart-list-icon">↗</div><div class="smart-list-main"><b>${esc(s.preset.item)} — ${esc(s.preset.offer)}</b><span>${esc(s.reasons.join(' · '))}</span><small>السعر الحالي ${fmt(s.current)} ← المقترح ${fmt(s.target)} EGP</small></div><div class="smart-list-side"><em>${(s.margin*100).toFixed(1)}%</em><button class="mini-btn smart-apply-price" data-smart-price="${s.preset.id}" data-target="${s.target}">تطبيق</button></div></div>`).join(''):'<div class="smart-empty"><span>✓</span><b>التسعير الحالي متوازن</b><small>مفيش عرض محتاج رفع سعر واضح بناءً على آخر 90 يوم.</small></div>';
    $$('[data-smart-tx]').forEach(b=>b.onclick=()=>focusHistoryTransaction(b.dataset.smartTx));
    $$('[data-smart-price]').forEach(b=>b.onclick=()=>applySmartPrice(b.dataset.smartPrice,num(b.dataset.target)));
    if ($('openAllAnomaliesBtn')) $('openAllAnomaliesBtn').onclick = () => {
      goView('history');
      if (matchMedia('(max-width: 900px)').matches) {
        $('mobFilterResetBtn').click();
        $('mobHistorySearch').value = '';
        $('mobHistorySearch').oninput();
        mobileReviewOnly = false;
        setMobileHistoryRange('all');
      } else {
        $('historyFrom').value = '';
        $('historyTo').value = '';
        $('historySearch').value = '';
        renderHistory();
      }
    };
  }

  function focusHistoryTransaction(id){
    goView('history');
    if (matchMedia('(max-width: 900px)').matches) return openTransactionDetailsSheet(id);
    $('historySearch').value=id;
    $('historyService').value='';
    $('historyClassification').value='';
    $('showArchived').checked=true;
    setHistoryRange('all');
    $('historyTable').scrollIntoView({block:'start'});
  }

  async function applySmartPrice(presetId, target){
    const p=state.presets.find(x=>x.id===presetId);if(!p)return;
    const next=roundUp5(target);if(next<=num(p.paid))return toast('السعر المقترح لم يعد أعلى من السعر الحالي.','error');
    if(!confirm(`تغيير سعر ${p.item} — ${p.offer} من ${fmt(p.paid)} إلى ${fmt(next)} EGP؟`))return;
    await createSafetySnapshot('before-smart-price');
    const before=num(p.paid);p.paid=next;p.updatedAt=nowIso();
    audit(state,'تطبيق تسعير ذكي','',{item:p.item,offer:p.offer,before,after:next});
    await saveState('smart-pricing');
    _cloudSync(()=>syncPreset(p));
    renderAll();toast(`تم تحديث السعر إلى ${fmt(next)} EGP.`,'success');
  }

  // ============================================================
  // History
  // ============================================================
  function historyFiltered(){
    const from=$('historyFrom').value,to=$('historyTo').value,q=normalizePresetText($('historySearch').value),show=$('showArchived').checked;
    const service=$('historyService').value, classification=$('historyClassification').value;
    let arr=state.transactions.filter(t=>(show||!t.archived)&&(!from||t.date>=from)&&(!to||t.date<=to)
      &&(!service||t.item===service)&&(!classification||t.classificationStatus===classification));
    if(q)arr=arr.filter(t=>{
      const text=normalizePresetText(`${t.id} ${t.date} ${t.item} ${t.offer} ${t.note} ${t.paid} ${t.deducted} ${t.externalRef}`);
      return q.split(' ').every(word=>text.includes(word));
    });
    const key=historySort.key,dir=historySort.dir==='asc'?1:-1;
    arr.sort((a,b)=>{
      const av=key==='profit'?txFinancials(a).profit:a[key], bv=key==='profit'?txFinancials(b).profit:b[key];
      const diff = typeof av==='number'||typeof bv==='number' ? num(av)-num(bv) : String(av??'').localeCompare(String(bv??''),'ar',{numeric:true});
      return diff*dir || String(b.createdAt).localeCompare(String(a.createdAt));
    });
    return arr;
  }
  function renderHistoryFilters() {
    const select = $('historyService');
    const current = select.value;
    const services = [...new Set(state.transactions.map(t=>t.item).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ar'));
    const signature = JSON.stringify(services);
    if (signature !== select.dataset.services) {
      select.dataset.services = signature;
      select.replaceChildren(new Option('كل الخدمات', ''), ...services.map(service=>new Option(service)));
      if (services.includes(current)) select.value = current;
    }
    const count = ['historyFrom','historyTo','historyService','historyClassification'].filter(id=>$(id).value).length + Number($('showArchived').checked);
    $('historyFilterCount').textContent = count ? `(${count})` : '';
  }
  function cleanHistorySelection(){ const live=new Set(state.transactions.map(t=>t.id));[...historySelected].forEach(id=>{if(!live.has(id))historySelected.delete(id)}); }
  function setHistorySelectionMode(force){ if(historyBulkSaving)return;historySelectionMode=typeof force==='boolean'?force:!historySelectionMode;if(!historySelectionMode)historySelected.clear();renderHistory(); }
  function setHistorySelection(ids,checked=true){ if(historyBulkSaving)return;ids.forEach(id=>checked?historySelected.add(id):historySelected.delete(id));renderHistory(); }

  function renderHistoryBulkBar(filtered){
    const bar=$('historyBulkBar');if(!bar)return;
    cleanHistorySelection();const count=historySelected.size;
    bar.classList.toggle('hidden',!historySelectionMode);
    $('historyBulkCount').textContent=`${count} عملية محددة`;
    $('historySelectionJump').classList.toggle('hidden', !historySelectionMode || !count);
    $('historySelectionJump').textContent = `${count} محددة · نقل التاريخ`;
    $('historyBulkHint').textContent=count?`جاهز لتغيير تاريخ ${count} عملية دفعة واحدة.`:`حدد من الجدول أو استخدم «تحديد نتائج الفلتر».`;
    if(!$('historyBulkDate').value)$('historyBulkDate').value=todayISO();
    $('historyApplyDateBtn').textContent=historyBulkSaving?'جارٍ تغيير التاريخ…':'نقل للتاريخ';
    $('historyApplyDateBtn').disabled=historyBulkSaving||!count;
    $('historyClearSelectionBtn').disabled=historyBulkSaving||!count;
    $('historySelectVisibleBtn').disabled=historyBulkSaving||!filtered.length;
    $('historySelectFilteredBtn').disabled=historyBulkSaving||!filtered.length;
    $('historySelectFilteredBtn').textContent=`تحديد نتائج الفلتر (${filtered.length})`;
    const selectable=state.transactions.filter(t=>$('showArchived').checked||!t.archived).length;
    $('historySelectAllBtn').textContent=`تحديد كل السجل (${selectable})`;
    $('historySelectAllBtn').disabled=historyBulkSaving||!selectable;
    $('historyBulkDate').disabled=historyBulkSaving;
  }

  function renderHistoryPagination(total){
    const pages=Math.max(1,Math.ceil(total/HISTORY_PAGE_SIZE));
    historyPage=Math.min(Math.max(1,historyPage),pages);
    const box=$('historyPagination');if(!box)return;
    if(total<=HISTORY_PAGE_SIZE){box.innerHTML='';return;}
    box.innerHTML=`<button type="button" class="mini-btn" id="historyPrevPage" ${historyPage<=1?'disabled':''}>السابق</button><span>صفحة <b>${historyPage}</b> من ${pages}</span><button type="button" class="mini-btn" id="historyNextPage" ${historyPage>=pages?'disabled':''}>التالي</button>`;
    if($('historyPrevPage'))$('historyPrevPage').onclick=()=>{historyPage=Math.max(1,historyPage-1);renderHistory();};
    if($('historyNextPage'))$('historyNextPage').onclick=()=>{historyPage=Math.min(pages,historyPage+1);renderHistory();};
  }

  function renderHistory(){
    cleanHistorySelection();
    renderHistoryFilters();
    const all=historyFiltered();
    const pages=Math.max(1,Math.ceil(all.length/HISTORY_PAGE_SIZE));
    historyPage=Math.min(historyPage,pages);
    const start=(historyPage-1)*HISTORY_PAGE_SIZE;
    const arr=all.slice(start,start+HISTORY_PAGE_SIZE);
    const table=$('historyTable');
    table.classList.toggle('history-selecting',historySelectionMode);
    $('historyBody').innerHTML=arr.length?arr.map(t=>{
      const f=txFinancials(t),selected=historySelected.has(t.id);
      const isUnclassified=t.classificationStatus==='unclassified';
      return `<tr class="history-record ${selected?'history-row-selected':''} ${isUnclassified?'unclassified-row':''}" data-history-id="${esc(t.id)}">
        <td class="history-select-col"><input class="history-check history-row-check" type="checkbox" data-history-select="${esc(t.id)}" ${selected?'checked':''} ${historyBulkSaving?'disabled':''} aria-label="تحديد ${esc(t.item || 'عملية')} ${esc(t.offer)}"></td>
        <td class="history-date-cell"><time datetime="${esc(t.date)}">${esc(dateLabel(t.date))}</time><time class="history-recorded-time" datetime="${esc(t.createdAt)}" title="وقت إضافة العملية">${transactionRecordedTime(t)}</time></td>
        <td class="history-item-cell"><i aria-hidden="true" class="history-service-mark" style="--service-color:${serviceColor(t.item||'?')}"></i>${esc(t.item||'معاملة واردة')}${t.archived ? '<small class="history-archived-tag">مؤرشفة</small>' : ''}</td>
        <td class="history-offer-cell">${esc(t.offer||'بانتظار التصنيف')}</td>
        <td class="money history-qty-cell">${t.quantity}</td>
        <td class="money income history-paid-cell">${fmt(t.paid)}</td>
        <td class="money cost history-cost-cell">${fmt(t.deducted)}</td>
        <td class="money profit history-profit-cell ${f.profit<0?'negative':''}">${isUnclassified?'—':fmt(f.profit)}</td>
        <td class="note-cell" title="${esc(t.note)}">${isUnclassified?'<span class="review-pill">تحتاج مراجعة</span>':esc(t.note||'—')}</td>
        <td class="history-action-cell"><div class="row-actions">
          ${isUnclassified?`<button type="button" class="mini-btn history-classify" data-classify="${esc(t.id)}">تصنيف</button>`:''}
          <button type="button" class="mini-btn history-edit" data-edit="${esc(t.id)}">تعديل</button>
          <button type="button" class="mini-btn history-details" data-details="${esc(t.id)}">تفاصيل</button>
        </div></td>
      </tr>`;
    }).join(''):'<tr><td colspan="10"><div class="empty-state">لا توجد نتائج.</div></td></tr>';
    const totals=all.reduce((o,t)=>{const f=txFinancials(t);o.in+=f.income;if(t.classificationStatus!=='unclassified')o.profit+=f.profit;o.q+=f.quantity;return o},{in:0,profit:0,q:0});
    $('historyCount').textContent=`${totals.q} عملية${all.length!==arr.length?` · عرض ${start+1}-${Math.min(start+arr.length,all.length)} من ${all.length}`:''}`;
    $('historyTotals').textContent=`دخل ${fmt(totals.in)} · ربح ${fmt(totals.profit)} EGP`;
    const pageBox=$('historySelectPageCheckbox');
    if(pageBox){const pageIds=arr.map(t=>t.id);const selectedOnPage=pageIds.filter(id=>historySelected.has(id)).length;pageBox.checked=pageIds.length>0&&selectedOnPage===pageIds.length;pageBox.indeterminate=selectedOnPage>0&&selectedOnPage<pageIds.length;pageBox.disabled=historyBulkSaving||!historySelectionMode||!pageIds.length;}
    const modeBtn=$('historySelectModeBtn');
    modeBtn.textContent=historySelectionMode?'إنهاء التحديد':'تحديد';
    modeBtn.setAttribute('aria-pressed', String(historySelectionMode));
    modeBtn.classList.toggle('active-selection',historySelectionMode);
    modeBtn.disabled = historyBulkSaving;
    const sortValue = `${historySort.key}:${historySort.dir}`;
    if (![...$('historySortSelect').options].some(option => option.value === sortValue)) {
      const label = $$('#historyTable th[data-sort]').find(th=>th.dataset.sort===historySort.key)?.textContent || '';
      const previous = $('historySortSelect').querySelector('[data-custom-sort]');
      if (previous) previous.remove();
      const option = new Option(`${label} · ${historySort.dir==='asc'?'تصاعدي':'تنازلي'}`, sortValue);
      option.dataset.customSort = '';
      $('historySortSelect').append(option);
    }
    $('historySortSelect').value = sortValue;
    $$('#historyTable th[data-sort]').forEach(th=>{th.classList.toggle('sort-asc',historySort.key===th.dataset.sort&&historySort.dir==='asc');th.classList.toggle('sort-desc',historySort.key===th.dataset.sort&&historySort.dir==='desc');});
    renderHistoryBulkBar(all);renderHistoryPagination(all.length);
    renderMobileHistory();
  }

  function openClassifyDialog(txId) {
    const t = state.transactions.find(x=>x.id===txId);
    if (!t) return;
    openEditTransaction(t.id);
  }

  function openTransactionDetails(id) {
    const t = state.transactions.find(row => row.id===id);
    if (!t) return;
    const f = txFinancials(t);
    const needsReview = t.classificationStatus==='unclassified';
    const dialog = $('transactionDetailsDialog');
    $('txDetailsStatus').textContent = t.archived ? 'عملية مؤرشفة' : needsReview ? 'تحتاج تصنيف' : fullDateLabel(t.date);
    $('txDetailsBody').innerHTML = `
      <div class="tx-detail-title"><strong>${esc(t.item || 'معاملة واردة')}</strong><span>${esc(t.offer || 'بانتظار التصنيف')}</span></div>
      <div class="manual-totals tx-detail-totals">
        <div><span>إجمالي الداخل</span><b>${fmt(f.income)}</b></div>
        <div><span>إجمالي المصروف</span><b>${needsReview?'—':fmt(f.cost)}</b></div>
        <div class="manual-total-profit" data-result="${needsReview?'neutral':f.profit<0?'loss':'profit'}"><span>صافي الربح</span><b>${needsReview?'—':fmt(f.profit)}</b></div>
      </div>
      <dl class="tx-detail-meta">
        <div><dt>التاريخ</dt><dd>${esc(fullDateLabel(t.date))}</dd></div>
        <div><dt>وقت إضافة العملية</dt><dd>${transactionRecordedTime(t) || '—'}</dd></div>
        <div><dt>الكمية</dt><dd>${f.quantity}</dd></div>
        <div><dt>الداخل لكل وحدة</dt><dd>${fmt(t.paid)} ج.م</dd></div>
        <div><dt>التكلفة لكل وحدة</dt><dd>${needsReview?'—':fmt(t.deducted)+' ج.م'}</dd></div>
        ${t.note?`<div class="tx-detail-wide"><dt>الملاحظة</dt><dd>${esc(t.note)}</dd></div>`:''}
        ${t.externalRef?`<div class="tx-detail-wide"><dt>مرجع المحفظة</dt><dd>${esc(t.externalRef)}</dd></div>`:''}
      </dl>
      <div class="tx-detail-actions">
        <button type="button" class="btn btn-primary" data-detail="edit">${needsReview?'تصنيف وتعديل':'تعديل العملية'}</button>
        <button type="button" class="btn btn-secondary" data-detail="copy">نسخ لعملية جديدة</button>
        <button type="button" class="btn btn-ghost" data-detail="archive">${t.archived?'استرجاع من الأرشيف':'أرشفة'}</button>
        <button type="button" class="btn btn-ghost danger-text" data-detail="delete">حذف</button>
      </div>`;
    $('txDetailsBody').onclick = event => {
      const action = event.target.closest('[data-detail]')?.dataset.detail;
      if (!action) return;
      closeDialog(dialog.id);
      if (action==='edit') openEditTransaction(id);
      if (action==='copy') copyTransactionToCashier(t);
      if (action==='archive') toggleArchiveTransaction(id);
      if (action==='delete') deleteTransaction(id);
    };
    if (!dialog.open) dialog.showModal();
  }

  function copyTransactionToCashier(transaction) {
    if (quickCartSaving || manualSaving || amountSaving) return;
    if (transaction.classificationStatus==='unclassified') {
      openCashier('amount');
      $('amountOnlyInput').value = transaction.paid;
      $('amountOnlyDate').value = todayISO();
      $('amountOnlyNote').value = '';
      $('amountOnlyInput').focus({ preventScroll: true });
    } else {
      openCashier('manual');
      const fields={Item:transaction.item,Offer:transaction.offer,Paid:transaction.paid,Cost:transaction.deducted,Qty:transaction.quantity,Date:todayISO(),Note:''};
      for (const [key,value] of Object.entries(fields)) $('manual'+key).value=value;
      manualSavePreferenceBeforeCopy ??= $('manualSavePreset').checked;
      $('manualSavePreset').checked = false;
      $('manualUpdatePreset').checked = false;
      renderManualEntry();
      $('manualPaid').focus({ preventScroll: true });
    }
    toast('جهّزنا نسخة جديدة بتاريخ اليوم. راجعها واضغط حفظ.', 'info');
  }

  async function commitHistoryChanges(changes, title, auditDate) {
    if (atomicWriteFinished) throw new Error('A ledger write is already in progress');
    const targetState = state;
    const previousAudit = [...targetState.audit];
    const previousMeta = targetState.meta;
    const byId = new Map(changes.map(change => [change.before.id, change]));
    targetState.transactions = targetState.transactions.map(row=>byId.get(row.id)?.after || row);
    targetState.meta = { ...previousMeta, reason: title, updatedAt: nowIso() };
    const revision = targetState.meta;
    audit(targetState,title,auditDate,changes.length===1?changes[0]:{count:changes.length,previousDates:[...new Set(changes.map(change=>change.before.date))]});
    const auditEntry = targetState.audit.at(-1);
    let finishWrite;
    try {
      const write=idbSet(STATE_KEY,sanitizeState(targetState));
      atomicWriteFinished = new Promise(resolve=>{ finishWrite=resolve; });
      await write;
    } catch (error) {
      targetState.transactions=targetState.transactions.map(row=>{
        const change=byId.get(row.id);
        return row===change?.after?change.before:row;
      });
      targetState.audit=targetState.audit.at(-1)===auditEntry?previousAudit:targetState.audit.filter(item=>item!==auditEntry);
      if(targetState.meta===revision && revision.reason===title)targetState.meta=previousMeta;
      throw error;
    } finally {
      atomicWriteFinished=null;
      finishWrite?.();
    }
    if (state !== targetState) return false;
    _cloudSync(async ()=>syncTransactionBatch(targetState.transactions.filter(t=>byId.has(t.id))), { useFirestoreCache: true });
    return true;
  }

  async function applyBulkHistoryDate(dateInput = $('historyBulkDate')){
    if(historyBulkSaving||quickCartSaving||manualSaving||amountSaving)return;
    cleanHistorySelection();
    const target=dateInput.value;
    const selected=state.transactions.filter(t=>historySelected.has(t.id));
    if(!selected.length)return toast('حدد عملية واحدة على الأقل.','error');
    if(!target)return toast('اختار التاريخ الجديد.','error');
    const changed=selected.filter(t=>t.date!==target);
    if(!changed.length)return toast('كل العمليات المحددة بالفعل على نفس التاريخ.','error');
    if(!confirm(`تغيير تاريخ ${changed.length} عملية إلى ${dateLabel(target)}؟\n\nسيتم أخذ نسخة أمان ويمكنك التراجع بعد التنفيذ.`))return;
    const initialState=state;
    const ids=new Set(changed.map(t=>t.id));
    historyBulkSaving=true;
    renderHistory();
    try {
      await createSafetySnapshot('before-bulk-history-date');
      if (initialState!==state) return;
      const dateUpdatedAt=nowIso();
      const changes=state.transactions.filter(t=>ids.has(t.id)&&t.date!==target)
        .map(t=>({before:t,after:{...t,date:target,updatedAt:dateUpdatedAt}}));
      if(!changes.length || !await commitHistoryChanges(changes,'تغيير تاريخ مجموعة عمليات',target))return;
      historySelected.clear();
      historySelectionMode=false;
      historyPage=1;
      toast(`تم تغيير تاريخ ${changes.length} عملية إلى ${fullDateLabel(target)}.`,'success',10000,()=>undoBulkHistoryDate(changes,target,initialState));
    } catch(error) {
      console.error('Bulk history date save failed',error);
      toast('تعذّر نقل التاريخ. العمليات المحددة لسه في السجل، جرّب تاني.','error');
    } finally {
      historyBulkSaving=false;
      renderAll();
    }
  }

  async function undoBulkHistoryDate(changes,target,initialState) {
    if(historyBulkSaving||quickCartSaving||manualSaving||amountSaving||state!==initialState)return;
    const previous = new Map(changes.map(change=>[change.before.id,change]));
    const at=nowIso();
    const restoration=state.transactions.flatMap(row=>{
      const change=previous.get(row.id);
      if(!change||row.date!==target||row.updatedAt!==change.after.updatedAt)return [];
      return [{before:row,after:{...row,date:change.before.date,updatedAt:at}}];
    });
    if(!restoration.length)return toast('العمليات اتعدّلت بعد النقل. افتح السجل لمراجعتها.','info');
    historyBulkSaving=true;
    try {
      if(await commitHistoryChanges(restoration,'تراجع عن تغيير تاريخ مجموعة',''))toast(`تم استرجاع التاريخ الأصلي لـ ${restoration.length} عملية.`,'success');
    } catch(error) {
      console.error('Bulk history date undo failed',error);
      toast('تعذّر استرجاع التواريخ.','error');
    } finally {
      historyBulkSaving=false;
      renderAll();
    }
  }

  function markHistoryRange(range) {
    $$('.history-ranges [data-range]').forEach(button=>{
      const active = button.dataset.range===range;
      button.classList.toggle('active',active);
      button.setAttribute('aria-pressed',String(active));
    });
  }
  function setHistoryRange(range){
    const now=new Date(), yesterday=localDateISO(addDays(now,-1));
    const bounds={
      today:[todayISO(),todayISO()], yesterday:[yesterday,yesterday],
      '7d':[localDateISO(addDays(now,-6)),todayISO()],
      month:[localDateISO(startOfMonth(now)),localDateISO(endOfMonth(now))], all:['','']
    };
    [$('historyFrom').value,$('historyTo').value]=bounds[range]||bounds.all;
    markHistoryRange(range);
    historyPage=1;
    renderHistory();
  }

  function updateEditSummary(){
    const count=$('editTxQty').valueAsNumber,paid=$('editTxPaid').valueAsNumber,cost=$('editTxCost').valueAsNumber;
    const total=(paid-cost)*count;
    $('editTxProfit').textContent=Number.isFinite(total)?fmt(total)+' ج.م':'—';
    $('editTxProfit').classList.toggle('negative',total<0);
  }

  function openEditTransaction(id){
    const t=state.transactions.find(x=>x.id===id);
    if(!t||historyBulkSaving)return;
    const review=t.classificationStatus==='unclassified';
    const fields={Id:t.id,Date:t.date,Qty:t.quantity,Item:review?'':t.item,Offer:review?'':t.offer,Paid:t.paid,Cost:t.deducted,Note:t.note};
    for(const [key,value] of Object.entries(fields)) $('editTx'+key).value=value;
    $('editTxTitle').textContent=review?'تصنيف العملية':'تعديل العملية';
    setDialogError('editTransactionDialog','');
    updateEditSummary();
    $('editTransactionDialog').showModal();
  }

  async function saveEditTransaction(e){
    e.preventDefault();
    const id=$('editTxId').value,t=state.transactions.find(x=>x.id===id),button=$('saveEditTxBtn');
    if(!t||button.disabled||historyBulkSaving||quickCartSaving||manualSaving||amountSaving)return;
    const item=$('editTxItem').value.trim(),offer=$('editTxOffer').value.trim(),date=$('editTxDate').value;
    const paid=$('editTxPaid').valueAsNumber,deducted=$('editTxCost').valueAsNumber,quantity=$('editTxQty').valueAsNumber;
    if(!date)return setDialogError('editTransactionDialog','اختار تاريخ العملية.','editTxDate');
    if(!item)return setDialogError('editTransactionDialog','اكتب المنتج / الخدمة.','editTxItem');
    if(!offer)return setDialogError('editTransactionDialog','اكتب العرض.','editTxOffer');
    if(!Number.isSafeInteger(quantity)||quantity<1)return setDialogError('editTransactionDialog','الكمية لازم تكون عدد صحيح من 1 أو أكثر.','editTxQty');
    if(!Number.isFinite(paid)||paid<0)return setDialogError('editTransactionDialog','قيمة الداخل غير صحيحة.','editTxPaid');
    if(!Number.isFinite(deducted)||deducted<0)return setDialogError('editTransactionDialog','قيمة المصروف غير صحيحة.','editTxCost');
    setDialogError('editTransactionDialog','');
    const after={...t,date,quantity,item,offer,paid,deducted,note:$('editTxNote').value.trim(),updatedAt:nowIso(),classificationStatus:'classified'};
    button.disabled=true;
    try {
      if(!await commitHistoryChanges([{before:t,after}],'تعديل عملية',date))return;
      closeDialog('editTransactionDialog');
      renderAll();
      toast('تم حفظ التعديل.');
    } catch(error) {
      console.error('Edit transaction save failed',error);
      setDialogError('editTransactionDialog','تعذّر حفظ التعديل. جرّب مرة تانية.');
    } finally {
      button.disabled=false;
    }
  }

  async function toggleArchiveTransaction(id){
    const t=state.transactions.find(x=>x.id===id);
    if(!t||historyBulkSaving||manualSaving||amountSaving||quickCartSaving)return;
    const after={...t,archived:!t.archived,updatedAt:nowIso()};
    historyBulkSaving=true;
    try {
      if(await commitHistoryChanges([{before:t,after}],after.archived?'أرشفة عملية':'استرجاع عملية',t.date)){
        toast(after.archived?'تمت الأرشفة ويمكن استرجاعها.':'تم استرجاع العملية.');
      }
    } catch(error){
      console.error('Archive save failed',error);
      toast('تعذّر تحديث الأرشيف. جرّب مرة تانية.','error');
    } finally {
      historyBulkSaving=false;
      renderAll();
    }
  }

  async function deleteTransaction(id){
    if(historyBulkSaving||manualSaving||amountSaving||quickCartSaving)return;
    const index=state.transactions.findIndex(x=>x.id===id);if(index<0)return;
    const t=state.transactions[index];
    const label=`${t.item||'عملية'} — ${t.offer||''}`.trim();
    if(!confirm(`حذف ${label} نهائيًا من السجل؟\n\nسيتم أخذ نسخة أمان قبل الحذف.`))return;
    historySelected.delete(id);
    await createSafetySnapshot('before-delete-transaction');
    const removed={...t};
    state.transactions.splice(index,1);
    audit(state,'حذف عملية',t.date,{id:t.id,item:t.item,offer:t.offer,paid:t.paid,deducted:t.deducted,quantity:t.quantity});
    await saveState('delete-transaction');
    _cloudSync(()=>syncDeleteTransaction(id));
    renderAll();
    toast('تم حذف العملية من السجل.','success',5200,async()=>{
      state.transactions.splice(Math.min(index,state.transactions.length),0,removed);
      audit(state,'تراجع عن حذف عملية',removed.date,{id:removed.id,item:removed.item,offer:removed.offer});
      await saveState('undo-delete-transaction');
      _cloudSync(()=>syncTransaction(removed));
      renderAll();
    });
  }

  // ============================================================
  // Reports
  // ============================================================
  function reportRangeQuick(range){ const now=new Date();let f='',t='';if(range==='today')f=t=todayISO();if(range==='yesterday')f=t=localDateISO(addDays(now,-1));if(range==='last7'){f=localDateISO(addDays(now,-6));t=todayISO();}if(range==='month'){f=localDateISO(startOfMonth(now));t=localDateISO(endOfMonth(now));}if(range==='prevMonth'){const p=new Date(now.getFullYear(),now.getMonth()-1,1);f=localDateISO(startOfMonth(p));t=localDateISO(endOfMonth(p));}if(range==='year'){f=`${now.getFullYear()}-01-01`;t=todayISO();}if(range==='all'){const dates=state.transactions.map(x=>x.date).filter(Boolean).sort();f=dates[0]||todayISO();t=dates.at(-1)||todayISO();}$('reportFrom').value=f;$('reportTo').value=t;renderReports(); }
  function savedMonths(){ const set=new Set(state.transactions.filter(t=>!t.archived).map(t=>t.date.slice(0,7)));return [...set].sort().reverse(); }
  function renderReportRangeButtons(){
    const ranges=[['today','اليوم'],['yesterday','أمس'],['last7','آخر 7 أيام'],['month','الشهر الحالي'],['prevMonth','الشهر السابق'],['year','السنة'],['all','كل السجل']];$('reportQuickRanges').innerHTML=ranges.map(x=>`<button class="chip" data-report-range="${x[0]}">${x[1]}</button>`).join('');$$('[data-report-range]').forEach(b=>b.onclick=()=>reportRangeQuick(b.dataset.reportRange));
    const months=savedMonths();const years=new Set(months.map(m=>m.slice(0,4)));$('savedMonths').innerHTML=months.map(m=>{const [y,mo]=m.split('-');return `<button class="chip" data-month="${m}">شهر ${+mo}${years.size>1?` - ${y}`:''}</button>`}).join('');$$('[data-month]').forEach(b=>b.onclick=()=>{const [y,m]=b.dataset.month.split('-').map(Number);$('reportFrom').value=localDateISO(new Date(y,m-1,1));$('reportTo').value=localDateISO(new Date(y,m,0));renderReports();});
  }
  function renderReports(){
    renderReportRangeButtons();if(!$('reportFrom').value||!$('reportTo').value){const n=new Date();$('reportFrom').value=localDateISO(startOfMonth(n));$('reportTo').value=todayISO();}
    const from=$('reportFrom').value,to=$('reportTo').value,s=statsForRange(from,to);const profitBeforeFixed=s.income-s.cost-s.variable;
    $('reportIncome').textContent=fmt(s.income);$('reportCost').textContent=fmt(s.cost);$('reportVariable').textContent=fmt(s.variable);$('reportFixed').textContent=fmt(s.fixed);$('reportProfitBeforeFixed').textContent=fmt(profitBeforeFixed);$('reportProfit').textContent=fmt(s.profit);
    renderRevenueChart('reportChart',7,from,to);renderTopServices(s.rows);
  }
  function renderTopServices(rows){ const map=new Map();rows.forEach(t=>{const f=txFinancials(t),x=map.get(t.item)||{profit:0,count:0};x.profit+=f.profit;x.count+=f.quantity;map.set(t.item,x)});const arr=[...map.entries()].sort((a,b)=>b[1].profit-a[1].profit).slice(0,7),max=Math.max(1,...arr.map(x=>x[1].profit));$('topServices').innerHTML=arr.length?arr.map(([name,x],i)=>`<div class="rank-item"><span class="rank-num">${i+1}</span><div class="rank-main"><b>${esc(name)}</b><span><i style="width:${Math.max(0,x.profit)/max*100}%"></i></span></div><span class="rank-value">${fmt(x.profit)}</span></div>`).join(''):'<div class="empty-state">لا توجد بيانات.</div>'; }

  // ============================================================
  // Excel Export
  // ============================================================
  function excelRows(from,to){ return rangeRows(from,to).sort((a,b)=>a.date.localeCompare(b.date)||a.createdAt.localeCompare(b.createdAt)); }
  function excelDataRow(t){ const f=txFinancials(t),wr=num(state.settings.walletRate)||53,er=num(state.settings.expenseRate)||53;return [englishDigits(t.item),englishDigits(t.offer),num(t.paid),num(t.deducted),f.profit,wr?f.income/wr:0,er?f.cost/er:0,dateLabel(t.date)]; }
  async function exportExcel(from=$('reportFrom')?.value,to=$('reportTo')?.value,rows=excelRows(from||'',to||'')){
    if(!rows.length)return toast('لا توجد بيانات للتصدير.','error');
    const headers=['اسم المنتج / الخدمة','العرض','الداخل / واحدة','مصروف / واحدة','ربح الإجمالي','الداخل للمحفظة بالدولار','مصاريف العمليات بالدولار','التاريخ'];
    const totals=rows.reduce((a,t)=>{const f=txFinancials(t);a[2]+=f.income;a[3]+=f.cost;a[4]+=f.profit;a[5]+=f.income/(num(state.settings.walletRate)||53);a[6]+=f.cost/(num(state.settings.expenseRate)||53);return a},['الإجمالي','',0,0,0,0,0,'']);
    const data=[headers,totals,...rows.map(excelDataRow)];
    if(window.XLSX?.utils){const ws=XLSX.utils.aoa_to_sheet(data);ws['!cols']=[{wch:24},{wch:20},{wch:14},{wch:14},{wch:14},{wch:20},{wch:20},{wch:12}];ws['!autofilter']={ref:`A1:H${data.length}`};ws['!view']={rightToLeft:true};
      const green={patternType:'solid',fgColor:{rgb:'19F000'}},font={bold:true,color:{rgb:'000000'}},border={top:{style:'thin',color:{rgb:'B7B7B7'}},bottom:{style:'thin',color:{rgb:'B7B7B7'}},left:{style:'thin',color:{rgb:'B7B7B7'}},right:{style:'thin',color:{rgb:'B7B7B7'}}};
      for(let r=0;r<data.length;r++)for(let c=0;c<8;c++){const a=XLSX.utils.encode_cell({r,c});if(!ws[a])continue;ws[a].s={alignment:{horizontal:c<2?'right':'center',vertical:'center',readingOrder:c<2?2:1},border,...(r<2?{fill:green,font}:{})};if(r>=2&&c===7)ws[a].t='s';}
      const wb=XLSX.utils.book_new();wb.Workbook={Views:[{RTL:true}]};XLSX.utils.book_append_sheet(wb,ws,'MOX-V4');XLSX.writeFile(wb,`MOX-V4-${from||'all'}-${to||'all'}.xlsx`);toast('تم تصدير Excel.');
    }else{exportCSVFallback(data,`MOX-V4-${from||'all'}-${to||'all'}.csv`);toast('تم تصدير CSV كبديل لأن مكتبة Excel لم تُحمّل.','error');}
  }
  function exportCSVFallback(data,name){const csv='\ufeff'+data.map(r=>r.map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(',')).join('\n');downloadBlob(new Blob([csv],{type:'text/csv;charset=utf-8'}),name)}
  function downloadBlob(blob,name){const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1500)}

  // ============================================================
  // Settings
  // ============================================================
  function renderSettings(){ renderPresetManager();renderExpenses();renderStorageInfo();renderAccountTab(); }

  let draggedPresetId = null;

  async function movePresetOrder(id, direction) {
    const target = state.presets.find(p => p.id === id);
    if (!target) return;

    const svc = target.item;
    const svcPresets = state.presets.filter(p => p.item === svc).sort(comparePresets);
    const currIdx = svcPresets.findIndex(p => p.id === id);
    if (currIdx === -1) return;

    const newIdx = currIdx + direction;
    if (newIdx < 0 || newIdx >= svcPresets.length) return;

    // Normalize order 1..N
    svcPresets.forEach((p, idx) => {
      p.customOrder = idx + 1;
      p.updatedAt = nowIso();
    });

    // Reorder
    const [moved] = svcPresets.splice(currIdx, 1);
    svcPresets.splice(newIdx, 0, moved);

    svcPresets.forEach((p, idx) => {
      p.customOrder = idx + 1;
      p.updatedAt = nowIso();
    });

    state.settings.presetSortOrder = 'custom';
    if ($('presetSortOrderSelect')) $('presetSortOrderSelect').value = 'custom';
    if ($('cashierSort')) $('cashierSort').value = 'custom';

    await saveState('reorder-preset');
    _cloudSync(async () => {
      await syncPresetBatch(svcPresets);
      await syncSettings(state.settings);
    });

    renderAll();
    toast(`تم نقل "${target.offer}" للترتيب #${newIdx + 1} (تعديل حر)`, 'info');
  }

  async function reorderPresetsByDrop(sourceId, targetId) {
    const source = state.presets.find(p => p.id === sourceId);
    const target = state.presets.find(p => p.id === targetId);
    if (!source || !target || source.id === target.id) return;

    const svc = source.item;
    if (target.item !== svc) {
      toast('يمكن السحب والترتيب فقط بين باقات نفس الخدمة', 'warning');
      return;
    }

    const svcPresets = state.presets.filter(p => p.item === svc).sort(comparePresets);
    const srcIdx = svcPresets.findIndex(p => p.id === sourceId);
    const tgtIdx = svcPresets.findIndex(p => p.id === targetId);
    if (srcIdx === -1 || tgtIdx === -1) return;

    const [moved] = svcPresets.splice(srcIdx, 1);
    svcPresets.splice(tgtIdx, 0, moved);

    svcPresets.forEach((p, idx) => {
      p.customOrder = idx + 1;
      p.updatedAt = nowIso();
    });

    state.settings.presetSortOrder = 'custom';
    if ($('presetSortOrderSelect')) $('presetSortOrderSelect').value = 'custom';
    if ($('cashierSort')) $('cashierSort').value = 'custom';

    await saveState('reorder-preset-drop');
    _cloudSync(async () => {
      await syncPresetBatch(svcPresets);
      await syncSettings(state.settings);
    });

    renderAll();
    toast(`تم نقل "${source.offer}" للترتيب #${tgtIdx + 1} (تعديل حر)`, 'info');
  }

  function renderPresetManager(){
    const q=normalizePresetText($('presetManageSearch')?.value||''),svc=$('presetServiceFilter')?.value||'';
    const sortSelect = $('presetSortOrderSelect');
    if (sortSelect) sortSelect.value = state.settings.presetSortOrder || 'natural-asc';
    const services=[...new Set(state.presets.map(p=>p.item).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'ar'));
    if($('presetServiceFilter')){$('presetServiceFilter').innerHTML='<option value="">كل الخدمات</option>'+services.map(s=>`<option ${s===svc?'selected':''}>${esc(s)}</option>`).join('')}
    const arr=state.presets.filter(p=>(!svc||p.item===svc)&&(!q||presetMatchesQuery(p,q))).sort(comparePresets);

    $('presetManageGrid').innerHTML=arr.length?arr.map(p=>{
      const svcPresets = state.presets.filter(x => x.item === p.item).sort(comparePresets);
      const rankInSvc = svcPresets.findIndex(x => x.id === p.id) + 1;
      const totalInSvc = svcPresets.length;
      return `<div class="preset-manage-card" draggable="true" data-preset-id="${esc(p.id)}" style="--service-color:${serviceColor(p.item)}">
        <div class="preset-manage-head">
          <div class="preset-manage-title-box">
            <span class="preset-order-badge" title="الترتيب الحالي في ${esc(p.item)}">#${rankInSvc}</span>
            <h4>${esc(p.item)} — ${esc(p.offer)}</h4>
          </div>
          <div class="preset-order-btns">
            <button type="button" class="preset-order-btn" data-pmove-up="${p.id}" ${rankInSvc <= 1 ? 'disabled' : ''} title="تقديم لأعلى" aria-label="تقديم لأعلى">▲</button>
            <button type="button" class="preset-order-btn" data-pmove-down="${p.id}" ${rankInSvc >= totalInSvc ? 'disabled' : ''} title="تأخير لأسفل" aria-label="تأخير لأسفل">▼</button>
          </div>
        </div>
        <p>استخدم ${p.usageCount||0} مرة</p>
        <div class="preset-manage-meta">
          <span>الداخل<b>${fmt(p.paid)}</b></span>
          <span>المصروف<b>${fmt(p.deducted)}</b></span>
          <span>الربح<b>${fmt(p.paid-p.deducted)}</b></span>
        </div>
        <div class="preset-manage-actions">
          <button class="mini-btn" data-pedit="${p.id}">تعديل</button>
          <button class="mini-btn danger" data-pdelete="${p.id}">حذف</button>
        </div>
      </div>`;
    }).join(''):'<div class="empty-state">لا توجد عروض مطابقة.</div>';

    $$('[data-pedit]').forEach(b=>b.onclick=()=>openPresetDialog(b.dataset.pedit));
    $$('[data-pdelete]').forEach(b=>b.onclick=()=>deletePreset(b.dataset.pdelete));
    $$('[data-pmove-up]').forEach(b=>b.onclick=()=>movePresetOrder(b.dataset.pmoveUp, -1));
    $$('[data-pmove-down]').forEach(b=>b.onclick=()=>movePresetOrder(b.dataset.pmoveDown, 1));

    // Drag and drop support
    $$('.preset-manage-card[draggable="true"]').forEach(card => {
      card.ondragstart = (e) => {
        draggedPresetId = card.dataset.presetId;
        card.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', card.dataset.presetId);
        }
      };
      card.ondragend = () => {
        draggedPresetId = null;
        card.classList.remove('is-dragging');
        $$('.preset-manage-card').forEach(c => c.classList.remove('drag-over'));
      };
      card.ondragover = (e) => {
        e.preventDefault();
        if (draggedPresetId && draggedPresetId !== card.dataset.presetId) {
          card.classList.add('drag-over');
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        }
      };
      card.ondragleave = () => {
        card.classList.remove('drag-over');
      };
      card.ondrop = (e) => {
        e.preventDefault();
        card.classList.remove('drag-over');
        const targetId = card.dataset.presetId;
        if (draggedPresetId && draggedPresetId !== targetId) {
          reorderPresetsByDrop(draggedPresetId, targetId);
        }
        draggedPresetId = null;
      };
    });
  }

  function openPresetDialog(id=''){
    const p=state.presets.find(x=>x.id===id);
    $('presetId').value=p?.id||'';
    $('presetDialogTitle').textContent=p?'تعديل العرض':'عرض جديد';
    $('presetItem').value=p?.item||'';
    $('presetOffer').value=p?.offer||'';
    $('presetPaid').value=p?.paid??'';
    $('presetCost').value=p?.deducted??'';
    let currentOrder = '';
    if (p) {
      if (p.customOrder > 0) {
        currentOrder = p.customOrder;
      } else {
        const svcPresets = state.presets.filter(x => x.item === p.item).sort(comparePresets);
        const rank = svcPresets.findIndex(x => x.id === p.id) + 1;
        currentOrder = rank > 0 ? rank : '';
      }
    }
    if ($('presetCustomOrder')) $('presetCustomOrder').value = currentOrder;
    $('presetColor').value=p?serviceColor(p.item):COLORS[state.presets.length%COLORS.length];
    setDialogError('presetDialog','');
    $('presetDialog').showModal();
    setTimeout(()=>$('presetItem').focus(),30);
  }

  async function savePreset(e){
    e.preventDefault();
    const item=$('presetItem').value.trim(),offer=$('presetOffer').value.trim();
    const paidRaw=$('presetPaid').value,costRaw=$('presetCost').value,paid=Number(paidRaw),deducted=Number(costRaw);
    const customOrderRaw=$('presetCustomOrder')?.value?.trim();
    const customOrderVal = customOrderRaw ? Math.max(1, parseInt(customOrderRaw, 10) || 0) : 0;

    if(!item)return setDialogError('presetDialog','اكتب اسم المنتج / الخدمة.','presetItem');
    if(!offer)return setDialogError('presetDialog','اكتب العرض.','presetOffer');
    if(!Number.isFinite(paid)||paid<0)return setDialogError('presetDialog','اكتب قيمة الداخل بشكل صحيح.','presetPaid');
    if(!Number.isFinite(deducted)||deducted<0)return setDialogError('presetDialog','اكتب قيمة المصروف بشكل صحيح.','presetCost');
    setDialogError('presetDialog','');

    const id=$('presetId').value,p=state.presets.find(x=>x.id===id);
    const data={item,offer,paid,deducted,updatedAt:nowIso()};
    if (customOrderVal > 0) {
      data.customOrder = customOrderVal;
    } else if (p && p.customOrder > 0) {
      data.customOrder = p.customOrder;
    }

    let saved;
    if(p){
      Object.assign(p,data);
      saved=p;
    } else {
      saved=normalizePreset({...data,id:uid('preset')});
      state.presets.push(saved);
    }

    let siblingsToSync = [saved];
    if (customOrderVal > 0) {
      const svcPresets = state.presets.filter(x => x.item === item && x.id !== saved.id).sort(comparePresets);
      const insertIdx = Math.min(Math.max(0, customOrderVal - 1), svcPresets.length);
      svcPresets.splice(insertIdx, 0, saved);
      svcPresets.forEach((x, idx) => {
        x.customOrder = idx + 1;
        x.updatedAt = nowIso();
      });
      siblingsToSync = svcPresets;
      state.settings.presetSortOrder = 'custom';
      if ($('presetSortOrderSelect')) $('presetSortOrderSelect').value = 'custom';
      if ($('cashierSort')) $('cashierSort').value = 'custom';
    }

    state.settings.serviceColors[item]=$('presetColor').value;
    audit(state,p?'تعديل عرض':'إضافة عرض','',`${item} — ${offer}`);
    await saveState('preset');
    _cloudSync(async()=>{
      await syncPresetBatch(siblingsToSync);
      await syncSettings(state.settings);
    });
    closeDialog('presetDialog');renderAll();toast('تم حفظ العرض.');
  }

  async function deletePreset(id){const p=state.presets.find(x=>x.id===id);if(!p)return;if(!confirm(`حذف العرض ${p.item} — ${p.offer}؟`))return;await createSafetySnapshot('before-delete-preset');state.presets=state.presets.filter(x=>x.id!==id);audit(state,'حذف عرض','',`${p.item} — ${p.offer}`);await saveState('delete-preset');_cloudSync(()=>syncDeletePreset(id));renderAll();toast('تم حذف العرض.');}

  function renderExpenses(){
    const fx=[...state.fixedExpenses].sort((a,b)=>a.startDate.localeCompare(b.startDate));
    $('fixedExpenseList').innerHTML=fx.length?fx.map(e=>`<div class="simple-item"><span class="simple-icon">↻</span><span class="simple-main"><b>${esc(e.name)}</b><span>${e.recurrence==='monthly'?'شهري':e.recurrence==='yearly'?'سنوي':'مرة واحدة'} · من ${dateLabel(e.startDate)}${e.note?` · ${esc(e.note)}`:''}</span></span><span><b class="simple-value">${fmt(e.amount)}</b><br><button class="mini-btn" data-fxedit="${e.id}">تعديل</button> <button class="mini-btn danger" data-fxdel="${e.id}">حذف</button></span></div>`).join(''):'<div class="empty-state">لا توجد مصاريف ثابتة.</div>';
    const vx=[...state.variableExpenses].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,30);
    $('variableExpenseList').innerHTML=vx.length?vx.map(e=>`<div class="simple-item"><span class="simple-icon">−</span><span class="simple-main"><b>${esc(e.name)}</b><span>${dateLabel(e.date)}${e.note?` · ${esc(e.note)}`:''}</span></span><span><b class="simple-value">${fmt(e.amount)}</b><br><button class="mini-btn" data-vxedit="${e.id}">تعديل</button> <button class="mini-btn danger" data-vxdel="${e.id}">حذف</button></span></div>`).join(''):'<div class="empty-state">لا توجد مصاريف يومية.</div>';
    $$('[data-fxedit]').forEach(b=>b.onclick=()=>openExpenseDialog('fixed',b.dataset.fxedit));$$('[data-vxedit]').forEach(b=>b.onclick=()=>openExpenseDialog('variable',b.dataset.vxedit));$$('[data-fxdel]').forEach(b=>b.onclick=()=>deleteExpense('fixed',b.dataset.fxdel));$$('[data-vxdel]').forEach(b=>b.onclick=()=>deleteExpense('variable',b.dataset.vxdel));
  }

  function openExpenseDialog(type,id=''){
    const arr=type==='fixed'?state.fixedExpenses:state.variableExpenses,e=arr.find(x=>x.id===id);
    $('expenseType').value=type;$('expenseId').value=e?.id||'';
    $('expenseDialogTitle').textContent=type==='fixed'?(e?'تعديل مصروف ثابت':'مصروف ثابت جديد'):(e?'تعديل مصروف يومي':'مصروف يومي جديد');
    $('expenseName').value=e?.name||'';$('expenseAmount').value=e?.amount??'';
    const earliestTx=state.transactions.map(t=>t.date).filter(Boolean).sort()[0];const defaultFixed=earliestTx?`${earliestTx.slice(0,7)}-01`:todayISO();
    $('expenseDate').value=(type==='fixed'?e?.startDate:e?.date)||(type==='fixed'?defaultFixed:todayISO());
    $('expenseRecurrence').value=e?.recurrence||'monthly';$('expenseNote').value=e?.note||'';
    $('recurrenceField').classList.toggle('hidden',type!=='fixed');
    setDialogError('expenseDialog','');$('expenseDialog').showModal();setTimeout(()=>$('expenseName').focus(),30);
  }

  async function saveExpense(e){
    e?.preventDefault?.();
    const type=$('expenseType').value,id=$('expenseId').value,name=$('expenseName').value.trim();
    const rawAmount=$('expenseAmount').value,amount=Number(rawAmount),date=$('expenseDate').value,note=$('expenseNote').value.trim();
    if(!name)return setDialogError('expenseDialog','اكتب اسم المصروف.','expenseName');
    if(!Number.isFinite(amount)||amount<=0)return setDialogError('expenseDialog','اكتب قيمة مصروف صحيحة أكبر من صفر.','expenseAmount');
    if(!date)return setDialogError('expenseDialog','اختار تاريخ المصروف.','expenseDate');
    setDialogError('expenseDialog','');
    try{
      const arr=type==='fixed'?state.fixedExpenses:state.variableExpenses,old=arr.find(x=>x.id===id);
      let saved;
      if(type==='fixed'){
        const data=normalizeFixedExpense({id:id||uid('fx'),name,amount,startDate:date,recurrence:$('expenseRecurrence').value,note,createdAt:old?.createdAt||nowIso()});
        if(old)Object.assign(old,data);else arr.push(data);
        saved=data;
        _cloudSync(()=>syncFixedExpense(saved));
      }else{
        const data=normalizeVariableExpense({id:id||uid('vx'),name,amount,date,note,createdAt:old?.createdAt||nowIso()});
        if(old)Object.assign(old,data);else arr.push(data);
        saved=data;
        _cloudSync(()=>syncVariableExpense(saved));
      }
      audit(state,old?'تعديل مصروف':'إضافة مصروف',date,{name,amount,type});
      await saveState('expense');closeDialog('expenseDialog');renderAll();toast('تم حفظ المصروف.');
    }catch(err){console.error(err);setDialogError('expenseDialog','حصل خطأ أثناء الحفظ. جرّب مرة تانية.');}
  }

  async function deleteExpense(type,id){
    const arr=type==='fixed'?state.fixedExpenses:state.variableExpenses,e=arr.find(x=>x.id===id);if(!e)return;
    if(!confirm(`حذف ${e.name}؟`))return;
    await createSafetySnapshot('before-delete-expense');
    if(type==='fixed'){ state.fixedExpenses=arr.filter(x=>x.id!==id); _cloudSync(()=>syncDeleteFixedExpense(id)); }
    else { state.variableExpenses=arr.filter(x=>x.id!==id); _cloudSync(()=>syncDeleteVariableExpense(id)); }
    audit(state,'حذف مصروف',type==='fixed'?e.startDate:e.date,{name:e.name,amount:e.amount,type});
    await saveState('delete-expense');renderAll();toast('تم حذف المصروف.');
  }

  // ============================================================
  // Account & Sync Tab & Local Migration
  // ============================================================

  function readRawDatabase(dbName) {
    // Avoid creating an empty database as a side effect of probing.
    const probe = new Promise((resolve) => {
      try {
        if (typeof indexedDB.databases !== 'function') { resolve(true); return; }
        indexedDB.databases().then(dbs => resolve(dbs.some(d => d.name === dbName))).catch(() => resolve(true));
      } catch { resolve(true); }
    });
    return probe.then(exists => {
      if (!exists) return null;
      return new Promise((resolve) => {
      try {
        const req = indexedDB.open(dbName, 1);
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const dbInstance = req.result;
          if (!dbInstance.objectStoreNames.contains(STORE)) {
            dbInstance.close();
            resolve(null);
            return;
          }
          try {
            const tx = dbInstance.transaction(STORE, 'readonly');
            const store = tx.objectStore(STORE);
            const getReq = store.get(STATE_KEY);
            getReq.onsuccess = () => {
              const res = getReq.result;
              if (res && ((res.transactions && res.transactions.length) || (res.presets && res.presets.length))) {
                dbInstance.close();
                resolve(res);
                return;
              }
              // If state is empty, check latest backup snapshot in this db
              const allReq = store.getAllKeys();
              allReq.onsuccess = () => {
                const bKeys = (allReq.result || []).filter(k => String(k).startsWith('backup:')).sort().reverse();
                if (bKeys.length > 0) {
                  const bReq = store.get(bKeys[0]);
                  bReq.onsuccess = () => {
                    dbInstance.close();
                    resolve(bReq.result?.state || res || null);
                  };
                  bReq.onerror = () => {
                    dbInstance.close();
                    resolve(res || null);
                  };
                } else {
                  dbInstance.close();
                  resolve(res || null);
                }
              };
              allReq.onerror = () => {
                dbInstance.close();
                resolve(res || null);
              };
            };
            getReq.onerror = () => {
              dbInstance.close();
              resolve(null);
            };
          } catch {
            dbInstance.close();
            resolve(null);
          }
        };
      } catch {
        resolve(null);
      }
      });
    });
  }

  async function migrateLocalDataToGoogle() {
    const user = getCurrentUser();
    if (!user) {
      toast('يرجى تسجيل الدخول بحساب Google أولاً لنقل البيانات إليه.', 'warn', 4000);
      showLoginScreen();
      return;
    }

    toast('جارٍ فحص البيانات المحلية السابقة على هذا الجهاز…', 'info', 2000);

    let localState = null;
    try {
      localState = await readRawDatabase('mox-v4-db');
      if (!localState || (!localState.transactions?.length && !localState.presets?.length)) {
        const v2 = await readRawDatabase('mox-v2-db');
        if (v2 && (v2.transactions?.length || v2.presets?.length)) {
          localState = v2;
        }
      }
    } catch(err) {
      console.warn('[MOX Migration] Read local db error:', err);
    }

    const localTxs = localState?.transactions || [];
    const localPresets = localState?.presets || [];
    const localFixed = localState?.fixedExpenses || [];
    const localVariable = localState?.variableExpenses || [];

    const totalLocalFound = localTxs.length + localPresets.length + localFixed.length + localVariable.length;

    if (totalLocalFound === 0) {
      // If no local db, check if current active state has items that can be synced
      const currentCount = (state.transactions?.length || 0) + (state.presets?.length || 0);
      if (currentCount > 0) {
        if (!confirm(`لم يتم العثور على قاعدة بيانات محلية منفصلة، ولكن لديك ${currentCount} عنصر مسجل في البرنامج حاليًا.\n\nهل تريد مزامنتها ورفعها بالكامل إلى حسابك (${user.email}) الآن؟`)) return;
        await forceSyncNow();
        return;
      }
      toast('لم يتم العثور على أي عمليات محلية غير متزامنة على هذا الجهاز. جميع بياناتك محدثة بالسحابة!', 'success', 5000);
      return;
    }

    const confirmed = confirm(
      `تم العثور على بيانات محلية على هذا الجهاز:\n` +
      `• ${localTxs.length} عملية مسجلة\n` +
      `• ${localPresets.length} عرض\n` +
      `• ${localFixed.length} مصروف ثابت\n` +
      `• ${localVariable.length} مصروف يومي\n\n` +
      `هل تريد نقل هذه البيانات ودمجها مع حسابك (${user.email}) ورفعها إلى السحابة فوراً؟`
    );
    if (!confirmed) return;

    toast('جارٍ نقل ودمج البيانات المحلية ورفعها إلى السحابة… برجاء الانتظار…', 'info', 4000);

    try {
      await createSafetySnapshot('before-local-migration');

      // Merge local records with current state
      state.transactions     = mergeTransactions(state.transactions || [], localTxs);
      state.presets          = mergePresets(state.presets || [], localPresets);
      state.fixedExpenses    = mergeTransactions(state.fixedExpenses || [], localFixed);
      state.variableExpenses = mergeTransactions(state.variableExpenses || [], localVariable);
      if (localState.settings) {
        state.settings = { ...localState.settings, ...state.settings };
      }

      // Save into active user's IndexedDB
      await saveState('migrated-from-local-device');

      // Upload merged state to Firestore cloud
      const { uploadFullState: upload } = await import('./cloud-sync.js?v=25');
      await upload(state, () => {});

      // Mark migration complete
      await markMigrated(user.uid, idbSet);

      renderAll();
      renderAccountTab();
      toast(`✓ تم بنجاح نقل ومزامنة ${localTxs.length} عملية و${localPresets.length} عرض إلى حساب Google الخاص بك!`, 'success', 7000);
    } catch(err) {
      console.error('[MOX Local Transfer Error]', err);
      if (err.code === 'permission-denied' || err.message?.includes('permission')) {
        toast('🔒 خطأ أذونات Firebase: يرجى تفعيل قواعد Firestore Rules في Firebase Console.', 'error', 7000);
      } else {
        toast(`حدث خطأ أثناء رفع البيانات: ${err.message || err}`, 'error', 6000);
      }
    }
  }

  function renderAccountTab() {
    const pane = $('settings-account');
    if (!pane) return;

    const user = getCurrentUser();
    const { status, pendingCount } = getSyncStatus();

    const statusLabel = {
      [SyncStatus.ONLINE]:  '🟢 متصل — السحابة محدثة بالكامل',
      [SyncStatus.SYNCING]: '🔄 جارٍ المزامنة السحابية…',
      [SyncStatus.PENDING]: `🟠 ${pendingCount} تغيير في انتظار المزامنة`,
      [SyncStatus.OFFLINE]: '🔴 بدون إنترنت (الوضع المحلي يعمل بكفاءة)',
      [SyncStatus.ERROR]:   '🔴 تعذر المزامنة السحابية',
    }[status] || '—';

    const photoHtml = user?.photoURL
      ? `<img src="${esc(user.photoURL)}" alt="${esc(user?.displayName||'')}" class="mox-user-avatar" referrerpolicy="no-referrer">`
      : `<span class="mox-user-avatar-placeholder">${(user?.displayName||'؟').slice(0,1)}</span>`;

    pane.innerHTML = `
      <article class="panel glass">
        <div class="panel-head">
          <div><span class="panel-kicker">Cloud & Data Control</span><h3>إدارة الحساب ومزامنة البيانات</h3></div>
        </div>

        ${!user ? `
          <div class="account-guest-banner">
            <div>
              <h4>أنت الآن في الوضع المحلي (بدون حساب)</h4>
              <p>بياناتك المالية محفوظة بأمان على هذا المتصفح. يمكنك تسجيل الدخول بحساب Google لحفظها سحابيًا والوصول إليها من هاتفك أو أي جهاز آخر في أي وقت.</p>
            </div>
            <button id="accountLoginBtn" class="btn btn-primary" type="button">تسجيل الدخول بحساب Google ☁️</button>
          </div>
        ` : `
          <div class="account-profile-row">
            ${photoHtml}
            <div>
              <b>${esc(user.displayName||'مستخدم')}</b>
              <small>${esc(user.email||'')}</small>
            </div>
          </div>
          <div class="account-sync-status">
            <span>${statusLabel}</span>
            ${pendingCount ? `<small>${pendingCount} في الانتظار</small>` : ''}
          </div>
        `}

        <div class="data-actions">
          ${user ? `
            <!-- زر نقل البيانات المحلية من الجهاز إلى حساب جوجل -->
            <button id="accountMigrateLocalBtn" class="action-card card-highlight" type="button">
              <div class="action-card-head">
                <div class="action-card-icon icon-migrate">📲</div>
                <span class="action-card-badge highlight">🌟 ترحيل سحابي</span>
              </div>
              <div class="action-card-body">
                <b>نقل بيانات الجهاز إلى Google</b>
                <small>استيراد ودمج كل العمليات والعروض المحفوظة سابقًا على هذا الجهاز ورفعها للسحابة</small>
              </div>
            </button>

            <!-- زر مزامنة الآن -->
            <button id="accountSyncNowBtn" class="action-card" type="button">
              <div class="action-card-head">
                <div class="action-card-icon icon-sync">🔄</div>
                <span class="action-card-badge primary">سحابي</span>
              </div>
              <div class="action-card-body">
                <b>مزامنة سحابية الآن</b>
                <small>رفع وتحديث كافة البيانات المحلية مع السحابة فوراً</small>
              </div>
            </button>
          ` : `
            <button id="accountLoginCardBtn" class="action-card card-highlight" type="button">
              <div class="action-card-head">
                <div class="action-card-icon icon-migrate">☁️</div>
                <span class="action-card-badge highlight">مزامنة سحابية</span>
              </div>
              <div class="action-card-body">
                <b>تسجيل الدخول بحساب Google</b>
                <small>تفعيل الحفظ السحابي والمزامنة عبر جميع أجهزتك</small>
              </div>
            </button>
          `}

          <!-- زر تنزيل نسخة احتياطية -->
          <button id="accountBackupBtn" class="action-card" type="button">
            <div class="action-card-head">
              <div class="action-card-icon icon-backup">📥</div>
              <span class="action-card-badge success">آمن</span>
            </div>
            <div class="action-card-body">
              <b>تنزيل نسخة احتياطية</b>
              <small>تصدير ملف JSON كامل ومستقل بدون نسخ متداخلة</small>
            </div>
          </button>

          <!-- زر استرجاع نسخة -->
          <button id="accountRestoreBtn" class="action-card" type="button">
            <div class="action-card-head">
              <div class="action-card-icon icon-restore">📤</div>
            </div>
            <div class="action-card-body">
              <b>استرجاع نسخة احتياطية</b>
              <small>استيراد ملف JSON مع لقطة أمان تلقائية قبل الاستبدال</small>
            </div>
          </button>

          <!-- زر آخر نسخة أمان -->
          <button id="accountSafetyRestoreBtn" class="action-card" type="button">
            <div class="action-card-head">
              <div class="action-card-icon icon-safety">🛡️</div>
            </div>
            <div class="action-card-body">
              <b>آخر نسخة أمان</b>
              <small>استرجاع فوري وسريع لآخر لقطة أمان في حالة أي خطأ</small>
            </div>
          </button>

          <!-- زر مسح العمليات -->
          <button id="accountClearDataBtn" class="action-card danger" type="button">
            <div class="action-card-head">
              <div class="action-card-icon icon-danger">🗑️</div>
            </div>
            <div class="action-card-body">
              <b>مسح العمليات</b>
              <small>يتطلب تأكيد كتابي صريح لمنع أي مسح بالخطأ</small>
            </div>
          </button>

          ${user ? `
            <!-- زر تسجيل الخروج -->
            <button id="accountLogoutBtn" class="action-card" type="button">
              <div class="action-card-head">
                <div class="action-card-icon icon-logout">🚪</div>
              </div>
              <div class="action-card-body">
                <b>تسجيل الخروج</b>
                <small>العودة للوضع المحلي الآمن (${esc(user.email||'')})</small>
              </div>
            </button>
          ` : ''}
        </div>

        <input id="accountRestoreFile" type="file" accept="application/json" hidden>
        <div id="accountStorageInfo" class="storage-info"></div>
      </article>
    `;

    // Strictly scope all listeners to `pane` to avoid ANY global ID collisions
    const bindClick = (sel, fn) => {
      const el = pane.querySelector(sel);
      if (el) el.onclick = fn;
    };

    bindClick('#accountLoginBtn', () => showLoginScreen());
    bindClick('#accountLoginCardBtn', () => showLoginScreen());
    bindClick('#accountMigrateLocalBtn', migrateLocalDataToGoogle);
    bindClick('#accountSyncNowBtn', forceSyncNow);
    bindClick('#accountBackupBtn', downloadBackup);

    const restoreBtn = pane.querySelector('#accountRestoreBtn');
    const restoreFileInput = pane.querySelector('#accountRestoreFile');
    if (restoreBtn && restoreFileInput) {
      restoreBtn.onclick = () => restoreFileInput.click();
      restoreFileInput.onchange = e => {
        if (e.target.files && e.target.files[0]) {
          restoreBackup(e.target.files[0]);
        }
        e.target.value = '';
      };
    }

    bindClick('#accountSafetyRestoreBtn', restoreLatestSafety);
    bindClick('#accountClearDataBtn', clearTransactions);
    bindClick('#accountLogoutBtn', handleLogout);

    renderStorageInfo();
  }

  async function forceSyncNow() {
    const user = getCurrentUser();
    if (!user) {
      toast('يرجى تسجيل الدخول بحساب Google أولاً.','warn');
      showLoginScreen();
      return;
    }
    toast('جارٍ رفع وتحديث البيانات مع السحابة…','info',2000);
    try {
      await initCloudSync(user.uid);
      const { uploadFullState: upload } = await import('./cloud-sync.js?v=25');
      await upload(state, () => {});
      renderAccountTab();
      renderSyncStatus();
      toast('✓ تمت المزامنة السحابية بنجاح! جميع بياناتك محدثة.', 'success', 4000);
    } catch(e) {
      console.error('[MOX Sync Error]', e);
      if (e.code === 'permission-denied' || e.message?.includes('permission')) {
        toast('🔒 خطأ أذونات Firebase: يرجى تفعيل قواعد Firestore Rules في Firebase Console.', 'error', 7000);
      } else if (e.code === 'unavailable' || e.message?.includes('network')) {
        toast('🌐 تعذر الاتصال بالسحابة: تحقق من اتصال الإنترنت وحاول مجددًا.', 'error', 5000);
      } else {
        toast(`تعذر إتمام المزامنة السحابية: ${e.message || e}`, 'error', 6000);
      }
    }
  }

  // ============================================================
  // Backup / Restore
  // ============================================================
  async function downloadBackup(){
    const user=getCurrentUser();
    const backup={app:APP_NAME,format:'mox-v4-cloud-backup',version:3,exportedAt:nowIso(),uid:user?.uid||'local',email:user?.email||'',state:cleanBackupState()};
    downloadBlob(new Blob([JSON.stringify(backup,null,2)],{type:'application/json'}),`MOX-V4-backup-${todayISO()}.json`);
    toast('تم تنزيل النسخة الاحتياطية.');
  }

  async function restoreBackup(file){
    try{
      const text=await file.text(),b=JSON.parse(text),raw=b?.state||b;
      const valid=raw&&typeof raw==='object'&&(Array.isArray(raw.transactions)||Array.isArray(raw.rows))&&Array.isArray(raw.presets);
      if(!valid)throw new Error('invalid-backup-structure');
      const incoming=sanitizeState(raw);
      const user=getCurrentUser();

      // Security: warn if backup belongs to a different user.
      if(b.uid && user?.uid && b.uid !== user.uid && b.uid !== 'local'){
        if(!confirm(`تحذير: هذه النسخة الاحتياطية مصدرها حساب مختلف.\n\nالنسخة: ${b.email||b.uid}\nالحالي: ${user.email||user.uid}\n\nهل تريد المتابعة على مسؤوليتك؟`))return;
      }

      if(!confirm(`استرجاع النسخة سيستبدل البيانات الحالية.\n\nالنسخة تحتوي على ${incoming.transactions.length} عملية و${incoming.presets.length} عرض. متابعة؟`))return;
      await createSafetySnapshot('before-file-restore');
      state=incoming;
      await saveState('restore-file');
      // Sync restored data to cloud.
      _cloudSync(async()=>{
        const { uploadFullState: upload } = await import('./cloud-sync.js?v=25');
        await upload(state,()=>{});
      });
      renderAll();
      toast('تم استرجاع النسخة وجارٍ مزامنتها مع السحابة.');
    }catch(e){console.error(e);toast('ملف النسخة غير صالح أو لا يخص MOX-V4.','error');}
  }

  async function clearTransactions(){
    if(!state.transactions.length)return toast('لا توجد عمليات لمسحها.','error');
    const word=prompt('للتأكيد اكتب: مسح');if(word!=='مسح')return;
    await createSafetySnapshot('before-clear-transactions');
    state.transactions=[];
    audit(state,'مسح كل العمليات','','');
    await saveState('clear-transactions');
    _cloudSync(async()=>{
      await syncClearAllTransactions();
      const { uploadFullState: upload } = await import('./cloud-sync.js?v=25');
      await upload(state,()=>{});
    });
    renderAll();toast('تم مسح العمليات ويمكن الرجوع لنسخة الأمان.');
  }

  async function renderStorageInfo(){
    const targets = [$('storageInfo'), $('dataStorageInfo'), $('accountStorageInfo')].filter(Boolean);
    if (!targets.length) return;
    const estimate=await navigator.storage?.estimate?.();
    const size=new Blob([JSON.stringify(cleanBackupState())]).size;
    const unclassifiedCount=getUnclassifiedTransactions().length;
    const text = `حجم بيانات MOX-V4 التقريبي: ${(size/1024).toFixed(1)} KB${estimate?.quota?` · مساحة المتصفح المتاحة ${(estimate.quota/1024/1024).toFixed(0)} MB`:''} · العمليات ${state.transactions.length} · العروض ${state.presets.length}${unclassifiedCount?` · تحتاج مراجعة ${unclassifiedCount}`:''}`;
    targets.forEach(el => el.textContent = text);
  }

  // ============================================================
  // Cloud Sync Helper — offline-deferred operation queue
  // ============================================================

  const _pendingSyncOps = [];
  let _flushingSyncOps = false;

  function _queueSyncOp(fn) {
    _pendingSyncOps.push(fn);
    setPendingCount(_pendingSyncOps.length);
  }

  /**
   * Run a cloud sync operation non-blockingly.
   * When offline (or on transient failure) the operation is queued and
   * retried automatically as soon as connectivity returns.
   */
  function _cloudSync(fn, { useFirestoreCache = false } = {}) {
    const user = getCurrentUser();
    if (!user) return;
    if (!navigator.onLine && !useFirestoreCache) { _queueSyncOp(fn); return; }
    fn().catch(err => {
      if (getCurrentUser()?.uid !== user.uid) return;
      if (err?.code === 'permission-denied') {
        console.warn('[MOX Sync] dropped (permission denied):', err?.message || err);
        return;
      }
      console.warn('[MOX Sync] deferred, will retry when online:', err?.message || err);
      _queueSyncOp(fn);
    });
  }

  async function flushPendingSyncOps() {
    if (_flushingSyncOps || !navigator.onLine || !getCurrentUser()) return;
    _flushingSyncOps = true;
    try {
      while (_pendingSyncOps.length) {
        const op = _pendingSyncOps[0];
        try {
          await op();
          _pendingSyncOps.shift();
          setPendingCount(_pendingSyncOps.length);
        } catch (err) {
          if (err?.code === 'permission-denied') {
            _pendingSyncOps.shift(); // never retry a hard permission failure
            continue;
          }
          break; // still failing — keep the queue for the next trigger
        }
      }
    } finally {
      _flushingSyncOps = false;
      if (!_pendingSyncOps.length) setPendingCount(0);
    }
  }

  // ============================================================
  // Logout
  // ============================================================
  async function handleLogout() {
    if (!confirm('تسجيل الخروج من MOX-V4؟\n\nبياناتك في السحابة لن تُحذف.')) return;
    try {
      stopCloudSync();
      _pendingSyncOps.length = 0;
      setPendingCount(0);
      await signOutUser();
      // Clear in-memory state to prevent data bleed.
      state = emptyState();
      db   = null;
      // Start again in local guest mode seamlessly!
      await startApp(null);
      showLoginScreen(() => {
        toast('أنت الآن في الوضع المحلي. جميع بياناتك محفوظة على جهازك.');
      });
      toast('تم تسجيل الخروج بنجاح.');
    } catch(e) {
      console.error('[MOX Logout]', e);
      toast('تعذر تسجيل الخروج. حاول مرة أخرى.','error');
    }
  }

  // ============================================================
  // Render All
  // ============================================================
  function renderAll(){
    renderToday();
    renderAdd();
    renderHistory();
    renderReports();
    renderSettings();
    updateMobileHeader();
  }

  // ============================================================
  // Event Binding
  // ============================================================
  let _eventsBound = false;
  function bindEvents(){
    if (_eventsBound) return;
    _eventsBound = true;

    $$('.nav-item, .mobile-nav button[data-view]').forEach(b=>b.onclick=()=>b.dataset.view==='add'?openCashier():goView(b.dataset.view));
    $$('[data-go]').forEach(b=>b.onclick=()=>{if(b.dataset.go==='add')return openCashier();goView(b.dataset.go);if(b.dataset.settingsTab)setSettingsTab(b.dataset.settingsTab)});
    $('globalAddBtn').onclick=()=>openCashier();
    $$('[data-dialog-close]').forEach(b=>b.onclick=()=>closeDialog(b.dataset.dialogClose));
    $('quickPresetSearch').oninput=renderPresetSearch;$('quickPresetSearch').onfocus=renderPresetSearch;
    document.addEventListener('click',e=>{
      if(!e.target.closest('.cashier-search'))$('presetDropdown').classList.add('hidden');
    });
    $('quickPresetSearch').onkeydown = event => {
      if (event.key === 'Escape') $('presetDropdown').classList.add('hidden');
      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !$('presetDropdown').classList.contains('hidden')) {
        const option = $('presetDropdown').querySelector('[data-id]');
        if (option && $('presetDropdown').querySelectorAll('[data-id]').length === 1) option.click();
      }
    };
    $('saveQuickTransaction').onclick=saveQuickTransaction;
    $('clearQuickCart').onclick=()=>{ if(quickCartSaving||!quickCart.length)return;if(!confirm('تفريغ كل العروض من السلة؟ العمليات المحفوظة في السجل لن تتأثر.'))return;quickCart=[];renderQuickCart();syncOfferCartCounts(); };
    $('quickCart').onclick=e=>{ const button=e.target.closest('button[data-cart-action]');if(!button)return;const id=button.closest('[data-cart-id]').dataset.cartId;if(button.dataset.cartAction==='remove')removeCartItem(id);else changeCartQty(id,button.dataset.cartAction==='plus'?1:-1); };
    $('quickCart').oninput=e=>{ if(quickCartSaving||e.target.dataset.cartAction!=='price')return;const row=quickCart.find(r=>r.id===e.target.closest('[data-cart-id]').dataset.cartId);if(!row)return;row.paid=e.target.valueAsNumber;e.target.closest('[data-cart-id]').querySelector('.cart-line-total b').textContent=fmt(row.paid*row.quantity);updateCartSummary(); };
    document.addEventListener('keydown',e=>{
      if(e.key!=='Enter'||!(e.ctrlKey||e.metaKey)||e.repeat||!$('view-add').classList.contains('active')||document.querySelector('dialog[open]'))return;
      e.preventDefault();
      if (matchMedia('(max-width: 900px)').matches) {
        if (mobileInputTab === 'cart') saveMobileCart();
        if (mobileInputTab === 'manual') $('mobManualForm').requestSubmit();
        if (mobileInputTab === 'amount') $('mobSaveAmountOnlyBtn').click();
        return;
      }
      if(cashierTab==='cart') saveQuickTransaction();
      if(cashierTab==='manual') $('manualForm').requestSubmit();
      if(cashierTab==='amount') $('cashierAmountForm').requestSubmit();
    });
    bindManualEntry();
    bindManualEntry('mobManual');
    bindCashierControls();
    $('pasteWalletBtn').onclick=async()=>{try{$('walletMessages').value=await navigator.clipboard.readText();analyzeWallet()}catch{toast('المتصفح منع القراءة التلقائية. الصق يدويًا داخل المربع.','error')}};
    $('analyzeWalletBtn').onclick=()=>analyzeWallet();$('importWalletRowsBtn').onclick=importWalletRows;
    bindHistoryControls();
    $('reportFrom').onchange=renderReports;$('reportTo').onchange=renderReports;$('exportExcelBtn').onclick=()=>exportExcel();
    $$('.settings-tab').forEach(b=>b.onclick=()=>setSettingsTab(b.dataset.tab));
    $('newPresetBtn').onclick=()=>openPresetDialog();$('presetManageSearch').oninput=renderPresetManager;$('presetServiceFilter').onchange=renderPresetManager;$('presetForm').onsubmit=savePreset;
    const sortSelect = $('presetSortOrderSelect');
    if (sortSelect) {
      sortSelect.onchange = () => {
        setPresetSortOrder(sortSelect.value);
        toast(`تم ضبط ترتيب العروض: ${sortSelect.options[sortSelect.selectedIndex]?.text || ''}`, 'info');
      };
    }
    $('newFixedExpenseBtn').onclick=()=>openExpenseDialog('fixed');$('newVariableExpenseBtn').onclick=()=>openExpenseDialog('variable');$('expenseForm').onsubmit=saveExpense;
    // Settings -> Data tab action buttons
    if ($('dataBackupBtn')) $('dataBackupBtn').onclick = downloadBackup;
    if ($('dataRestoreBtn') && $('dataRestoreFile')) {
      $('dataRestoreBtn').onclick = () => $('dataRestoreFile').click();
      $('dataRestoreFile').onchange = e => {
        if (e.target.files && e.target.files[0]) {
          restoreBackup(e.target.files[0]);
        }
        e.target.value = '';
      };
    }
    if ($('dataSafetyRestoreBtn')) $('dataSafetyRestoreBtn').onclick = restoreLatestSafety;
    if ($('dataClearDataBtn')) $('dataClearDataBtn').onclick = clearTransactions;

    // Legacy data tab buttons (renderAccountTab also re-binds them).
    $$('[data-action="backup"]').forEach(b=>b.onclick=downloadBackup);
    $$('[data-action="wallet-import"]').forEach(b=>b.onclick=()=>openCashier('wallet'));

    // Initialize flagship mobile event listeners
    bindShellEvents();
    bindMobileWorkspace();
  }

  function bindCashierControls() {
    const tabs = $$('[data-cashier-tab]');
    for (const tab of tabs) tab.onclick = () => setCashierTab(tab.dataset.cashierTab, true);
    document.querySelector('.workspace-tabs').addEventListener('keydown', event => {
      const index = tabs.indexOf(event.target);
      if (index < 0) return;
      const directions = { ArrowLeft: 1, ArrowRight: -1 };
      if (!(event.key in directions) && !['Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + directions[event.key] + tabs.length) % tabs.length;
      setCashierTab(tabs[next].dataset.cashierTab, true);
    });
    $$('[data-cashier-open]').forEach(button => { button.onclick = () => openCashier(button.dataset.cashierOpen); });
    $('dashboardExpenseBtn').onclick = () => openExpenseDialog('variable');
    $('cashierShowCart').onclick = showCashierCart;
    $('cashierFloatReview').onclick = showCashierCart;
    $('cashierFloatSave').onclick = saveQuickTransaction;
    $('cashierAmountForm').onsubmit = saveAmountOnly;
    const chips = $('cashierServiceChips');
    chips.onclick = event => {
      const button = event.target.closest('[data-service]');
      if (!button || quickCartSaving) return;
      state.settings.quickPresetServiceFilter = button.dataset.service;
      saveState('quick-service-filter').catch(() => {});
      renderRecentPresets();
    };
    bindServiceRail('cashierServiceChips', 'cashierServiceStart', 'cashierServiceEnd');
    $('cashierSort').onchange = () => setPresetSortOrder($('cashierSort').value);
    $('bulkPresetModeBtn').onclick = () => toggleBulkPresetMode();
    $('cashierFavoriteFilter').onclick = () => {
      cashierFavoritesOnly = !cashierFavoritesOnly;
      renderRecentPresets();
    };
    $('recentPresets').onclick = event => {
      const favorite = event.target.closest('[data-favorite-preset]');
      if (favorite) return toggleCashierFavorite(favorite.dataset.favoritePreset);
      const offer = event.target.closest('[data-preset-id]');
      if (!offer) return;
      if (bulkPresetMode) toggleBulkPreset(offer.dataset.presetId);
      else addToQuickCart(offer.dataset.presetId);
    };
  }

  function bindHistoryControls(){
    const refresh = () => { historyPage=1;renderHistory(); };
    $('historySearch').oninput=refresh;
    for (const id of ['historyFrom','historyTo','historyService','historyClassification','showArchived']) {
      $(id).onchange=()=>{
        if(id==='historyFrom'||id==='historyTo')markHistoryRange('custom');
        refresh();
      };
    }
    $$('.history-ranges [data-range]').forEach(button=>button.onclick=()=>setHistoryRange(button.dataset.range));
    $('historyResetFilters').onclick=()=>{
      for(const id of ['historySearch','historyService','historyClassification'])$(id).value='';
      $('showArchived').checked=false;
      setHistoryRange('all');
    };
    $$('#historyTable th[data-sort]').forEach(th=>th.onclick=()=>{
      historySort={key:th.dataset.sort,dir:historySort.key===th.dataset.sort&&historySort.dir==='desc'?'asc':'desc'};
      refresh();
    });
    $('historySortSelect').onchange=()=>{
      const [key,dir]=$('historySortSelect').value.split(':');
      historySort={key,dir};
      refresh();
    };
    $('historyExportBtn').onclick=()=>{
      const rows=historySelected.size?state.transactions.filter(row=>historySelected.has(row.id)):historyFiltered();
      exportExcel($('historyFrom').value,$('historyTo').value,rows.filter(row=>row.classificationStatus!=='unclassified'));
    };
    $('editTransactionForm').onsubmit=saveEditTransaction;
    $('editTransactionForm').oninput=updateEditSummary;
    const shortcutDate = value => value==='yesterday'?localDateISO(addDays(new Date(),-1)):todayISO();
    $$('[data-edit-date]').forEach(button=>button.onclick=()=>{ $('editTxDate').value=shortcutDate(button.dataset.editDate); });
    $$('[data-move-date]').forEach(button=>button.onclick=()=>{ if(!historyBulkSaving)$('historyBulkDate').value=shortcutDate(button.dataset.moveDate); });
    $('historySelectModeBtn').onclick=()=>setHistorySelectionMode();
    const visibleIds=()=>$$('#historyBody [data-history-id]').map(row=>row.dataset.historyId);
    $('historySelectVisibleBtn').onclick=()=>setHistorySelection(visibleIds(),true);
    $('historySelectPageCheckbox').onchange=event=>setHistorySelection(visibleIds(),event.target.checked);
    $('historySelectFilteredBtn').onclick=()=>setHistorySelection(historyFiltered().map(row=>row.id));
    $('historySelectAllBtn').onclick=()=>setHistorySelection(state.transactions.filter(row=>$('showArchived').checked||!row.archived).map(row=>row.id));
    $('historyClearSelectionBtn').onclick=()=>{ if(!historyBulkSaving){historySelected.clear();renderHistory();} };
    $('historyApplyDateBtn').onclick=()=>applyBulkHistoryDate();
    $('historySelectionJump').onclick=()=>$('historyBulkBar').scrollIntoView({block:'start'});
    new IntersectionObserver(([entry])=>{
      $('historySelectionJump').classList.toggle('visible', !entry.isIntersecting);
    }, { threshold: .35 }).observe($('historyBulkBar'));
    $('historyBody').onchange=event=>{
      const box=event.target.closest('[data-history-select]');
      if(!box)return;
      const id=box.dataset.historySelect;
      setHistorySelection([id],box.checked);
      $$('#historyBody [data-history-select]').find(input=>input.dataset.historySelect===id)?.focus({preventScroll:true});
    };
    $('historyBody').onclick=event=>{
      const row=event.target.closest('[data-history-id]');
      if(!row||event.target.closest('input')||historyBulkSaving||!window.getSelection().isCollapsed)return;
      const id=row.dataset.historyId;
      if(event.target.closest('[data-edit]'))return openEditTransaction(id);
      if(event.target.closest('[data-classify]'))return openClassifyDialog(id);
      if(event.target.closest('[data-details]'))return openTransactionDetails(id);
      if(historySelectionMode)setHistorySelection([id],!historySelected.has(id));
      else openTransactionDetails(id);
    };
    $('recentTransactions').onclick=event=>{
      const action=event.target.closest('[data-details]');
      if(action)openTransactionDetails(action.dataset.details);
    };
  }

  // ============================================================
  // Flagship Mobile-Only Engine
  // ============================================================

  function triggerHaptic(duration = 10) {
    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      try { navigator.vibrate(duration); } catch (_) {}
    }
  }

  function openMobileSheet(sheetId) {
    const sheet = $(sheetId);
    if (!sheet) return;
    triggerHaptic(12);
    sheet.classList.remove('hidden');
    document.body.classList.add('mob-sheet-open');
    if (sheetId === 'sheetAccount') updateMobileAccountSheet();
    if (sheetId === 'sheetMobileCart') renderMobileCartList();
    if (sheetId === 'sheetHistoryFilter') populateMobileFilterServices();
  }

  function closeMobileSheet(sheetId) {
    const sheet = $(sheetId);
    if (!sheet) return;
    sheet.classList.add('hidden');
    if (!document.querySelector('.mob-sheet-backdrop:not(.hidden)')) {
      document.body.classList.remove('mob-sheet-open');
    }
  }

  function closeAllMobileSheets() {
    $$('.mob-sheet-backdrop').forEach(s => s.classList.add('hidden'));
    document.body.classList.remove('mob-sheet-open');
  }

  function updateMobileHeader() {
    const user = getCurrentUser();
    const avatarImg = $('mobileHeaderAvatarImg');
    const avatarFallback = $('mobileHeaderAvatarFallback');
    const syncBtn = $('mobileHeaderSyncBtn');
    const syncDot = $('mobHeaderSyncDot');

    if (user && user.photoURL) {
      if (avatarImg) {
        avatarImg.src = user.photoURL;
        avatarImg.classList.remove('hidden');
      }
      if (avatarFallback) avatarFallback.classList.add('hidden');
    } else {
      if (avatarImg) avatarImg.classList.add('hidden');
      if (avatarFallback) avatarFallback.classList.remove('hidden');
    }

    if (syncBtn && syncDot) {
      const { status, pendingCount } = getSyncStatus();
      syncDot.className = 'mob-sync-dot';
      if (!user) {
        syncDot.classList.add('guest');
        syncBtn.setAttribute('title', 'الوضع المحلي — انقر لفتح الحساب');
      } else if (!navigator.onLine || status === SyncStatus.OFFLINE) {
        syncDot.classList.add('offline');
        syncBtn.setAttribute('title', 'بدون اتصال بالإنترنت');
      } else if (status === SyncStatus.SYNCING) {
        syncDot.classList.add('syncing');
        syncBtn.setAttribute('title', 'جارٍ المزامنة…');
      } else if (status === SyncStatus.PENDING || pendingCount > 0) {
        syncDot.classList.add('pending');
        syncBtn.setAttribute('title', `${pendingCount} تغيير بانتظار المزامنة`);
      } else if (status === SyncStatus.ERROR) {
        syncDot.classList.add('error');
        syncBtn.setAttribute('title', 'تعذر المزامنة');
      } else {
        syncDot.classList.add('online');
        syncBtn.setAttribute('title', 'متصل بالسحابة');
      }
    }
  }

  function updateMobileAccountSheet() {
    const user = getCurrentUser();
    const avatar = $('sheetAccountAvatar');
    const fallback = $('sheetAccountAvatarFallback');
    const nameEl = $('sheetAccountName');
    const emailEl = $('sheetAccountEmail');
    const syncDot = $('sheetSyncDot');
    const syncTitle = $('sheetSyncTitle');
    const syncSubtitle = $('sheetSyncSubtitle');
    const loginGoogleBtn = $('sheetLoginGoogleBtn');
    const logoutBtn = $('sheetLogoutBtn');

    if (user) {
      if (user.photoURL && avatar) {
        avatar.src = user.photoURL;
        avatar.classList.remove('hidden');
        if (fallback) fallback.classList.add('hidden');
      } else {
        if (avatar) avatar.classList.add('hidden');
        if (fallback) fallback.classList.remove('hidden');
      }
      if (nameEl) nameEl.textContent = user.displayName || 'مستخدم MOX';
      if (emailEl) emailEl.textContent = user.email || '';
      if (loginGoogleBtn) loginGoogleBtn.classList.add('hidden');
      if (logoutBtn) logoutBtn.classList.remove('hidden');
    } else {
      if (avatar) avatar.classList.add('hidden');
      if (fallback) fallback.classList.remove('hidden');
      if (nameEl) nameEl.textContent = 'مستخدم محلي (Guest)';
      if (emailEl) emailEl.textContent = 'بياناتك محفوظة محليًا على هذا الهاتف فقط';
      if (loginGoogleBtn) loginGoogleBtn.classList.remove('hidden');
      if (logoutBtn) logoutBtn.classList.add('hidden');
    }

    const { status, pendingCount } = getSyncStatus();
    if (syncDot && syncTitle && syncSubtitle) {
      syncDot.className = 'mob-sync-indicator-dot';
      if (!user) {
        syncDot.classList.add('guest');
        syncTitle.textContent = 'الوضع المحلي';
        syncSubtitle.textContent = 'سجل الدخول بحساب Google لتفعيل المزامنة';
      } else if (!navigator.onLine || status === SyncStatus.OFFLINE) {
        syncDot.classList.add('offline');
        syncTitle.textContent = 'غير متصل بالإنترنت';
        syncSubtitle.textContent = 'سيتم رفع التعديلات فور عودة الاتصال';
      } else if (status === SyncStatus.SYNCING) {
        syncDot.classList.add('syncing');
        syncTitle.textContent = 'جارٍ المزامنة السحابية…';
        syncSubtitle.textContent = 'جلب وتحديث أحدث البيانات';
      } else if (status === SyncStatus.PENDING || pendingCount > 0) {
        syncDot.classList.add('pending');
        syncTitle.textContent = 'تغييرات بانتظار المزامنة';
        syncSubtitle.textContent = `${pendingCount} تغيير سيتم رفعه تلقائيًا`;
      } else if (status === SyncStatus.ERROR) {
        syncDot.classList.add('error');
        syncTitle.textContent = 'تعذر المزامنة السحابية';
        syncSubtitle.textContent = 'تحقق من اتصالك واضغط مزامنة مجددًا';
      } else {
        syncDot.classList.add('online');
        syncTitle.textContent = 'المزامنة السحابية نشطة';
        syncSubtitle.textContent = 'متصل بـ Firestore ومحدث بالكامل';
      }
    }
  }

  // ============================================================
  // Mobile Cashier & Input Suite State & Methods
  // ============================================================
  let mobileInputTab = 'cart';
  let mobileCartService = null;
  let mobileCartBulkMode = false;
  const mobileCartBulkSelection = new Set();

  function setMobileInputTab(tab) {
    mobileInputTab = tab;
    for (const button of $$('[data-mob-input-tab]')) {
      const active = button.dataset.mobInputTab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      $(button.getAttribute('aria-controls')).classList.toggle('hidden', !active);
    }
    if (tab === 'cart') requestAnimationFrame(() => renderMobileCashier());
    updateCartSummary();
  }

  async function saveMobileCart() {
    if (quickCartSaving || manualSaving || amountSaving || historyBulkSaving || !quickCart.length) return;
    const date = $('mobCartBatchDate'), note = $('mobCartBatchNote');
    if ($('sheetMobileCart').classList.contains('hidden')) {
      renderMobileCartList();
      if (!date.checkValidity() || $$('#mobCartItemsList input').some(input => !input.checkValidity())) {
        openMobileSheet('sheetMobileCart');
      }
    }
    if (!date.reportValidity()) return;
    for (const input of $$('#mobCartItemsList input')) if (!input.reportValidity()) return;
    if (await saveCartBatch(date.value, note.value.trim())) {
      note.value = '';
      $('mobCartPresetSearch').value = '';
      $('mobCartPresetSearch').oninput();
      closeMobileSheet('sheetMobileCart');
      renderMobileCashier();
    }
  }

  const mobileSelectableTransactions = () => state.transactions.filter(row => $('mobFilterArchived').checked || !row.archived);

  function renderMobileHistoryBulkBar(filtered) {
    const count = historySelected.size;
    const allCount = mobileSelectableTransactions().length;
    const toggle = $('mobHistorySelectBtn');
    toggle.textContent = historySelectionMode ? 'إنهاء التحديد' : '☑ تحديد';
    toggle.setAttribute('aria-pressed', String(historySelectionMode));
    toggle.disabled = historyBulkSaving;
    $('mobHistoryBulkBar').classList.toggle('hidden', !historySelectionMode);
    $('mobTxList').classList.toggle('selecting', historySelectionMode);
    $('mobHistoryBulkCount').textContent = `${count} عملية محددة`;
    $('mobHistorySelectFilteredBtn').textContent = `تحديد نتائج الفلتر (${filtered.length})`;
    $('mobHistorySelectAllBtn').textContent = `تحديد كل السجل (${allCount})`;
    $('mobHistorySelectFilteredBtn').disabled = historyBulkSaving || !filtered.length;
    $('mobHistorySelectAllBtn').disabled = historyBulkSaving || !allCount;
    $('mobHistoryClearBtn').disabled = historyBulkSaving || !count;
    const date = $('mobHistoryBulkDate');
    date.value ||= todayISO();
    date.disabled = historyBulkSaving;
    $('mobHistoryApplyDateBtn').textContent = historyBulkSaving ? 'جارٍ تغيير التاريخ…' : 'نقل للتاريخ';
    $('mobHistoryApplyDateBtn').disabled = historyBulkSaving || !count;
  }

  function resetMobileWorkspace() {
    closeAllMobileSheets();
    mobileCartService = null;
    mobileCartBulkMode = false;
    mobileCartBulkSelection.clear();
    mobileHistorySearch = '';
    mobileReviewOnly = false;
    mobileHistoryLimit = 100;
    for (const id of ['mobCartPresetSearch', 'mobCartBatchDate', 'mobCartBatchNote', 'mobAmountOnlyInput', 'mobAmountOnlyNote', 'mobWalletMessages', 'mobHistorySearch', 'mobFilterFrom', 'mobFilterTo', 'mobFilterService', 'mobHistoryBulkDate']) $(id).value = '';
    $('mobFilterArchived').checked = false;
    $('mobCartSearchClear').classList.add('hidden');
    $('mobCartPresetDropdown').classList.add('hidden');
    $('mobHistorySearchClear').classList.add('hidden');
    setMobileHistoryRange('today');
  }

  function bindMobileWorkspace() {
    for (const button of $$('[data-mob-input-tab]')) button.onclick = () => setMobileInputTab(button.dataset.mobInputTab);
    $$('[data-day-close]').forEach(button => { button.onclick = openDayClose; });
    $('dayCloseShareBtn').onclick = shareDayClose;
    $('mobTopPresetsRow').onclick = event => {
      const chip = event.target.closest('[data-preset-id]');
      if (!chip || quickCartSaving) return;
      addToQuickCart(chip.dataset.presetId);
      const badge = chip.querySelector('.mob-preset-cart-badge');
      if (badge && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        badge.animate([{ transform: 'scale(1.35)' }, { transform: 'scale(1)' }], { duration: 200 });
      }
    };
    $('mobActionAddBtn').onclick = () => openCashier();
    $('mobActionWalletBtn').onclick = () => openCashier('wallet');
    $('mobActionAmountBtn').onclick = () => openCashier('amount');
    $('mobActionExpenseBtn').onclick = () => openExpenseDialog('variable');
    $('mobViewAllHistoryBtn').onclick = () => { mobileReviewOnly = false; goView('history'); };
    $('mobUnclassActionBtn').onclick = () => {
      for (const id of ['mobFilterFrom', 'mobFilterTo', 'mobFilterService', 'mobHistorySearch']) $(id).value = '';
      mobileHistorySearch = '';
      $('mobHistorySearchClear').classList.add('hidden');
      mobileReviewOnly = true;
      setMobileHistoryRange('all');
      goView('history');
    };
    $('mobileAddView').addEventListener('keydown', event => {
      const button = event.target.closest('[data-mob-input-tab]');
      if (!button || !['ArrowRight', 'ArrowLeft'].includes(event.key)) return;
      event.preventDefault();
      const tabs = $$('[data-mob-input-tab]');
      const offset = event.key === 'ArrowLeft' ? 1 : tabs.length - 1;
      const next = tabs[(tabs.indexOf(button) + offset) % tabs.length];
      setMobileInputTab(next.dataset.mobInputTab);
      next.focus();
    });
    for (const id of ['mobAddOpenCartTopBtn', 'mobOpenCartSheetBtn', 'mobFloatingCartTrigger']) {
      $(id).onclick = () => { if (!quickCartSaving) openMobileSheet('sheetMobileCart'); };
    }
    $('mobQuickSaveCartBtn').onclick = saveMobileCart;
    $('mobSaveCartSheetBtn').onclick = saveMobileCart;
    $('mobClearCartSheetBtn').onclick = () => {
      if (quickCartSaving || !quickCart.length || !confirm('هل تريد تفريغ كل العناصر من السلة؟')) return;
      quickCart = [];
      renderQuickCart();
      syncOfferCartCounts();
      closeMobileSheet('sheetMobileCart');
    };
    bindServiceRail('mobCartServiceChips', 'mobServiceRight', 'mobServiceLeft');
    $('mobCartServiceChips').onclick = event => {
      const chip = event.target.closest('[data-mob-service]');
      if (!chip || quickCartSaving) return;
      mobileCartService = chip.dataset.mobService;
      renderMobileCashier();
    };
    const search = $('mobCartPresetSearch');
    const clearSearch = $('mobCartSearchClear');
    const matchesBox = $('mobCartPresetDropdown');
    search.oninput = () => {
      clearSearch.classList.toggle('hidden', !search.value);
      const query = normalizePresetText(search.value);
      const matches = query ? sortedPresets().filter(preset => presetMatchesQuery(preset, query)).slice(0, 8) : [];
      matchesBox.innerHTML = matches.map(preset =>
        `<button type="button" class="mob-preset-option" data-preset-id="${esc(preset.id)}">
          <div><b>${esc(preset.item)} — ${esc(preset.offer)}</b>
            <small>المصروف ${fmt(preset.deducted)} EGP</small></div>
          <span class="mob-preset-option-price">${fmt(preset.paid)} EGP</span>
        </button>`).join('');
      matchesBox.classList.toggle('hidden', !matches.length || quickCartSaving);
      renderMobileCashier();
    };
    clearSearch.onclick = () => { search.value = ''; search.oninput(); search.focus(); };
    matchesBox.onclick = event => {
      const offer = event.target.closest('[data-preset-id]');
      if (!offer || quickCartSaving) return;
      addToQuickCart(offer.dataset.presetId);
      search.value = '';
      search.oninput();
      search.focus({ preventScroll: true });
    };
    search.onkeydown = event => { if (event.key === 'Escape') matchesBox.classList.add('hidden'); };
    document.addEventListener('click', event => {
      if (!event.target.closest('#mobCartPresetDropdown, #mobCartPresetSearch')) matchesBox.classList.add('hidden');
    });
    $('mobCartSortSelect').onchange = event => setPresetSortOrder(event.target.value);
    $('mobCartBulkModeBtn').onclick = () => {
      mobileCartBulkMode = !mobileCartBulkMode;
      if (!mobileCartBulkMode) mobileCartBulkSelection.clear();
      renderMobileCashier();
    };
    $('mobClearBulkBtn').onclick = () => { mobileCartBulkSelection.clear(); renderMobileCashier(); };
    $('mobAddBulkBtn').onclick = () => {
      if (quickCartSaving) return;
      for (const id of mobileCartBulkSelection) addToQuickCart(id, false);
      mobileCartBulkSelection.clear();
      mobileCartBulkMode = false;
      renderQuickCart();
      renderMobileCashier();
    };
    $('mobCartManageBtn').onclick = () => { goView('settings'); setSettingsTab('presets'); };
    $('mobPasteWalletBtn').onclick = async () => {
      try { $('mobWalletMessages').value = await navigator.clipboard.readText(); analyzeWallet('mobWalletMessages'); }
      catch { toast('تعذر قراءة الحافظة تلقائيًا. الصق الرسائل يدويًا في المربع.', 'error'); }
    };
    $('mobAnalyzeWalletBtn').onclick = () => analyzeWallet('mobWalletMessages');
    $('mobImportWalletRowsBtn').onclick = async () => {
      if (await importWalletRows()) {
        $('mobWalletMessages').value = '';
        walletParsed = [];
        renderWalletPreview();
        mobileReviewOnly = false;
        setMobileHistoryRange('all');
        goView('history');
      }
    };
    $('mobSaveAmountOnlyBtn').onclick = event => saveAmountOnly(event, true);

    const openCard = event => {
      const card = event.target.closest('[data-tx-id]');
      if (!card || event.target.closest('input') || historyBulkSaving) return;
      const id = card.dataset.txId;
      if (card.closest('#mobTxList') && historySelectionMode) setHistorySelection([id], !historySelected.has(id));
      else openTransactionDetailsSheet(id);
    };
    for (const id of ['mobRecentList', 'mobTxList']) {
      $(id).onclick = openCard;
      $(id).onkeydown = event => {
        if (event.target.matches('[data-tx-id][role="button"]') && ['Enter', ' '].includes(event.key)) {
          event.preventDefault();
          openCard(event);
        }
      };
    }
    $('mobTxList').onchange = event => {
      const id = event.target.dataset.mobileHistorySelect;
      if (!id) return;
      setHistorySelection([id], event.target.checked);
      $$('#mobTxList input').find(input => input.dataset.mobileHistorySelect === id)?.focus({preventScroll:true});
    };
    for (const button of $$('[data-mob-range]')) {
      button.onclick = () => {
        mobileReviewOnly = false;
        $('mobFilterFrom').value = '';
        $('mobFilterTo').value = '';
        setMobileHistoryRange(button.dataset.mobRange);
      };
    }
    const historySearch = $('mobHistorySearch');
    const clearHistorySearch = $('mobHistorySearchClear');
    historySearch.oninput = () => {
      mobileHistorySearch = historySearch.value;
      mobileHistoryLimit = 100;
      clearHistorySearch.classList.toggle('hidden', !mobileHistorySearch);
      renderMobileHistory();
    };
    clearHistorySearch.onclick = () => { historySearch.value = ''; historySearch.oninput(); historySearch.focus(); };
    $('mobHistoryFilterBtn').onclick = () => openMobileSheet('sheetHistoryFilter');
    $('mobFilterApplyBtn').onclick = () => {
      closeMobileSheet('sheetHistoryFilter');
      mobileHistoryLimit = 100;
      renderMobileHistory();
    };
    $('mobFilterResetBtn').onclick = () => {
      for (const id of ['mobFilterFrom', 'mobFilterTo', 'mobFilterService']) $(id).value = '';
      $('mobFilterArchived').checked = false;
      $('mobFilterApplyBtn').click();
    };
    $('mobHistoryMoreBtn').onclick = () => { mobileHistoryLimit += 100; renderMobileHistory(); };
    $('mobHistorySelectBtn').onclick = () => setHistorySelectionMode();
    $('mobHistorySelectFilteredBtn').onclick = () => setHistorySelection(getMobileFilteredHistory().map(row => row.id));
    $('mobHistorySelectAllBtn').onclick = () => setHistorySelection(mobileSelectableTransactions().map(row => row.id));
    $('mobHistoryClearBtn').onclick = () => setHistorySelectionMode(false);
    $('mobHistoryApplyDateBtn').onclick = () => applyBulkHistoryDate($('mobHistoryBulkDate'));
    matchMedia('(max-width: 900px)').addEventListener('change', event => {
      if (event.matches) { renderMobileHistory(); renderMobileCashier(); }
      else closeAllMobileSheets();
    });
  }

  function renderMobileToday() {
    const heroProfit = $('mobHeroProfit');
    if (!heroProfit) return;

    const t = todayISO();
    const y = localDateISO(addDays(new Date(), -1));
    const s = statsForRange(t, t);
    const sy = statsForRange(y, y);

    heroProfit.textContent = fmtSmart(s.profit);
    $('mobDateLabel').textContent = fullDateLabel(t);

    const deltaEl = $('mobHeroDelta');
    if (deltaEl) {
      if (!sy.profit) {
        deltaEl.textContent = s.profit ? 'أرباح نشاط اليوم' : 'لا توجد عمليات اليوم';
        deltaEl.className = 'mob-hero-delta neutral';
      } else {
        const pct = ((s.profit - sy.profit) / Math.abs(sy.profit)) * 100;
        const good = pct >= 0;
        deltaEl.textContent = `${pct >= 0 ? '+' : ''}${fmt(pct, 1)}% عن أرباح أمس`;
        deltaEl.className = `mob-hero-delta ${good ? 'up' : 'down'}`;
      }
    }

    const incEl = $('mobIncomeVal');
    const costEl = $('mobCostVal');
    const cntEl = $('mobCountVal');
    if (incEl) incEl.textContent = fmtSmart(s.income);
    if (costEl) costEl.textContent = fmtSmart(s.cost);
    if (cntEl) cntEl.textContent = s.count;

    const unclassified = getUnclassifiedTransactions();
    const unclassCard = $('mobUnclassifiedBanner');
    const unclassCount = $('mobUnclassText');
    if (unclassCard) {
      if (unclassified.length > 0) {
        unclassCard.classList.remove('hidden');
        if (unclassCount) unclassCount.textContent = `${unclassified.length} معاملة تحتاج تصنيف`;
      } else {
        unclassCard.classList.add('hidden');
      }
    }

    const todayRows = s.rows;
    const recentList = $('mobRecentList');
    if (recentList) {
      if (!todayRows.length) {
        recentList.innerHTML = '<div class="mob-empty-state">لا توجد عمليات اليوم</div>';
      } else {
        const displayRows = [...todayRows].reverse().slice(0, 6);
        recentList.innerHTML = displayRows.map(renderMobileTxCard).join('');
      }
    }
  }

  function renderMobileTxCard(t, selectable = false) {
    const q = qty(t.quantity);
    const inc = num(t.paid) * q;
    const cost = num(t.deducted) * q;
    const profit = inc - cost;
    const timeStr = transactionRecordedTime(t);
    const dateFormatted = t.date ? new Date(t.date + 'T12:00:00').toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' }) : '';
    const isUnclass = t.classificationStatus === 'unclassified';
    const isLoss = profit < 0;

    return `
      <div class="mob-tx-row mob-tx-card ${isUnclass ? 'unclassified' : ''}" data-tx-id="${esc(t.id)}" ${selectable ? '' : 'role="button" tabindex="0"'}>
        ${selectable ? `<input class="history-check mob-history-check" type="checkbox" data-mobile-history-select="${esc(t.id)}" aria-label="تحديد ${esc(t.item || 'عملية')} ${esc(t.offer)}" ${historySelected.has(t.id) ? 'checked' : ''} ${historyBulkSaving ? 'disabled' : ''}>` : ''}
        <!-- الصف الأول: الخدمة والعرض (يمين) | المبلغ المدفوع (يسار) -->
        <div class="mob-table-row-line line-1">
          <div class="mob-row-cell-main">
            <strong class="mob-row-title">${esc(t.item || 'معاملة')}</strong>
            ${t.offer ? `<span class="mob-row-offer">${esc(t.offer)}</span>` : ''}
            ${q > 1 ? `<span class="mob-row-qty">×${q}</span>` : ''}
          </div>
          <div class="mob-row-cell-val">
            <span class="mob-row-paid">${fmtSmart(inc)} <small>EGP</small></span>
          </div>
        </div>

        <!-- الصف الثاني: التاريخ والوقت والمصدر والملاحظة (يمين) | صافي الربح (يسار) -->
        <div class="mob-table-row-line line-2">
          <div class="mob-row-cell-meta">
            <span class="mob-row-date">${dateFormatted}${timeStr ? ` · ${timeStr}` : ''}</span>
            ${t.source ? `<span class="mob-row-source">${esc(t.source)}</span>` : ''}
            ${t.note ? `<span class="mob-row-note" title="${esc(t.note)}">📝 ${esc(t.note)}</span>` : ''}
            ${isUnclass ? `<span class="mob-row-unclass">غير مصنف</span>` : ''}
          </div>
          <div class="mob-row-cell-profit">
            <span class="mob-row-profit ${isLoss ? 'loss' : 'gain'}">
              ${profit >= 0 ? '+' : ''}${fmtSmart(profit)} EGP
            </span>
          </div>
        </div>
      </div>
    `;
  }

  let mobileHistoryRange = 'today';
  let mobileHistorySearch = '';
  let mobileReviewOnly = false;
  let mobileHistoryLimit = 100;

  function setMobileHistoryRange(range) {
    mobileHistoryRange = range;
    mobileHistoryLimit = 100;
    $$('.mob-history-chips button').forEach(b => b.classList.toggle('active', b.dataset.mobRange === range));
    renderMobileHistory();
  }

  function getMobileFilteredHistory() {
    let from = '', to = '';
    const t = todayISO();
    if (mobileHistoryRange === 'today') {
      from = t; to = t;
    } else if (mobileHistoryRange === 'yesterday') {
      const y = localDateISO(addDays(new Date(), -1));
      from = y; to = y;
    } else if (mobileHistoryRange === '7d') {
      from = localDateISO(addDays(new Date(), -6));
      to = t;
    } else if (mobileHistoryRange === 'month') {
      const now = new Date();
      from = localDateISO(new Date(now.getFullYear(), now.getMonth(), 1));
      to = t;
    }

    const customFrom = $('mobFilterFrom')?.value;
    const customTo = $('mobFilterTo')?.value;
    if (customFrom || customTo) {
      from = customFrom;
      to = customTo;
    }

    const terms = normalizePresetText(mobileHistorySearch).split(' ').filter(Boolean);
    const serviceFilter = $('mobFilterService')?.value || '';
    const showArchived = $('mobFilterArchived')?.checked || false;

    return state.transactions.filter(tx => {
      if (!showArchived && tx.archived) return false;
      if (mobileReviewOnly && tx.classificationStatus !== 'unclassified') return false;
      if (from && tx.date < from) return false;
      if (to && tx.date > to) return false;
      if (serviceFilter && tx.item !== serviceFilter) return false;
      if (terms.length) {
        const text = normalizePresetText(`${tx.item} ${tx.offer} ${tx.note} ${tx.source} ${tx.paid} ${tx.externalRef}`);
        if (!terms.every(term => text.includes(term))) return false;
      }
      return true;
    }).sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  function renderMobileHistory() {
    if (!matchMedia('(max-width: 900px)').matches || !$('view-history').classList.contains('active')) return;
    const listEl = $('mobTxList');
    if (!listEl) return;

    const filtered = getMobileFilteredHistory();
    renderMobileHistoryBulkBar(filtered);
    $('mobHistoryMoreBtn').classList.toggle('hidden', filtered.length <= mobileHistoryLimit);
    const summaryText = $('mobHistorySummaryText');
    const countText = $('mobHistoryCountText');
    const emptyState = $('mobNoHistoryState');
    const tableHeader = $('mobTableHeader');

    const totalProfit = filtered.reduce((acc, t) => {
      const fin = txFinancials(t);
      return acc + fin.profit;
    }, 0);

    if (summaryText) summaryText.textContent = `صافي الأرباح: ${fmtSmart(totalProfit)} EGP`;
    if (countText) countText.textContent = `${filtered.length} عملية`;

    let activeFilterCount = 0;
    if ($('mobFilterFrom')?.value || $('mobFilterTo')?.value) activeFilterCount++;
    if ($('mobFilterService')?.value) activeFilterCount++;
    if ($('mobFilterArchived')?.checked) activeFilterCount++;
    const badge = $('mobActiveFilterBadge');
    if (badge) {
      if (activeFilterCount > 0) {
        badge.textContent = activeFilterCount;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }

    if (!filtered.length) {
      listEl.innerHTML = '';
      if (emptyState) emptyState.classList.remove('hidden');
      if (tableHeader) tableHeader.classList.add('hidden');
    } else {
      if (emptyState) emptyState.classList.add('hidden');
      if (tableHeader) tableHeader.classList.remove('hidden');
      listEl.innerHTML = filtered.slice(0, mobileHistoryLimit).map(row => renderMobileTxCard(row, historySelectionMode)).join('');
    }
  }

  function populateMobileFilterServices() {
    const select = $('mobFilterService');
    if (!select) return;
    const services = Array.from(new Set(state.transactions.map(t => t.item).filter(Boolean))).sort();
    const current = select.value;
    select.innerHTML = '<option value="">كل الخدمات</option>' +
      services.map(s => `<option value="${esc(s)}" ${s === current ? 'selected' : ''}>${esc(s)}</option>`).join('');
  }

  function openTransactionDetailsSheet(txId) {
    const tx = state.transactions.find(t => t.id === txId);
    if (!tx) return;

    const body = $('mobTxDetailsBody');
    const statusKicker = $('mobTxDetailsStatus');
    if (statusKicker) {
      statusKicker.textContent = tx.archived ? 'عملية مؤرشفة' : (tx.classificationStatus === 'unclassified' ? 'تحتاج مراجعة وتصنيف' : 'تفاصيل العملية');
    }

    const q = qty(tx.quantity);
    const inc = num(tx.paid) * q;
    const cost = num(tx.deducted) * q;
    const profit = inc - cost;
    const isLoss = profit < 0;

    if (body) {
      body.innerHTML = `
        <div class="mob-detail-header-card">
          <div class="mob-detail-title-group">
            <span class="mob-detail-item-tag">${esc(tx.item || 'معاملة')}</span>
            <h4>${esc(tx.offer || '—')}</h4>
          </div>
          <div class="mob-detail-profit-badge ${isLoss ? 'loss' : 'gain'}">
            <span>الربح الصافي</span>
            <strong>${profit >= 0 ? '+' : ''}${fmtSmart(profit)} EGP</strong>
          </div>
        </div>

        <div class="mob-detail-kpi-grid">
          <div class="mob-detail-kpi in">
            <span>الداخل الإجمالي</span>
            <strong>${fmtSmart(inc)} EGP</strong>
            <small>${q > 1 ? `(${fmtSmart(tx.paid)} × ${q})` : 'مبلغ الاستلام'}</small>
          </div>
          <div class="mob-detail-kpi out">
            <span>المصروف الإجمالي</span>
            <strong>${fmtSmart(cost)} EGP</strong>
            <small>${q > 1 ? `(${fmtSmart(tx.deducted)} × ${q})` : 'تكلفة الشحن'}</small>
          </div>
        </div>

        <div class="mob-detail-meta-list">
          <div class="mob-detail-row">
            <span>التاريخ والوقت</span>
            <strong>${esc(tx.date || '—')}${tx.createdAt ? ` · ${transactionRecordedTime(tx)}` : ''}</strong>
          </div>
          ${tx.source ? `
          <div class="mob-detail-row">
            <span>مصدر العملية</span>
            <strong>${esc(tx.source)}</strong>
          </div>` : ''}
          ${tx.externalRef ? `
          <div class="mob-detail-row">
            <span>مرجع فودافون كاش</span>
            <code class="ltr">${esc(tx.externalRef)}</code>
          </div>` : ''}
          ${tx.note ? `
          <div class="mob-detail-row vertical">
            <span>ملاحظات</span>
            <p>${esc(tx.note)}</p>
          </div>` : ''}
        </div>

        <div class="mob-detail-actions">
          <button id="mobDetailEditBtn" class="btn btn-secondary" type="button">
            ✏️ تعديل العملية
          </button>
          <button id="mobDetailArchiveBtn" class="btn btn-ghost" type="button">
            ${tx.archived ? '↩ إلغاء الأرشفة' : '📦 أرشفة'}
          </button>
          <button id="mobDetailDeleteBtn" class="btn btn-danger-soft" type="button">
            🗑️ حذف
          </button>
        </div>
      `;

      const editBtn = body.querySelector('#mobDetailEditBtn');
      const archiveBtn = body.querySelector('#mobDetailArchiveBtn');
      const deleteBtn = body.querySelector('#mobDetailDeleteBtn');

      if (editBtn) {
        editBtn.onclick = () => {
          closeMobileSheet('sheetTxDetails');
          if (tx.classificationStatus === 'unclassified') openClassifyDialog(tx.id);
          else openEditTransaction(tx.id);
        };
      }

      archiveBtn.onclick = () => {
        closeMobileSheet('sheetTxDetails');
        toggleArchiveTransaction(tx.id);
      };
      deleteBtn.onclick = () => {
        closeMobileSheet('sheetTxDetails');
        deleteTransaction(tx.id);
      };
    }

    openMobileSheet('sheetTxDetails');
  }

  function renderMobileCartList() {
    const box = $('mobCartItemsList');
    if (!box) return;
    if (!quickCart.length) {
      box.innerHTML = '<div class="empty-state" style="padding:24px 12px;text-align:center;"><span style="font-size:2rem;display:block;margin-bottom:8px;">🛒</span><b>سلة العمليات فارغة</b><p style="font-size:0.8rem;color:#94a3b8;margin:4px 0 0;">اضغط على أي باقة لإضافتها هنا وزيادة عدد شحناتها.</p></div>';
      return;
    }
    box.innerHTML = quickCart.map(row => {
      const lineCost = row.deducted * row.quantity;
      const lineProfit = (row.paid - row.deducted) * row.quantity;
      return `<div class="mob-cart-card" role="listitem" data-mob-cart-id="${esc(row.id)}">
        <div class="mob-cart-card-top">
          <span class="mob-service-pill" style="--service-color:${serviceColor(row.item)}">${esc(row.item)}</span>
          <b class="mob-cart-offer">${esc(row.offer)}</b>
          <button type="button" class="mob-cart-del-btn" data-mob-cart-action="remove" data-id="${esc(row.id)}" aria-label="حذف">✕</button>
        </div>
        <div class="mob-cart-card-middle">
          <label class="mob-cart-price-field">
            <span>الداخل / شحنة (EGP)</span>
            <div class="mob-input-with-currency">
              <input type="number" class="control ltr" data-mob-cart-action="price" data-id="${esc(row.id)}" min="0" step="0.01" value="${Number.isFinite(row.paid) ? row.paid : ''}" inputmode="decimal" required>
              <small>EGP</small>
            </div>
          </label>
          <div class="mob-cart-stepper">
            <button type="button" data-mob-cart-action="minus" data-id="${esc(row.id)}" aria-label="تقليل" ${row.quantity<=1?'disabled':''}>−</button>
            <span class="mob-cart-qty">${row.quantity}</span>
            <button type="button" data-mob-cart-action="plus" data-id="${esc(row.id)}" aria-label="زيادة">＋</button>
          </div>
        </div>
        <div class="mob-cart-card-bottom">
          <small>المصروف: ${fmt(lineCost)} EGP</small>
          <strong class="mob-cart-line-profit ${lineProfit<0?'negative':''}">الربح: ${lineProfit>=0?'+':''}${fmt(lineProfit)} EGP</strong>
        </div>
      </div>`;
    }).join('');

    if (quickCartSaving) box.querySelectorAll('input, button').forEach(control => control.disabled = true);

    box.querySelectorAll('[data-mob-cart-action="minus"]').forEach(b => {
      b.onclick = () => changeCartQty(b.dataset.id, -1);
    });
    box.querySelectorAll('[data-mob-cart-action="plus"]').forEach(b => {
      b.onclick = () => changeCartQty(b.dataset.id, 1);
    });
    box.querySelectorAll('[data-mob-cart-action="remove"]').forEach(b => {
      b.onclick = () => removeCartItem(b.dataset.id);
    });
    box.querySelectorAll('[data-mob-cart-action="price"]').forEach(input => {
      input.oninput = () => {
        const row = quickCart.find(r => r.id === input.dataset.id);
        if (row) {
          row.paid = input.valueAsNumber;
          const desktopRow = $$('#quickCart [data-cart-id]').find(card => card.dataset.cartId === row.id);
          if (desktopRow) {
            desktopRow.querySelector('input').value = input.value;
            desktopRow.querySelector('.cart-line-total b').textContent = fmt(row.paid * row.quantity);
          }
          updateCartSummary();
          const card = input.closest('.mob-cart-card');
          if (card) {
            const lineProfit = (row.paid - row.deducted) * row.quantity;
            const profitEl = card.querySelector('.mob-cart-line-profit');
            if (profitEl) {
              profitEl.textContent = `الربح: ${lineProfit>=0?'+':''}${fmt(lineProfit)} EGP`;
              profitEl.classList.toggle('negative', lineProfit < 0);
            }
          }
        }
      };
    });
  }

  function renderMobileWalletPreview() {
    const wrap = $('mobWalletPreviewWrap');
    const stats = $('mobWalletStats');
    const list = $('mobWalletPreviewList');
    if (!wrap || !list) return;

    if (!walletParsed.length) {
      wrap.classList.add('hidden');
      if (stats) stats.classList.add('hidden');
      return;
    }

    const existing = new Set(state.transactions.map(t => t.externalRef).filter(Boolean));
    const fresh = walletParsed.filter(x => !existing.has(x.ref));
    const total = walletParsed.reduce((s, x) => s + x.amount, 0);
    const high = walletParsed.filter(x => x.confidence >= 75).length;
    const review = walletParsed.filter(x => x.confidence < 55).length;

    if (stats) {
      stats.innerHTML = `<span class="stat-chip">الرسائل: <b>${walletParsed.length}</b></span>
        <span class="stat-chip">الجديدة: <b>${fresh.length}</b></span>
        <span class="stat-chip ai-chip">اقتراح قوي: <b>${high}</b></span>
        <span class="stat-chip ${review ? 'warn-chip' : ''}">تحتاج مراجعة: <b>${review}</b></span>
        <span class="stat-chip">إجمالي المستلم: <b>${fmt(total)} EGP</b></span>`;
      stats.classList.remove('hidden');
    }

    const countChip = $('mobWalletItemsCount');
    if (countChip) countChip.textContent = `${walletParsed.length} عملية`;

    list.innerHTML = walletParsed.map((x, i) => {
      const p = state.presets.find(z => z.id === x.presetId);
      const duplicate = existing.has(x.ref);
      const profit = p ? x.amount - num(p.deducted) : 0;
      const level = x.confidence >= 75 ? 'high' : x.confidence >= 55 ? 'medium' : 'low';
      return `<div class="mob-wallet-tx-card" style="opacity:${duplicate ? 0.6 : 1}">
        <div class="mob-wallet-tx-top">
          <div>
            <div class="mob-wallet-sender">${esc(x.name || x.sender || 'مرسل غير معروف')}</div>
            <small style="font-size:0.7rem;color:#94a3b8;">${esc(dateLabel(x.date))} · ${esc(x.time || '')}</small>
          </div>
          <div class="mob-wallet-amount">${fmt(x.amount)} EGP</div>
        </div>
        <div class="mob-wallet-match-box">
          <div class="ai-confidence ${level}"><span>MOX Smart</span> <b>${x.confidence}%</b></div>
          <span class="pill ${duplicate ? 'danger-pill' : (x.confidence < 55 ? 'review-pill' : '')}">${duplicate ? 'مكرر' : (x.confidence < 55 ? 'راجع' : 'جديد')}</span>
        </div>
        <select class="control mob-wallet-preset-select" data-i="${i}">
          <option value="">— بدون ربط بعرض (مبلغ فقط) —</option>
          ${sortedPresets().map(y => `<option value="${esc(y.id)}" ${y.id === x.presetId ? 'selected' : ''}>${esc(y.item)} — ${esc(y.offer)} (${fmt(y.paid)} EGP)</option>`).join('')}
        </select>
        <div style="display:flex;justify-content:space-between;font-size:0.72rem;color:#94a3b8;padding-top:4px;">
          <span>المصروف: ${p ? fmt(p.deducted) : '0'} EGP</span>
          <strong style="color:#4ade80;">الربح: +${p ? fmt(profit) : fmt(x.amount)} EGP</strong>
        </div>
      </div>`;
    }).join('');

    wrap.classList.remove('hidden');

    list.querySelectorAll('.mob-wallet-preset-select').forEach(sel => {
      sel.onchange = () => {
        walletParsed[+sel.dataset.i].presetId = sel.value;
        renderMobileWalletPreview();
      };
    });
  }

  // Most used offers for the mobile cashier: favorites first, then by units sold in the last 30 days.
  // Transactions do not store a preset id, so they are matched to presets by service + offer name.
  function mostUsedPresets(limit = 6) {
    const active = state.presets.filter(p => p.active !== false);
    const key = (item, offer) => `${normalizePresetText(item)}|${normalizePresetText(offer)}`;
    const picked = [];
    for (const id of state.settings.favoritePresets || []) {
      const preset = active.find(p => p.id === id);
      if (preset && !picked.includes(preset)) picked.push(preset);
    }
    const since = localDateISO(addDays(new Date(), -30));
    const used = new Map();
    for (const tx of rangeRows(since, todayISO())) used.set(key(tx.item, tx.offer), (used.get(key(tx.item, tx.offer)) || 0) + qty(tx.quantity));
    const ranked = active
      .map(preset => ({ preset, units: used.get(key(preset.item, preset.offer)) || 0 }))
      .filter(entry => entry.units > 0 && !picked.includes(entry.preset))
      .sort((a, b) => b.units - a.units);
    return picked.concat(ranked.map(entry => entry.preset)).slice(0, limit);
  }

  function renderMobileTopPresets() {
    const box = $('mobTopPresets'), row = $('mobTopPresetsRow');
    if (!box || !row) return;
    const presets = mobileCartBulkMode ? [] : mostUsedPresets();
    box.classList.toggle('hidden', !presets.length);
    if (!presets.length) { row.innerHTML = ''; return; }
    const favorites = new Set(state.settings.favoritePresets || []);
    row.innerHTML = presets.map(p => {
      const count = quickCart.find(r => r.id === p.id)?.quantity || 0;
      return `<button type="button" class="mob-top-chip ${count > 0 ? 'in-cart' : ''}" data-preset-id="${esc(p.id)}" ${quickCartSaving ? 'disabled' : ''} aria-label="إضافة ${esc(p.item)} ${esc(p.offer)} للسلة، ${fmt(p.paid)} جنيه" style="--service-color:${serviceColor(p.item)}">
        <span class="mob-top-chip-service">${favorites.has(p.id) ? '★ ' : ''}${esc(p.item)}</span>
        <b class="mob-top-chip-offer">${esc(p.offer)}</b>
        <span class="mob-top-chip-price">${fmt(p.paid)} EGP</span>
        <span class="mob-preset-cart-badge" aria-label="عدد الشحنات">${count || '＋'}</span>
      </button>`;
    }).join('');
  }

  // End-of-day close: a read-only summary built from the same statsForRange() the Today view uses.
  function dayCloseSummary() {
    const date = todayISO();
    const stats = statsForRange(date, date);
    const services = new Map();
    for (const tx of stats.rows) {
      const name = tx.item || 'غير محدد';
      const f = txFinancials(tx);
      const entry = services.get(name) || { name, count: 0, income: 0, profit: 0 };
      entry.count += f.quantity; entry.income += f.income; entry.profit += f.profit;
      services.set(name, entry);
    }
    const balance = lastMox1Status?.balance;
    return {
      date, stats,
      services: [...services.values()].sort((a, b) => b.income - a.income),
      mox: typeof balance === 'number' && Number.isFinite(balance) ? balance : null
    };
  }

  function dayCloseText(c = dayCloseSummary()) {
    const { stats } = c;
    const lines = [`تقفيلة اليوم — ${fullDateLabel(c.date)}`, '',
      `الدخل: ${fmt(stats.income)} ج.م`,
      `مصروف العمليات: ${fmt(stats.cost)} ج.م`];
    if (stats.variable + stats.fixed > 0) lines.push(`مصروفات أخرى: ${fmt(stats.variable + stats.fixed)} ج.م`);
    lines.push(`صافي الربح: ${fmt(stats.profit)} ج.م`, `عدد العمليات: ${fmt(stats.count, 0)}`);
    if (c.services.length) {
      lines.push('', 'حسب الخدمة:');
      for (const s of c.services) lines.push(`• ${s.name}: ${fmt(s.count, 0)} عملية · دخل ${fmt(s.income)} · ربح ${fmt(s.profit)}`);
    }
    if (c.mox !== null) lines.push('', `رصيد mox 1: ${fmt(c.mox)} ر.س`);
    return lines.join('\n');
  }

  function openDayClose() {
    const c = dayCloseSummary(), { stats } = c;
    $('dayCloseDate').textContent = fullDateLabel(c.date);
    const cell = (label, value, unit, cls = '') => `<div class="day-close-cell ${cls}"><span>${label}</span><strong>${value}</strong><small>${unit}</small></div>`;
    $('dayCloseBody').innerHTML = `
      <div class="day-close-grid">
        ${cell('الدخل', fmt(stats.income), 'EGP', 'income')}
        ${cell('مصروف العمليات', fmt(stats.cost), 'EGP', 'cost')}
        ${cell('صافي الربح', fmt(stats.profit), 'EGP', `profit${stats.profit < 0 ? ' negative' : ''}`)}
        ${cell('عدد العمليات', fmt(stats.count, 0), 'عملية')}
      </div>
      ${stats.variable + stats.fixed > 0 ? `<p class="day-close-note">الربح بعد خصم مصروفات أخرى ${fmt(stats.variable + stats.fixed)} EGP.</p>` : ''}
      ${c.services.length ? `<h4 class="day-close-sub">حسب الخدمة</h4>
      <ul class="day-close-list">${c.services.map(s => `<li style="--service-color:${serviceColor(s.name)}"><span class="day-close-name"><i aria-hidden="true"></i>${esc(s.name)}</span><span class="day-close-meta">${fmt(s.count, 0)} عملية · دخل ${fmt(s.income)} · ربح ${fmt(s.profit)}</span></li>`).join('')}</ul>`
        : '<div class="empty-state">لا توجد عمليات اليوم لحد دلوقتي.</div>'}
      ${c.mox !== null ? `<div class="day-close-mox"><span>رصيد mox 1</span><strong>${fmt(c.mox)} SAR</strong></div>` : ''}`;
    $('dayCloseShareBtn').disabled = false;
    const dialog = $('dayCloseDialog');
    if (!dialog.open) dialog.showModal();
  }

  async function shareDayClose() {
    const text = dayCloseText();
    if (navigator.share) {
      try { await navigator.share({ text }); return; }
      catch (error) { if (error?.name === 'AbortError') return; }
    }
    try {
      await navigator.clipboard.writeText(text);
      toast('تم نسخ التقفيلة. تقدر تلصقها في أي محادثة.');
    } catch {
      toast('تعذر المشاركة أو النسخ على الجهاز ده.', 'error');
    }
  }

  function renderMobileCashier() {
    if (!matchMedia('(max-width: 900px)').matches) return;
    const grid = $('mobCartPresetsGrid');
    if (!grid) return;
    const mobSortSelect = $('mobCartSortSelect');
    if (mobSortSelect) mobSortSelect.value = state.settings.presetSortOrder || 'natural-asc';
    const all = sortedPresets();
    const counts = new Map();
    for (const { item } of all) if (item) counts.set(item, (counts.get(item) || 0) + 1);
    const defaultService = [...counts.keys()].find(name => /^(ببجي (موبايل|موبيل)|pubg mobile)$/.test(normalizePresetText(name)));
    const service = mobileCartService ?? defaultService ?? '';
    const selectedService = counts.has(service) ? service : '';
    const services = [['', all.length]];
    if (defaultService) services.push([defaultService, counts.get(defaultService)]);
    for (const entry of counts) if (entry[0] !== defaultService) services.push(entry);
    const chips = $('mobCartServiceChips');
    const signature = JSON.stringify(services);
    if (chips.dataset.services !== signature) {
      chips.dataset.services = signature;
      chips.innerHTML = services.map(([name, count]) => `<button type="button" class="mob-chip" data-mob-service="${esc(name)}">
        <span>${esc(name || 'كل الخدمات')}</span><small>${count}</small>
      </button>`).join('');
    }
    for (const chip of chips.children) {
      const active = chip.dataset.mobService === selectedService;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
      chip.disabled = quickCartSaving;
    }
    updateServiceArrows('mobCartServiceChips', 'mobServiceRight', 'mobServiceLeft');

    const query = normalizePresetText($('mobCartPresetSearch').value);
    const filtered = all.filter(preset => (!selectedService || preset.item === selectedService) && (!query || presetMatchesQuery(preset, query)));

    // Update meta
    const meta = $('mobCartFilterMeta');
    if (meta) {
      meta.textContent = `المعروض ${filtered.length} من ${all.length} عرض`;
    }

    // Bulk mode toggle & bar
    const bulkBtn = $('mobCartBulkModeBtn');
    if (bulkBtn) {
      bulkBtn.setAttribute('aria-pressed', String(mobileCartBulkMode));
      bulkBtn.textContent = mobileCartBulkMode ? 'إنهاء التحديد' : 'تحديد متعدد';
    }
    const bulkBar = $('mobCartBulkBar');
    if (bulkBar) {
      bulkBar.classList.toggle('hidden', !mobileCartBulkMode);
      if (mobileCartBulkMode) {
        const chosen = [...mobileCartBulkSelection].map(id => state.presets.find(p => p.id === id)).filter(Boolean);
        if ($('mobCartBulkSummary')) $('mobCartBulkSummary').textContent = `${chosen.length} عرض محدد`;
        if ($('mobAddBulkBtn')) $('mobAddBulkBtn').disabled = !chosen.length;
      }
    }

    // Render presets grid
    if (!filtered.length) {
      grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;padding:24px 12px;text-align:center;">لا توجد عروض مطابقة للبحث أو الفلتر.</div>';
    } else {
      grid.innerHTML = filtered.map(p => {
        const cartItem = quickCart.find(r => r.id === p.id);
        const count = cartItem ? cartItem.quantity : 0;
        const selected = mobileCartBulkSelection.has(p.id);
        const profit = num(p.paid) - num(p.deducted);
        return `<button type="button" class="mob-preset-card ${count > 0 ? 'in-cart' : ''} ${selected ? 'bulk-selected' : ''}" data-preset-id="${esc(p.id)}" ${quickCartSaving ? 'disabled' : ''} ${mobileCartBulkMode ? `aria-pressed="${selected}"` : ''} style="--service-color:${serviceColor(p.item)}">
          <div class="mob-preset-card-accent"></div>
          <div>
            <div class="mob-preset-card-top">
              <span class="mob-preset-service-name">${esc(p.item)}</span>
            </div>
            <div class="mob-preset-offer-name">${esc(p.offer)}</div>
          </div>
          <div class="mob-preset-card-bottom">
            <div class="mob-preset-prices">
              <span class="mob-preset-paid-val">${fmt(p.paid)} EGP</span>
              <span class="mob-preset-profit-tag ${profit < 0 ? 'negative' : ''}">ربح ${profit >= 0 ? '+' : ''}${fmt(profit)}</span>
            </div>
            <span class="mob-preset-cart-badge" aria-label="عدد الشحنات">${mobileCartBulkMode ? (selected ? '✓' : '＋') : (count || '＋')}</span>
          </div>
        </button>`;
      }).join('');

      grid.querySelectorAll('[data-preset-id]').forEach(card => {
        card.onclick = () => {
          const id = card.dataset.presetId;
          if (mobileCartBulkMode) {
            if (mobileCartBulkSelection.has(id)) mobileCartBulkSelection.delete(id);
            else mobileCartBulkSelection.add(id);
            renderMobileCashier();
            [...grid.children].find(button => button.dataset.presetId === id)?.focus({ preventScroll: true });
          } else {
            addToQuickCart(id);
            const badge = card.querySelector('.mob-preset-cart-badge');
            if (badge && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
              badge.animate([{ transform: 'scale(1.35)' }, { transform: 'scale(1)' }], { duration: 200 });
            }
          }
        };
      });
    }

    renderMobileTopPresets();
    updateCartSummary();
  }

  function bindShellEvents() {
    $('mobileHeaderUserBtn').onclick = () => openMobileSheet('sheetAccount');
    $('mobileHeaderSyncBtn').onclick = () => openMobileSheet('sheetAccount');
    $('mobileNavMoreBtn').onclick = () => openMobileSheet('sheetMobileMore');
    $$('[data-sheet-close]').forEach(button => {
      button.onclick = () => closeMobileSheet(button.dataset.sheetClose);
    });
    $$('.mob-sheet-backdrop').forEach(sheet => {
      sheet.onclick = event => { if (event.target === sheet) closeMobileSheet(sheet.id); };
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') closeAllMobileSheets();
    });
    $('sheetSyncNowBtn').onclick = forceSyncNow;
    $('sheetLoginGoogleBtn').onclick = () => {
      closeMobileSheet('sheetAccount');
      showLoginScreen();
    };
    $('sheetBackupBtn').onclick = downloadBackup;
    $('sheetOpenSettingsBtn').onclick = () => {
      closeMobileSheet('sheetAccount');
      goView('settings');
      setSettingsTab('account');
    };
    $('sheetLogoutBtn').onclick = () => {
      closeMobileSheet('sheetAccount');
      handleLogout();
    };
    $$('#sheetMobileMore [data-mob-go], #sheetMobileMore [data-mob-action]').forEach(button => {
      button.onclick = () => {
        closeMobileSheet('sheetMobileMore');
        const target = button.dataset.mobGo || button.dataset.mobAction;
        if (target === 'account') return openMobileSheet('sheetAccount');
        if (target === 'wallet') return openCashier('wallet');
        if (target === 'smart') {
          goView('today');
          $('view-today').classList.add('mobile-smart-view');
          return;
        }
        goView('settings');
        setSettingsTab(target);
      };
    });
  }

  // ============================================================
  // Startup / Init
  // ============================================================
  let _isStartingApp = false;
  let _unsubSyncStatus = null;
  async function startApp(user = null) {
    if (_isStartingApp) return;
    _isStartingApp = true;
    try {
      // Set user-scoped IndexedDB name to prevent data bleed.
      const databaseName = user ? `mox-v4-${user.uid}` : 'mox-v4-db';
      if (databaseName !== DB_NAME) {
        $('manualForm').reset();
        $('cashierAmountForm').reset();
        $('mobManualForm').reset();
        resetMobileWorkspace();
        manualSavePreferenceBeforeCopy=null;
        quickCart=[];
        cashierFavoritesOnly=false;
        bulkPresetMode=false;
        bulkPresetSelection.clear();
        historySelectionMode=false;
        historySelected.clear();
        historyPage=1;
        walletParsed=[];
        for(const id of ['quickPresetSearch','walletMessages','addDate','addNote','historySearch','historyFrom','historyTo','historyService','historyClassification'])$(id).value='';
        $('showArchived').checked=false;
        $('presetDropdown').classList.add('hidden');
        markHistoryRange('all');
        renderWalletPreview();
        mox1FrameObserver?.disconnect();
        $('mox1Frame').mox1Cloud = null;
        $('mox1Frame').removeAttribute('src');
        setMox1Badge(null);
      }
      DB_NAME = databaseName;

      // Show main app shell.
      const appShell = document.getElementById('app');
      if (appShell) appShell.style.display = '';
      const mobileNav = document.querySelector('.mobile-nav');
      if (mobileNav) mobileNav.style.display = '';

      // Open IndexedDB. Guest sessions may adopt legacy device databases;
      // signed-in sessions start clean (transfer requires explicit consent).
      await openDB();
      await loadState(!user);

      const fixedRepairWasDone = Boolean(state.settings.fixedExpenseHistoryRepaired);
      const repairedFixed = repairLegacyFixedExpenseStartDates();
      if (!fixedRepairWasDone || repairedFixed) await idbSet(STATE_KEY, sanitizeState(state));

      if (user) {
        // Initialize real-time cloud sync for authenticated user (instant multi-device sync)
        await initCloudSync(user.uid, async (type, change) => {
          if (!change) return;

          let stateUpdated = false;

          if (type === 'transactions') {
            // 1. Instantly delete removed transactions from all screens
            if (change.removed && change.removed.length > 0) {
              const rmSet = new Set(change.removed);
              const beforeCount = state.transactions.length;
              state.transactions = state.transactions.filter(t => !rmSet.has(t.id));
              if (state.transactions.length !== beforeCount) {
                stateUpdated = true;
                if (change.isLive) {
                  toast(`☁️ تم حذف ${rmSet.size} عملية فورًا من جهاز آخر.`, 'info', 2800);
                }
              }
            }

            // 2. Instantly add and update transactions on all screens
            if (change.upserted && change.upserted.length > 0) {
              state.transactions = mergeTransactions(state.transactions, change.upserted);
              stateUpdated = true;
              if (change.isLive) {
                toast(`☁️ تم استلام ${change.upserted.length} عملية جديدة فورًا من جهاز آخر!`, 'success', 3000);
              }
            }

            if (stateUpdated) {
              await idbSet(STATE_KEY, sanitizeState(state));
              renderAll();
            }
          } else if (type === 'presets') {
            if (change.removed && change.removed.length > 0) {
              const rmSet = new Set(change.removed);
              const beforeCount = state.presets.length;
              state.presets = state.presets.filter(p => !rmSet.has(p.id));
              if (state.presets.length !== beforeCount) stateUpdated = true;
            }
            if (change.upserted && change.upserted.length > 0) {
              state.presets = mergePresets(state.presets, change.upserted);
              stateUpdated = true;
            }
            if (stateUpdated) {
              await idbSet(STATE_KEY, sanitizeState(state));
              renderAll();
              if (change.isLive) toast('☁️ تم تحديث قائمة العروض فورًا.', 'info', 2500);
            }
          } else if (type === 'fixedExpenses') {
            if (change.removed && change.removed.length > 0) {
              const rmSet = new Set(change.removed);
              const beforeCount = state.fixedExpenses.length;
              state.fixedExpenses = state.fixedExpenses.filter(e => !rmSet.has(e.id));
              if (state.fixedExpenses.length !== beforeCount) stateUpdated = true;
            }
            if (change.upserted && change.upserted.length > 0) {
              state.fixedExpenses = mergeTransactions(state.fixedExpenses, change.upserted);
              stateUpdated = true;
            }
            if (stateUpdated) {
              await idbSet(STATE_KEY, sanitizeState(state));
              renderAll();
            }
          } else if (type === 'variableExpenses') {
            if (change.removed && change.removed.length > 0) {
              const rmSet = new Set(change.removed);
              const beforeCount = state.variableExpenses.length;
              state.variableExpenses = state.variableExpenses.filter(e => !rmSet.has(e.id));
              if (state.variableExpenses.length !== beforeCount) stateUpdated = true;
            }
            if (change.upserted && change.upserted.length > 0) {
              state.variableExpenses = mergeTransactions(state.variableExpenses, change.upserted);
              stateUpdated = true;
            }
            if (stateUpdated) {
              await idbSet(STATE_KEY, sanitizeState(state));
              renderAll();
            }
          } else if (type === 'settings' && change.settings) {
            state.settings = { ...state.settings, ...change.settings };
            await idbSet(STATE_KEY, sanitizeState(state));
            renderAll();
          }
        });

        // Load cloud state and merge.
        let cloudData = null;
        if (navigator.onLine) {
          try {
            cloudData = await loadCloudState();
            if (cloudData) {
              // Merge cloud data into local state.
              state.transactions    = mergeTransactions(state.transactions, cloudData.transactions || []);
              state.presets         = mergePresets(state.presets, cloudData.presets || []);
              state.fixedExpenses   = mergeTransactions(state.fixedExpenses, cloudData.fixedExpenses || []);
              state.variableExpenses = mergeTransactions(state.variableExpenses, cloudData.variableExpenses || []);
              if (cloudData.settings) state.settings = {...state.settings, ...cloudData.settings};
              await idbSet(STATE_KEY, sanitizeState(state));
            }
          } catch(e) {
            console.warn('[MOX] Cloud load failed, using local data:', e.message);
          }
        }

        // First-time migration: offer transferring this device's local
        // (guest) data — only with explicit consent, never silently.
        const alreadyMigrated = await isMigrated(user.uid, idbGet);
        const cloudEmpty = !(cloudData?.transactions?.length);

        if (!alreadyMigrated && cloudEmpty) {
          const legacyState = (await readLegacyIndexedDB('mox-v4-db')) || (await readLegacyIndexedDB('mox-v2-db'));
          const legacyCount = (legacyState?.transactions?.length || 0) + (legacyState?.presets?.length || 0)
            + (legacyState?.fixedExpenses?.length || 0) + (legacyState?.variableExpenses?.length || 0);

          if (legacyCount > 0) {
            // Show migration dialog with full retry loop
            await showMigrationDialog(legacyState, user, async (dlg) => {
              const errEl = dlg.querySelector('#moxMigrationError');
              if (errEl) errEl.classList.add('hidden');
              try {
                state.transactions     = mergeTransactions(state.transactions || [], legacyState.transactions || []);
                state.presets          = mergePresets(state.presets || [], legacyState.presets || []);
                state.fixedExpenses    = mergeTransactions(state.fixedExpenses || [], legacyState.fixedExpenses || []);
                state.variableExpenses = mergeTransactions(state.variableExpenses || [], legacyState.variableExpenses || []);
                await saveState('legacy-consent-merge');
                await runMigration(state, user.uid, idbGet, idbSet, createSafetySnapshot, sanitizeState);
                closeMigrationDialog();
                renderAll();
                renderAccountTab();
                toast('✓ تمت المزامنة السحابية بنجاح! جميع بياناتك محفوظة الآن في حسابك.', 'success', 6000);
              } catch(e) {
                console.error('[MOX Migration]', e);
                showMigrationError('تعذر نقل بعض البيانات. لم يتم حذف بيانات الجهاز ويمكنك المحاولة مرة أخرى.', e);
              }
            });
          }
        }
        // Push any operations deferred while offline/signed out.
        flushPendingSyncOps();
      } else {
        stopCloudSync();
      }

      // Render user profile in sidebar (works for both user and guest).
      renderUserProfile(user, handleLogout, () => showLoginScreen());

      // Sync status listener (replace any previous subscription to avoid stacking).
      if (_unsubSyncStatus) _unsubSyncStatus();
      _unsubSyncStatus = onSyncStatusChange(() => {
        renderSyncStatus();
      });

      bindEvents();
      renderAll();
      renderSyncStatus();
      renderReportRangeButtons();
      reportRangeQuick('month');
      // Every launch opens on the cashier with the cart showing (phone and desktop); #mox1 links still open mox 1.
      setCashierTab('cart');
      setMobileInputTab('cart');
      goView(location.hash === '#mox1' ? 'mox1' : 'add');
      // Signed in: load mox 1 quietly so iPhone messages are recorded while any screen is open.
      if (getCurrentUser()) setTimeout(() => { if (!$('mox1Frame').hasAttribute('src')) openMox1(); }, 1200);

      // Date pill.
      const todayPill = $('todayPill');
      if (todayPill) todayPill.textContent = new Date().toLocaleDateString('ar-EG',{weekday:'long',day:'numeric',month:'long'});

      // Service Worker registration (exclude file: protocol).
      if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }
    } finally {
      _isStartingApp = false;
    }
  }

  async function init() {
    document.title = APP_NAME;

    // Set default date inputs.
    const addDateEl   = $('addDate');
    const manualDateEl = $('manualDate');
    if (addDateEl)   addDateEl.value   = todayISO();
    if (manualDateEl) manualDateEl.value = todayISO();

    // Start immediately in local mode so the site opens smoothly without any barrier!
    try {
      await startApp(null);
    } catch(err) {
      console.error('[MOX] Local startup error:', err);
    }

    // Network monitor.
    initNetworkMonitor(
      async () => {
        renderSyncStatus();
        flushPendingSyncOps(); // auto-upload changes saved while offline
      },
      () => {
        renderSyncStatus();
      }
    );

    // Immediately present the dual choice (Local Mode vs Google Login)
    showLoginScreen(() => {
      toast('أنت الآن في الوضع المحلي. جميع بياناتك محفوظة على جهازك.');
    });

    // Initialize Firebase Auth in background
    try {
      await initAuth(async (user) => {
        if (user) {
          hideLoginScreen();
          try {
            await startApp(user);
          } catch(e) {
            console.error('[MOX] startApp with user failed:', e);
            toast('حدث خطأ أثناء تحميل بيانات السحابة.','error',4000);
          }
        }
      });
    } catch(err) {
      console.warn('[MOX Auth] Background auth init error:', err);
    }
  }

  document.addEventListener('DOMContentLoaded', init);

})();
