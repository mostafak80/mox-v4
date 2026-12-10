// ============================================================
// cloud-sync.js — Firestore Cloud Synchronization for MOX-V4
// ============================================================
// Architecture:
//   IndexedDB  ←→  cloud-sync.js  ←→  Firestore
//
// Every user's data lives under: users/{uid}/...
// Collections per user:
//   transactions/{id}
//   presets/{id}
//   fixedExpenses/{id}
//   variableExpenses/{id}
//   closings/{id}
//   audit/{id}
//   settings/main     (single document)
//   meta/sync         (last sync timestamp etc.)
// ============================================================

import { getFirebaseDb } from './firebase.js';
import { FIRESTORE_REALTIME, MIGRATION_BATCH_SIZE } from './firebase-config.js';
import {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  writeBatch, serverTimestamp, onSnapshot, query, orderBy, limit,
  Timestamp
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

// ============================================================
// Sync Status
// ============================================================

export const SyncStatus = {
  ONLINE:   'online',
  OFFLINE:  'offline',
  SYNCING:  'syncing',
  ERROR:    'error',
  PENDING:  'pending',
};

let _status = SyncStatus.OFFLINE;
let _pendingCount = 0;
let _statusListeners = [];
let _realtimeUnsub = null;

export function onSyncStatusChange(fn) { _statusListeners.push(fn); return () => { _statusListeners = _statusListeners.filter(f => f !== fn); }; }
function setSyncStatus(status, pending = _pendingCount) {
  _status = status;
  _pendingCount = pending;
  _statusListeners.forEach(fn => fn(status, pending));
}
export function getSyncStatus() { return { status: _status, pendingCount: _pendingCount }; }

/** Report the app-level deferred-operations queue size (offline pending syncs). */
export function setPendingCount(count) {
  const n = Math.max(0, count | 0);
  if (n > 0) {
    setSyncStatus(SyncStatus.PENDING, n);
  } else if (_status === SyncStatus.PENDING) {
    setSyncStatus(SyncStatus.ONLINE, 0);
  } else {
    _pendingCount = 0;
  }
}

// ============================================================
// Firestore Path Helpers  (all paths are scoped to uid)
// ============================================================

export function cleanDocId(id) {
  return String(id || '').trim().replace(/[\/\s#?\[\]]/g, '_');
}

function userRef(uid)                    { return doc(_db, 'users', uid); }
function colRef(uid, col)                { return collection(_db, 'users', uid, col); }
function docRef(uid, col, id)            { return doc(_db, 'users', uid, col, cleanDocId(id)); }
function settingsDocRef(uid)             { return doc(_db, 'users', uid, 'settings', 'main'); }
function metaSyncRef(uid)                { return doc(_db, 'users', uid, 'meta', 'sync'); }

let _db = null;
let _uid = null;
let _realtimeUnsubs = [];
let _onRemoteChangeCallback = null;

/**
 * Initialize cloud sync for the given Firebase UID.
 * Must be called after the user signs in.
 */
export async function initCloudSync(uid, onRemoteChange = null) {
  _db  = await getFirebaseDb();
  _uid = uid;

  if (onRemoteChange) {
    _onRemoteChangeCallback = onRemoteChange;
  }

  // Start real-time listeners for all collections if enabled.
  if (FIRESTORE_REALTIME && _onRemoteChangeCallback) {
    _startRealtimeListeners(_onRemoteChangeCallback);
  }

  setSyncStatus(SyncStatus.ONLINE, 0);
}

export function stopCloudSync() {
  _stopRealtimeListeners();
  _db  = null;
  _uid = null;
  _onRemoteChangeCallback = null;
  setSyncStatus(SyncStatus.OFFLINE, 0);
}

// ============================================================
// Read Operations
// ============================================================

/**
 * Load all user data from Firestore.
 * Returns a state-compatible object (same shape as app.js state).
 */
export async function loadCloudState() {
  if (!_db || !_uid) return null;
  try {
    const [
      transactions, presets, fixedExpenses,
      variableExpenses, closings, audit, settings
    ] = await Promise.all([
      _getDocs('transactions'),
      _getDocs('presets'),
      _getDocs('fixedExpenses'),
      _getDocs('variableExpenses'),
      _getDocs('closings'),
      _getDocs('audit'),
      _getSettings(),
    ]);
    return { transactions, presets, fixedExpenses, variableExpenses, closings, audit, settings };
  } catch (err) {
    console.error('[MOX Sync] loadCloudState failed:', err);
    return null;
  }
}

async function _getDocs(colName) {
  const snap = await getDocs(colRef(_uid, colName));
  return snap.docs.map(d => _fromFirestore(d.data()));
}

async function _getSettings() {
  try {
    const snap = await getDoc(settingsDocRef(_uid));
    return snap.exists() ? _fromFirestore(snap.data()) : null;
  } catch { return null; }
}

// ============================================================
// Write Operations — Individual Records
// ============================================================

export async function syncTransaction(t) {
  if (!_db || !_uid) { _pendingCount++; return; }
  await _setDoc('transactions', t.id, _toFirestore(t));
}

export async function syncDeleteTransaction(id) {
  if (!_db || !_uid) return;
  await deleteDoc(docRef(_uid, 'transactions', id));
}

export async function syncPreset(p) {
  if (!_db || !_uid) { _pendingCount++; return; }
  await _setDoc('presets', p.id, _toFirestore(p));
}

export async function syncDeletePreset(id) {
  if (!_db || !_uid) return;
  await deleteDoc(docRef(_uid, 'presets', id));
}

export async function syncFixedExpense(e) {
  if (!_db || !_uid) { _pendingCount++; return; }
  await _setDoc('fixedExpenses', e.id, _toFirestore(e));
}

export async function syncDeleteFixedExpense(id) {
  if (!_db || !_uid) return;
  await deleteDoc(docRef(_uid, 'fixedExpenses', id));
}

export async function syncVariableExpense(e) {
  if (!_db || !_uid) { _pendingCount++; return; }
  await _setDoc('variableExpenses', e.id, _toFirestore(e));
}

export async function syncDeleteVariableExpense(id) {
  if (!_db || !_uid) return;
  await deleteDoc(docRef(_uid, 'variableExpenses', id));
}

export async function syncSettings(settings) {
  if (!_db || !_uid) return;
  await setDoc(settingsDocRef(_uid), { ..._toFirestore(settings), _syncedAt: serverTimestamp() }, { merge: true });
}

export async function syncAuditEntry(entry) {
  if (!_db || !_uid) return;
  await _setDoc('audit', entry.id, _toFirestore(entry));
}

// ============================================================
// Batch Write — used for migration and bulk operations
// ============================================================

/**
 * Upload an entire state snapshot to Firestore using batched writes.
 * Designed for initial migration — safe, chunked, no overwrites.
 * @param {object} state - sanitized MOX state
 * @param {function} onProgress - called with (uploaded, total)
 */
export async function uploadFullState(state, onProgress) {
  if (!_db || !_uid) throw new Error('Firestore not initialized');

  setSyncStatus(SyncStatus.SYNCING);

  // 1. Gather all collections safely
  const rawRecords = [
    ...(state.transactions || []).map((r, i) => ({ col: 'transactions', id: r.id || `tx_${i}`, data: r })),
    ...(state.presets || []).map((r, i) => ({ col: 'presets', id: r.id || `preset_${i}`, data: r })),
    ...(state.fixedExpenses || []).map((r, i) => ({ col: 'fixedExpenses', id: r.id || `fx_${i}`, data: r })),
    ...(state.variableExpenses || []).map((r, i) => ({ col: 'variableExpenses', id: r.id || `vx_${i}`, data: r })),
    ...(state.closings || []).map((r, i) => ({ col: 'closings', id: r.id || `c_${i}_${Date.now()}`, data: r })),
    ...(state.audit || []).slice(-100).map((r, i) => ({ col: 'audit', id: r.id || `audit_${i}`, data: r })),
  ];

  // 2. Sanitize document IDs and deduplicate per collection
  const seen = new Set();
  const records = [];
  rawRecords.forEach((r, idx) => {
    let cleanId = String(r.id || '').trim().replace(/[\/\s#?\[\]]/g, '_');
    if (!cleanId) cleanId = `${r.col}_${idx}_${Date.now()}`;
    const key = `${r.col}/${cleanId}`;
    if (!seen.has(key)) {
      seen.add(key);
      records.push({
        col: r.col,
        id: cleanId,
        data: { ...r.data, id: cleanId }
      });
    }
  });

  const total = records.length;
  let uploaded = 0;
  const batchSize = MIGRATION_BATCH_SIZE || 50;

  // 3. Upload in resilient chunks with individual fallback
  for (let i = 0; i < records.length; i += batchSize) {
    const chunk = records.slice(i, i + batchSize);
    try {
      const batch = writeBatch(_db);
      chunk.forEach(({ col, id, data }) => {
        batch.set(docRef(_uid, col, id), _toFirestore(data), { merge: true });
      });
      await batch.commit();
      uploaded += chunk.length;
    } catch (batchErr) {
      console.warn(`[MOX Sync] Batch write at chunk ${i} failed:`, batchErr);
      // Fast-fail if permission-denied or unauthenticated
      if (batchErr.code === 'permission-denied' || batchErr.message?.includes('permission')) {
        setSyncStatus(SyncStatus.ERROR);
        throw batchErr;
      }
      // Fallback: commit items one-by-one so a single faulty item doesn't fail the rest
      for (const item of chunk) {
        try {
          await setDoc(docRef(_uid, item.col, item.id), _toFirestore(item.data), { merge: true });
          uploaded++;
        } catch (itemErr) {
          console.error(`[MOX Sync] Individual write failed for ${item.col}/${item.id}:`, itemErr);
          if (itemErr.code === 'permission-denied') {
            setSyncStatus(SyncStatus.ERROR);
            throw itemErr;
          }
        }
      }
    }
    if (onProgress) onProgress(uploaded, total);
  }

  // 4. Save settings and sync metadata safely
  try {
    if (state.settings) {
      await setDoc(settingsDocRef(_uid), { ..._toFirestore(state.settings), _syncedAt: serverTimestamp() }, { merge: true });
    }
    await setDoc(metaSyncRef(_uid), {
      lastSyncAt: serverTimestamp(),
      migratedAt: serverTimestamp(),
      totalRecords: total,
      uid: _uid,
    }, { merge: true });
  } catch (err) {
    console.warn('[MOX Sync] Non-critical meta sync failed:', err);
  }

  setSyncStatus(SyncStatus.ONLINE, 0);
  return total;
}

/**
 * Sync a batch of transactions (e.g., after cashier save).
 */
export async function syncTransactionBatch(transactions, presets = []) {
  if (!_db || !_uid || !transactions.length) return;
  const database = _db, userId = _uid;
  const records = [
    ...transactions.map(row => ({ ref: docRef(userId, 'transactions', row.id), row, merge: false })),
    ...presets.map(row => ({ ref: docRef(userId, 'presets', row.id), row, merge: true }))
  ];
  if (navigator.onLine) setSyncStatus(SyncStatus.SYNCING);
  try {
    for (let start = 0; start < records.length; start += 400) {
      if (_uid !== userId || _db !== database) return;
      const batch = writeBatch(database);
      records.slice(start, start + 400).forEach(({ ref, row, merge }) => {
        batch.set(ref, _toFirestore(row), { merge });
      });
      await batch.commit();
    }
    if (_uid === userId && _db === database) setSyncStatus(SyncStatus.ONLINE, 0);
  } catch (err) {
    console.error('[MOX Sync] syncTransactionBatch failed:', err);
    setSyncStatus(SyncStatus.ERROR, transactions.length);
    throw err;
  }
}

/**
 * Sync multiple preset updates in a single batch.
 */
export async function syncPresetBatch(presets) {
  if (!_db || !_uid || !presets.length) return;
  const batch = writeBatch(_db);
  presets.forEach(p => batch.set(docRef(_uid, 'presets', p.id), _toFirestore(p), { merge: true }));
  await batch.commit();
}

export function createMox1CloudBridge(uid) {
  const database = _db;
  if (!database || _uid !== uid) return null;
  const collectionRef = collection(database, 'users', uid, 'mox1Ledger');
  const isCurrentUser = () => _uid === uid && _db === database;
  return {
    subscribe(receive, onError) {
      let initial = true;
      return onSnapshot(collectionRef, { includeMetadataChanges: true }, snapshot => {
        if (!isCurrentUser() || snapshot.metadata.fromCache) return;
        const documents = initial ? snapshot.docs : snapshot.docChanges({ includeMetadataChanges: true }).map(change => change.doc);
        const records = documents.filter(item => item.exists() && !item.metadata.hasPendingWrites).map(item => item.data());
        if (initial || records.length) receive(records);
        initial = false;
      }, onError);
    },
    async write(records) {
      if (!isCurrentUser()) throw new Error('mox 1 account changed');
      const refs = await Promise.all(records.map(async record => {
        // Each revision is immutable. Retried uploads have the same ID, while
        // an older offline write cannot overwrite a newer edit or deletion.
        const key = JSON.stringify([record.key, record.revision.at, record.revision.id]);
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
        const id = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
        return doc(collectionRef, id);
      }));
      if (!isCurrentUser()) throw new Error('mox 1 account changed');
      const batch = writeBatch(database);
      records.forEach((record, index) => batch.set(refs[index], _toFirestore(record)));
      await batch.commit();
    },
    // Bank messages sent by the owner's iPhone Shortcut, waiting to be recorded.
    inbox: {
      subscribe(receive, onError) {
        return onSnapshot(collection(database, 'users', uid, 'mox1Inbox'), snapshot => {
          if (!isCurrentUser() || snapshot.metadata.fromCache) return;
          receive(snapshot.docs.map(item => {
            const data = item.data();
            return { id: item.id, text: String(data.text || ''), receivedAt: String(data.receivedAt || ''), source: String(data.source || '') };
          }));
        }, onError);
      },
      async remove(ids) {
        if (!isCurrentUser()) throw new Error('mox 1 account changed');
        const batch = writeBatch(database);
        for (const id of ids) batch.delete(doc(database, 'users', uid, 'mox1Inbox', String(id)));
        await batch.commit();
      },
      async readKey() {
        const snapshot = await getDoc(doc(database, 'users', uid, 'mox1Config', 'inbox'));
        return snapshot.exists() ? String(snapshot.data().key || '') : '';
      },
      async saveKey(key) {
        if (!isCurrentUser()) throw new Error('mox 1 account changed');
        await setDoc(doc(database, 'users', uid, 'mox1Config', 'inbox'), { key: String(key), createdAt: new Date().toISOString() });
      },
      uid
    }
  };
}

// ============================================================
// Real-time Listeners (Instant Bidirectional Multi-Device Sync)
// ============================================================

function _stopRealtimeListeners() {
  _realtimeUnsubs.forEach(unsub => {
    try { if (typeof unsub === 'function') unsub(); } catch (e) {}
  });
  _realtimeUnsubs = [];
}

function _startRealtimeListeners(onRemoteChange) {
  _stopRealtimeListeners();
  if (!_db || !_uid) return;

  const unsubs = [];

  // 1. Transactions Collection Listener (Adds, Edits, Deletes)
  try {
    let isInitialTx = true;
    const unsubTx = onSnapshot(
      colRef(_uid, 'transactions'),
      (snap) => {
        if (snap.metadata.hasPendingWrites) return; // Ignore local optimistic writes

        const upserted = [];
        const removed  = [];

        snap.docChanges().forEach(change => {
          const docId = cleanDocId(change.doc.id);
          if (change.type === 'removed') {
            removed.push(docId);
          } else {
            const data = _fromFirestore(change.doc.data());
            if (!data.id) data.id = docId;
            upserted.push(data);
          }
        });

        const isLive = !isInitialTx;
        isInitialTx = false;

        if (upserted.length > 0 || removed.length > 0) {
          console.log(`[MOX Sync] Real-time transactions: ${upserted.length} upserted, ${removed.length} removed (isLive: ${isLive})`);
          onRemoteChange('transactions', { upserted, removed, isLive });
        }
      },
      (err) => console.error('[MOX Sync] Real-time transactions listener error:', err)
    );
    unsubs.push(unsubTx);
  } catch (err) {
    console.error('[MOX Sync] Failed to attach transactions listener:', err);
  }

  // 2. Presets Collection Listener
  try {
    let isInitialPresets = true;
    const unsubPresets = onSnapshot(
      colRef(_uid, 'presets'),
      (snap) => {
        if (snap.metadata.hasPendingWrites) return;

        const upserted = [];
        const removed  = [];

        snap.docChanges().forEach(change => {
          const docId = cleanDocId(change.doc.id);
          if (change.type === 'removed') {
            removed.push(docId);
          } else {
            const data = _fromFirestore(change.doc.data());
            if (!data.id) data.id = docId;
            upserted.push(data);
          }
        });

        const isLive = !isInitialPresets;
        isInitialPresets = false;

        if (upserted.length > 0 || removed.length > 0) {
          onRemoteChange('presets', { upserted, removed, isLive });
        }
      },
      (err) => console.error('[MOX Sync] Real-time presets listener error:', err)
    );
    unsubs.push(unsubPresets);
  } catch (err) {
    console.error('[MOX Sync] Failed to attach presets listener:', err);
  }

  // 3. Fixed Expenses Collection Listener
  try {
    let isInitialFixed = true;
    const unsubFixed = onSnapshot(
      colRef(_uid, 'fixedExpenses'),
      (snap) => {
        if (snap.metadata.hasPendingWrites) return;

        const upserted = [];
        const removed  = [];

        snap.docChanges().forEach(change => {
          const docId = cleanDocId(change.doc.id);
          if (change.type === 'removed') {
            removed.push(docId);
          } else {
            const data = _fromFirestore(change.doc.data());
            if (!data.id) data.id = docId;
            upserted.push(data);
          }
        });

        const isLive = !isInitialFixed;
        isInitialFixed = false;

        if (upserted.length > 0 || removed.length > 0) {
          onRemoteChange('fixedExpenses', { upserted, removed, isLive });
        }
      },
      (err) => console.error('[MOX Sync] Real-time fixedExpenses listener error:', err)
    );
    unsubs.push(unsubFixed);
  } catch (err) {
    console.error('[MOX Sync] Failed to attach fixedExpenses listener:', err);
  }

  // 4. Variable Expenses Collection Listener
  try {
    let isInitialVar = true;
    const unsubVar = onSnapshot(
      colRef(_uid, 'variableExpenses'),
      (snap) => {
        if (snap.metadata.hasPendingWrites) return;

        const upserted = [];
        const removed  = [];

        snap.docChanges().forEach(change => {
          const docId = cleanDocId(change.doc.id);
          if (change.type === 'removed') {
            removed.push(docId);
          } else {
            const data = _fromFirestore(change.doc.data());
            if (!data.id) data.id = docId;
            upserted.push(data);
          }
        });

        const isLive = !isInitialVar;
        isInitialVar = false;

        if (upserted.length > 0 || removed.length > 0) {
          onRemoteChange('variableExpenses', { upserted, removed, isLive });
        }
      },
      (err) => console.error('[MOX Sync] Real-time variableExpenses listener error:', err)
    );
    unsubs.push(unsubVar);
  } catch (err) {
    console.error('[MOX Sync] Failed to attach variableExpenses listener:', err);
  }

  // 5. Settings Document Listener
  try {
    let isInitialSettings = true;
    const unsubSettings = onSnapshot(
      settingsDocRef(_uid),
      (snap) => {
        if (snap.metadata.hasPendingWrites) return;
        if (!snap.exists()) return;
        const isLive = !isInitialSettings;
        isInitialSettings = false;
        const newSettings = _fromFirestore(snap.data());
        onRemoteChange('settings', { settings: newSettings, isLive });
      },
      (err) => console.error('[MOX Sync] Real-time settings listener error:', err)
    );
    unsubs.push(unsubSettings);
  } catch (err) {
    console.error('[MOX Sync] Failed to attach settings listener:', err);
  }

  _realtimeUnsubs = unsubs;
}

/**
 * Permanently delete all transaction documents from Firestore when user clears data.
 */
export async function syncClearAllTransactions() {
  if (!_db || !_uid) return;
  try {
    const snap = await getDocs(colRef(_uid, 'transactions'));
    const batchSize = 100;
    for (let i = 0; i < snap.docs.length; i += batchSize) {
      const batch = writeBatch(_db);
      const chunk = snap.docs.slice(i, i + batchSize);
      chunk.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
  } catch (e) {
    console.error('[MOX Sync] syncClearAllTransactions failed:', e);
  }
}

// ============================================================
// Sync Meta
// ============================================================

export async function getLastSyncMeta() {
  if (!_db || !_uid) return null;
  try {
    const snap = await getDoc(metaSyncRef(_uid));
    return snap.exists() ? snap.data() : null;
  } catch { return null; }
}

export async function updateSyncMeta(fields) {
  if (!_db || !_uid) return;
  await setDoc(metaSyncRef(_uid), { ...fields, lastSyncAt: serverTimestamp() }, { merge: true });
}

// ============================================================
// Merge Helpers — prevent duplicates
// ============================================================

/**
 * Merge incoming remote transactions into local state.
 * Uses updatedAt (last-write-wins for non-conflicting edits).
 * Never duplicates by id.
 */
export function mergeTransactions(local, remote) {
  const map = new Map(local.map(t => [t.id, t]));
  remote.forEach(r => {
    const existing = map.get(r.id);
    if (!existing) {
      map.set(r.id, r);
    } else {
      // Keep the version with the later updatedAt.
      const localTs = new Date(existing.updatedAt || 0).getTime();
      const remoteTs = new Date(r.updatedAt || 0).getTime();
      if (remoteTs > localTs) map.set(r.id, r);
    }
  });
  return [...map.values()];
}

/**
 * Merge remote presets into local presets.
 */
export function mergePresets(local, remote) {
  return mergeTransactions(local, remote); // same merge logic
}

// ============================================================
// Network Status Detection
// ============================================================

export function initNetworkMonitor(onOnline, onOffline) {
  window.addEventListener('online', () => {
    setSyncStatus(SyncStatus.PENDING);
    onOnline();
  });
  window.addEventListener('offline', () => {
    setSyncStatus(SyncStatus.OFFLINE);
    onOffline();
  });
  if (!navigator.onLine) setSyncStatus(SyncStatus.OFFLINE);
}

// ============================================================
// Firestore Serialization Helpers
// ============================================================

function _toFirestore(obj) {
  if (!obj || typeof obj !== 'object') return obj ?? null;
  try {
    return JSON.parse(JSON.stringify(obj, (k, v) => (v === undefined ? null : v)));
  } catch {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = v === undefined ? null : v;
    }
    return out;
  }
}

function _fromFirestore(data) {
  // Convert Firestore Timestamps to ISO strings.
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v.toDate === 'function') {
      out[k] = v.toDate().toISOString();
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function _setDoc(col, id, data) {
  await setDoc(docRef(_uid, col, id), data, { merge: true });
}
