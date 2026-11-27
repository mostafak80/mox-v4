import { DEFAULT_SETTINGS, FALLBACK_RATES, number } from './engine.js';

const scope = window.frameElement?.dataset.storageScope || 'mox-v4-db';
const key = `mox1-workspace-v1:${scope}`;
export const newId = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const empty = () => ({
  history: [],
  deletedStack: [],
  settings: { ...DEFAULT_SETTINGS },
  exchange: null,
  draft: { text: '', entries: [], skipped: [] }
});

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
  return objects(stack).map(batch => ({ ...batch, items: validHistory(batch.items) }))
    .filter(batch => batch.items.length).slice(-20);
}

export function loadWorkspace() {
  const stored = JSON.parse(localStorage.getItem(key) || 'null');
  if (!stored) return empty();
  return {
    history: validHistory(stored.history),
    deletedStack: cleanStack(stored.deletedStack),
    settings: settingsWith(stored.settings),
    exchange: stored.exchange && validatedRates(stored.exchange.rates) ? stored.exchange : null,
    draft: cleanDraft(stored.draft)
  };
}

export function writeWorkspace(state) {
  localStorage.setItem(key, JSON.stringify(state));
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

export function mergeBackup(state, backup) {
  const data = backup?.data || backup?.localStorageSnapshot || backup;
  if (!Array.isArray(data?.history) && !Array.isArray(data?.lastResults)) throw new Error('Unrecognized MOX 1 backup');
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
    text: data.draftText ?? backup?.currentForm?.bankMessages,
    entries: data.lastResults,
    skipped: data.skipped
  });
  const draft = state.draft.text || state.draft.entries.length ? state.draft : importingDraft;
  const rates = validatedRates(data.rates);
  return {
    added: added.length,
    state: {
      history: [...state.history, ...added],
      deletedStack,
      settings,
      draft,
      exchange: state.exchange || (rates ? { rates, source: 'imported', asOf: 0, next: 0 } : null)
    }
  };
}
