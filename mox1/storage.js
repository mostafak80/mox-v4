import { DEFAULT_SETTINGS, FALLBACK_RATES, number } from './engine.js?v=34';

const scope = window.frameElement?.dataset.storageScope || 'mox-v4-db';
const key = `mox1-workspace-v1:${scope}`;
const storeName = 'workspaces';
let databasePromise;
export const newId = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const empty = () => ({
  history: [],
  deletedStack: [],
  settings: { ...DEFAULT_SETTINGS },
  exchange: null,
  draft: { text: '', entries: [], skipped: [] },
  prefs: cleanPrefs()
});

// Device-only preferences: low-balance alert, dismissed balance-gap warnings, last iPhone delivery.
export function cleanPrefs(prefs) {
  const low = number(prefs?.lowBalance);
  return {
    lowBalance: low !== null && low >= 0 ? low : null,
    dismissedGaps: Array.isArray(prefs?.dismissedGaps) ? prefs.dismissedGaps.filter(value => typeof value === 'string').slice(-200) : [],
    // "Ignore all": warnings whose later message is at or before this operation time stay hidden.
    gapsIgnoredThrough: Number.isFinite(prefs?.gapsIgnoredThrough) ? prefs.gapsIgnoredThrough : null,
    inboxLast: Number.isFinite(prefs?.inboxLast?.at) ? { at: prefs.inboxLast.at, count: Number(prefs.inboxLast.count) || 0 } : null
  };
}

function objects(items) {
  return Array.isArray(items) ? items.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
}

function validHistory(items) {
  return objects(items).filter(item => ['add', 'deduct'].includes(item.type) && number(item.fixedSAR) !== null)
    .map(item => ({ ...item, id: String(item.id || newId()) }));
}

function settingsWith(data, base = DEFAULT_SETTINGS) {
  const sarToEgp = number(data?.sarToEgp);
  const egpPerUsd = number(data?.egpPerUsd);
  return {
    sarToEgp: sarToEgp > 0 ? sarToEgp : base.sarToEgp,
    egpPerUsd: egpPerUsd > 0 ? egpPerUsd : base.egpPerUsd
  };
}

export function validatedRates(rates) {
  const supported = Object.fromEntries(Object.keys(FALLBACK_RATES).map(code => [code, number(rates?.[code])]));
  if (supported.EGP <= 0 || supported.SAR <= 0) return null;
  return Object.fromEntries(Object.entries(supported).filter(([, value]) => value > 0));
}

function cleanDraft(draft) {
  return {
    text: typeof draft?.text === 'string' ? draft.text.slice(0, 300_000) : '',
    entries: objects(draft?.entries).filter(row => number(row.amount) > 0 && typeof row.currency === 'string'),
    skipped: Array.isArray(draft?.skipped) ? draft.skipped.filter(value => typeof value === 'string') : []
  };
}

function cleanStack(stack) {
  return objects(stack).map(batch => ({ ...batch, id: String(batch.id || newId()), items: validHistory(batch.items) }))
    .filter(batch => batch.items.length).slice(-20);
}

function openDatabase() {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open('mox1-workspace', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return databasePromise;
}

function cleanWorkspace(stored) {
  if (!stored) return empty();
  return {
    history: validHistory(stored.history),
    deletedStack: cleanStack(stored.deletedStack),
    settings: settingsWith(stored.settings),
    exchange: stored.exchange && validatedRates(stored.exchange.rates) ? stored.exchange : null,
    draft: cleanDraft(stored.draft),
    prefs: cleanPrefs(stored.prefs),
    ...(stored.cloud && { cloud: stored.cloud })
  };
}

export async function loadWorkspace() {
  const database = await openDatabase();
  const saved = await new Promise((resolve, reject) => {
    const read = database.transaction(storeName).objectStore(storeName).get(key);
    read.onsuccess = () => resolve(read.result);
    read.onerror = () => reject(read.error);
  });
  if (saved !== undefined) return cleanWorkspace(saved);

  const legacy = JSON.parse(localStorage.getItem(key) || 'null');
  if (!legacy) return empty();
  return updateWorkspace(current => current || cleanWorkspace(legacy));
}

export async function updateWorkspace(update) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    const read = store.get(key);
    let next, updateError;
    read.onsuccess = () => {
      try {
        next = update(read.result);
        store.put(next, key);
      } catch (error) {
        updateError = error;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(next);
    transaction.onabort = () => reject(updateError || transaction.error || new Error('Workspace save aborted'));
  });
}

export function createBackup(state) {
  return {
    appName: 'MOX-V1 Backup',
    version: 2,
    exportedAt: new Date().toISOString(),
    data: {
      history: state.history,
      deletedStack: state.deletedStack,
      rateSARToEGP: state.settings.sarToEgp,
      rateEGPForSAR: state.settings.egpPerUsd,
      lastResults: state.draft.entries,
      draftText: state.draft.text,
      skipped: state.draft.skipped
    }
  };
}

export function readBackup(backup) {
  const data = backup?.data || backup?.localStorageSnapshot || backup;
  if (!Array.isArray(data?.history) && !Array.isArray(data?.lastResults)) throw new Error('Unrecognized MOX 1 backup');
  return { ...data, draftText: data.draftText ?? backup?.currentForm?.bankMessages };
}

export function mergeBackup(state, data) {
  const existing = new Set(state.history.map(record => record.id));
  const added = validHistory(data.history).filter(record => {
    if (existing.has(record.id)) return false;
    existing.add(record.id);
    return true;
  });
  const settings = settingsWith({ sarToEgp: data.rateSARToEGP, egpPerUsd: data.rateEGPForSAR }, state.settings);
  const retired = new Set(state.deletedStack.map(batch => batch.id).filter(Boolean));
  const deletedStack = cleanStack([
    ...cleanStack(data.deletedStack).filter(batch => !batch.id || !retired.has(batch.id)),
    ...state.deletedStack
  ]);
  const importingDraft = cleanDraft({
    text: data.draftText,
    entries: data.lastResults,
    skipped: data.skipped
  });
  const draft = state.draft.text || state.draft.entries.length ? state.draft : importingDraft;
  const rates = validatedRates(data.rates);
  return {
    added: added.length,
    state: {
      ...state,
      history: [...state.history, ...added],
      deletedStack,
      settings,
      draft,
      exchange: state.exchange || (rates ? { rates, source: 'imported', asOf: 0, next: 0 } : null)
    }
  };
}
