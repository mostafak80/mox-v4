import {
  calculate, compareOperations, dayISO, identity, messageKey, number, operationMoment, parseMessages, parseOperationDate, round
} from './engine.js?v=34';

// Ledger rows that came from a bank message (pasted and saved, or sent by the iPhone Shortcut).
export const MESSAGE_SOURCES = new Set(['save_button', 'sms_auto']);

function rememberOccurrence(saved, entry) {
  for (const [index, key] of [[saved.byMessage, messageKey(entry)], [saved.byIdentity, identity(entry)]]) {
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(entry.duplicateCount || 1);
  }
}

export function recordedOccurrences(history) {
  const saved = { byMessage: new Map(), byIdentity: new Map() };
  for (const entry of history) {
    if (MESSAGE_SOURCES.has(entry.source)) rememberOccurrence(saved, entry);
  }
  return saved;
}

export function isRecorded(saved, entry) {
  const ordinal = entry.duplicateCount || 1;
  const balance = number(entry.remaining_balance_sar ?? entry.remainingBalanceSAR);
  const exact = saved.byMessage.get(messageKey(entry));
  if (exact && balance !== null) return true;
  // Fall back to the transaction details only when one side lacks a bank balance.
  const fallback = balance === null ? saved.byIdentity : saved.byMessage;
  const recorded = exact ?? fallback.get(identity(entry));
  return Boolean(recorded && (ordinal === 1 || recorded.has(ordinal)));
}

// A calculated message row (engine.calculate) as it is stored in the ledger.
export function historyRow(row, meta) {
  const duplicateKey = row.currencyMissing ? messageKey(row) : row.duplicateKey;
  return {
    ...meta, operationDate: row.date, merchant: row.merchant, amount: row.amount, currency: row.currency, card: row.card,
    account: row.account, channel: row.channel, country: row.country, liveEGP: row.live_egp, liveSAR: row.live_sar,
    fixedEGP: row.fixed_egp, fixedSAR: row.fixed_sar, fxFee: row.fx_fee, vatSAR: row.vat_sar,
    operationFeeSAR: row.operation_fee_sar, dueSAR: row.due_sar, dueSAROriginal: row.due_sar_original,
    dueSARSource: row.due_sar_source, remainingBalanceSAR: row.remaining_balance_sar,
    duplicateCount: row.duplicateCount || 1, isDuplicate: Boolean(row.isDuplicate), manualId: row.manualId,
    ...(duplicateKey && { duplicateKey })
  };
}

// JPY messages state no SAR total: the bank balance drop since the card's previous message is the charge.
function previousBalance(rows, entry) {
  const moment = parseOperationDate(entry.date);
  let best = null;
  for (const row of rows) {
    if (!MESSAGE_SOURCES.has(row.source) || row.card !== entry.card || (row.account || '') !== (entry.account || '')) continue;
    if (number(row.remainingBalanceSAR) === null || (moment && operationMoment(row).time > moment.time)) continue;
    if (!best || compareOperations(row, best) > 0) best = row;
  }
  return number(best?.remainingBalanceSAR);
}

/**
 * Turns iPhone inbox messages into deduction rows. Row ids derive from the inbox
 * document, so two devices processing the same message produce the same row.
 * Messages already in the ledger (pasted earlier) are skipped; rows that cannot
 * be priced go back for review instead of being guessed.
 */
export function inboxRows(messages, history, { settings, rates, now = new Date() }) {
  const ids = new Set(history.map(row => row.id));
  const recorded = recordedOccurrences(history);
  const savedAt = now.toISOString();
  const savedDay = dayISO(now);
  const rows = [];
  const review = [];
  const ordered = [...messages].sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  for (const message of ordered) {
    parseMessages(message.text).entries.forEach((entry, index) => {
      const id = `sms-${message.id}-${index}`;
      if (ids.has(id) || isRecorded(recorded, entry)) return;
      if (entry.currency === 'JPY' && !entry.amount_check && entry.due_sar_source !== 'balance_diff_jpy' && number(entry.remaining_balance_sar) !== null) {
        const last = previousBalance([...history, ...rows], entry);
        if (last !== null && last > entry.remaining_balance_sar) {
          entry.due_sar = round(last - entry.remaining_balance_sar);
          entry.due_sar_source = 'balance_diff_jpy';
        }
      }
      const calculated = calculate(entry, settings, rates);
      if (!Number.isFinite(calculated.fixed_sar) || calculated.fixed_sar < 0) {
        review.push(entry);
        return;
      }
      rows.push(historyRow(calculated, {
        id, batchId: `sms-${message.id}`, source: 'sms_auto', type: 'deduct', savedAt, savedDay, sarToEGPRate: settings.sarToEgp
      }));
      ids.add(id);
      rememberOccurrence(recorded, entry);
    });
  }
  return { rows, review };
}

/**
 * Bank messages state the card balance left after each purchase. When the balance
 * before a purchase, minus what it cost, is more than the balance after it, a
 * deduction between the two messages never reached the ledger.
 */
// Within the same minute the balance only goes down, so the higher balance came first.
const byBalanceOrder = (a, b) => compareOperations(a, b) || number(b.remainingBalanceSAR) - number(a.remainingBalanceSAR);

// Cards can spend from one balance. A card whose purchase lands, in both time and balance,
// between two purchases of another shares its money, so the two form one chain.
// Checking them separately would report the same drop once per card.
function mergeSharedBalances(chains) {
  chains.forEach(rows => rows.sort(byBalanceOrder));
  const interleaved = (rows, other) => rows.some((after, index) => {
    if (!index) return false;
    const before = rows[index - 1];
    const high = number(before.remainingBalanceSAR), low = number(after.remainingBalanceSAR);
    return other.some(row => number(row.remainingBalanceSAR) < high && number(row.remainingBalanceSAR) > low
      && operationMoment(row).time >= operationMoment(before).time && operationMoment(row).time <= operationMoment(after).time);
  });
  const merged = [...chains];
  for (let i = 0; i < merged.length; i++) {
    for (let j = i + 1; j < merged.length; j++) {
      if (!interleaved(merged[i], merged[j]) && !interleaved(merged[j], merged[i])) continue;
      merged[i] = [...merged[i], ...merged[j]].sort(byBalanceOrder);
      merged.splice(j, 1);
      j = i; // the bigger chain may now overlap one already passed
    }
  }
  return merged;
}

export function findGaps(history, dismissed = []) {
  const skip = new Set(dismissed);
  const chains = new Map();
  for (const row of history) {
    if (!MESSAGE_SOURCES.has(row.source) || row.type !== 'deduct' || number(row.remainingBalanceSAR) === null) continue;
    if (operationMoment(row).fromSave) continue;
    const key = `${row.card || ''}|${row.account || ''}`;
    if (!chains.has(key)) chains.set(key, []);
    chains.get(key).push(row);
  }
  const gaps = [];
  for (const rows of mergeSharedBalances([...chains.values()])) {
    for (let index = 1; index < rows.length; index++) {
      const before = rows[index - 1], after = rows[index];
      const due = number(after.dueSAR);
      if (due === null) continue;
      const missing = round(number(before.remainingBalanceSAR) - due - number(after.remainingBalanceSAR));
      const key = `${before.id}>${after.id}`;
      if (missing > 0.05 && !skip.has(key)) gaps.push({ key, before, after, missing });
    }
  }
  return gaps.sort((a, b) => compareOperations(b.after, a.after));
}
