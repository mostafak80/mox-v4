const SETTING_KEY = 'settings';
const historyKey = id => `history:${id}`;
const seedRevision = { at: 0, id: '' };
const historyFields = [
  'id', 'batchId', 'source', 'type', 'savedAt', 'savedDay', 'operationDate', 'merchant', 'note',
  'amount', 'currency', 'card', 'account', 'channel', 'country', 'liveEGP', 'liveSAR',
  'fixedEGP', 'fixedSAR', 'sarToEGPRate', 'fxFee', 'vatSAR', 'operationFeeSAR', 'dueSAR',
  'dueSAROriginal', 'dueSARSource', 'remainingBalanceSAR', 'duplicateCount', 'duplicateKey',
  'isDuplicate', 'manualId', 'restoredAt', 'editedAt'
];

export function compareRevision(a, b) {
  return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function validRevision(value) {
  return Number.isSafeInteger(value?.at) && value.at >= 0 && typeof value.id === 'string';
}

function settings(value) {
  const { sarToEgp, egpPerUsd } = value || {};
  if (![sarToEgp, egpPerUsd].every(rate => Number.isFinite(rate) && rate > 0)) return null;
  return { sarToEgp, egpPerUsd };
}

function ledgerRow(row) {
  return Object.fromEntries(historyFields.filter(field => row[field] !== undefined).map(field => [field, row[field]]));
}

function entryChanges(id, row, revision) {
  return { key: historyKey(id), revision, row: row ? ledgerRow(row) : null };
}

function queue(state, records) {
  if (!records.length) return state;
  const { pending, revisions } = state.cloud;
  const next = { ...state, cloud: { pending: { ...pending }, revisions: { ...revisions } } };
  for (const record of records) {
    const previous = revisions[record.key];
    if (record.revision.at && previous?.at >= record.revision.at) {
      record.revision = { ...record.revision, at: previous.at + 1 };
    }
    next.cloud.revisions[record.key] = record.revision;
    next.cloud.pending[record.key] = record;
  }
  return next;
}

export function seedCloudState(state, defaults) {
  if (state.cloud) return state;
  const seeded = { ...state, cloud: { pending: {}, revisions: {} } };
  const records = state.history.map(row => entryChanges(row.id, row, seedRevision));
  if (state.settings.sarToEgp !== defaults.sarToEgp || state.settings.egpPerUsd !== defaults.egpPerUsd) {
    records.push({ key: SETTING_KEY, revision: seedRevision, settings: state.settings });
  }
  return queue(seeded, records);
}

export function trackCloudChanges(before, next, revision) {
  const records = [];
  if (before.history !== next.history) {
    const previous = new Map(before.history.map(row => [row.id, row]));
    for (const row of next.history) {
      if (previous.get(row.id) !== row) records.push(entryChanges(row.id, row, revision));
      previous.delete(row.id);
    }
    for (const id of previous.keys()) records.push(entryChanges(id, null, revision));
  }
  if (before.settings.sarToEgp !== next.settings.sarToEgp || before.settings.egpPerUsd !== next.settings.egpPerUsd) {
    records.push({ key: SETTING_KEY, revision, settings: next.settings });
  }
  return queue({ ...next, cloud: before.cloud }, records);
}

export function applyCloudRecords(state, records) {
  const history = new Map(state.history.map(row => [row.id, row]));
  const { revisions, pending } = state.cloud;
  const next = { ...state, cloud: { revisions: { ...revisions }, pending: { ...pending } } };
  let changed = false, historyChanged = false;
  for (const record of records) {
    if (!validRevision(record?.revision) || typeof record.key !== 'string') continue;
    const { key, revision } = record;
    const known = next.cloud.revisions[key];
    if (known) {
      const difference = compareRevision(revision, known);
      if (difference < 0 || (difference === 0 && !(revision.at === 0 && next.cloud.pending[key]))) continue;
    }
    if (key === SETTING_KEY) {
      const value = settings(record.settings);
      if (!value) continue;
      next.settings = value;
    } else if (key.startsWith('history:') && key.length > 'history:'.length) {
      const id = key.slice('history:'.length);
      if (record.row === null) history.delete(id);
      else {
        if (record.row?.id !== id || !['add', 'deduct'].includes(record.row.type)) continue;
        history.set(id, ledgerRow(record.row));
      }
      historyChanged = true;
    } else continue;
    next.cloud.revisions[key] = revision;
    delete next.cloud.pending[key];
    changed = true;
  }
  if (historyChanged) next.history = [...history.values()];
  return changed ? next : state;
}

export function acknowledgeCloudRecords(state, sent) {
  const pending = { ...state.cloud.pending };
  for (const { key, revision } of sent) {
    if (pending[key] && compareRevision(pending[key].revision, revision) === 0) delete pending[key];
  }
  return { ...state, cloud: { ...state.cloud, pending } };
}
