export const FALLBACK_RATES = { EGP: 50.5, SAR: 3.75, IQD: 1310, MVR: 15.4, JPY: 149.5, USD: 1 };
export const DEFAULT_SETTINGS = { sarToEgp: 14, egpPerUsd: 53 };
const MARKUP = 1.025;
const currencyPattern = 'ين[ \\t]+ياباني|ين|ياباني|[A-Za-z]{3}|SR';
const amountPattern = new RegExp(`([+-]?\\d[\\d,]*(?:\\.\\d+)?)\\s*(${currencyPattern})(?=\\W|$)`, 'i');
const messageHeading = String.raw`(?:شراء\s+(?:[إا])?نترنت|عملية\s+[إا]نترنت|مشتريات\s+[إا]نترنت|amount[ \t]*[:：])`;
const messageStart = new RegExp(`^${messageHeading}`, 'im');
const bankTimestamp = String.raw`\d{1,2}/\d{1,2}/\d{2,4}[ \t]+\d{1,2}:\d{2}(?::\d{2})?(?:[ \t]+(?:ص|م|am|pm))?`;
const joinedMessageStart = new RegExp(String.raw`(^[ \t]*(?:ف[ىي]|بتاريخ|date)[ \t]*[:：-]?[ \t]*${bankTimestamp})[ \t]+(?=${messageHeading})`, 'gim');
const oldJoinedDate = new RegExp(String.raw`^(${bankTimestamp})[ \t]+${messageHeading}.*$`, 'i');
const bareAmount = /^[+-]?\d[\d,]*(?:\.\d+)?$/;
const formatNumber = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatDate = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' });

export function normalizeText(value) {
  return String(value ?? '')
    .replace(/[٠-٩]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[۰-۹]/g, digit => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/٫/g, '.').replace(/٬/g, ',').replace(/[\r\u200e\u200f]/g, '').trim();
}

export function searchText(value) {
  return normalizeText(value).toLowerCase().normalize('NFKC')
    .replace(/[أإآ]/g, 'ا').replace(/[\u0640\u064b-\u065f\u0670]/g, '').replace(/\s+/g, ' ');
}

export function number(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = normalizeText(value);
  if (!text) return null;
  const decimal = /^[+-]?\d+,\d{1,2}$/.test(text);
  const parsed = Number(decimal ? text.replace(',', '.') : text.replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

export const round = value => Math.round((value + Number.EPSILON) * 100) / 100;
export const money = value => number(value) === null ? '—' : formatNumber.format(number(value));
export const dayISO = (date = new Date()) => {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
export const dateLabel = value => {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? formatDate.format(date) : value || '—';
};

const pad2 = value => String(value).padStart(2, '0');
const operationCache = new WeakMap();

function validMoment(year, month, day, hour = 0, minute = 0, second = 0) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, second);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

// Reads bank-message dates (20/05/26 22:07) and form dates (2026-05-20 22:07).
export function parseOperationDate(value) {
  const text = normalizeText(value);
  if (!text) return null;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
  let year, month, day;
  if (match) [, year, month, day] = match.map(Number);
  else {
    match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?:[ \t,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
    if (!match) return null;
    [, day, month, year] = match.map(Number);
    if (year < 100) year += 2000;
  }
  const hasTime = match[4] !== undefined;
  let hour = hasTime ? Number(match[4]) : 0;
  const suffix = hasTime ? text.slice(match[0].length).trim() : '';
  if (hour <= 12 && /^(?:pm|م|مساء)/i.test(suffix)) hour = hour % 12 + 12;
  else if (hour === 12 && /^(?:am|ص|صباح)/i.test(suffix)) hour = 0;
  const date = validMoment(year, month, day, hour, hasTime ? Number(match[5]) : 0, hasTime ? Number(match[6] || 0) : 0);
  return date ? { time: date.getTime(), day: dayISO(date), hasTime } : null;
}

// The moment an entry happened: its bank/manual operation date, else the time it was saved.
export function operationMoment(row) {
  if (!row || typeof row !== 'object') return { time: 0, day: '', hasTime: false, fromSave: true };
  const cached = operationCache.get(row);
  if (cached) return cached;
  const saved = new Date(row.savedAt);
  const savedValid = !Number.isNaN(saved.getTime());
  const parsed = parseOperationDate(row.operationDate ?? row.date);
  const moment = parsed ? { ...parsed, fromSave: false }
    : savedValid ? { time: saved.getTime(), day: dayISO(saved), hasTime: true, fromSave: true }
      : { time: 0, day: row.savedDay || '', hasTime: false, fromSave: true };
  operationCache.set(row, moment);
  return moment;
}

export function compareOperations(a, b) {
  return operationMoment(a).time - operationMoment(b).time
    || String(a.savedAt || '').localeCompare(String(b.savedAt || ''));
}

export function latestOperation(history, type = 'deduct') {
  let latest = null;
  for (const row of history) {
    if (row.type === type && (!latest || compareOperations(row, latest) > 0)) latest = row;
  }
  return latest;
}

export const operationDateText = moment => {
  const date = new Date(moment.time);
  return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)}/${date.getFullYear()}${moment.hasTime ? ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}` : ''}`;
};

function currencyCode(value) {
  const code = String(value).toUpperCase();
  if (/ين|يابان|^(JPY|JPN|YEN)$/.test(code)) return 'JPY';
  return code === 'SR' ? 'SAR' : code;
}

function readField(text, label) {
  const pattern = new RegExp(`^[ \\t]*(?:${label})(?=[ \\t:：-])[ \\t]*[:：-]?[ \\t]*([^\\n]+)`, 'im');
  return pattern.exec(text)?.[1].trim() || '';
}

// The number exactly as the bank wrote it ("21", "0.00"), before any conversion.
function readRawAmount(text, label) {
  return /^[+-]?\d[\d,]*(?:\.\d+)?/.exec(readField(text, label))?.[0] ?? null;
}

function readAmount(text, label) {
  return number(readRawAmount(text, label));
}

const FEE_LABEL = 'رسوم[ \\t]+العملية';
const VAT_LABEL = 'ضريبة[ \\t]+القيمة[ \\t]+المضافة';
const TOTAL_LABEL = '[إا]جمال[يى][ \\t]+المبلغ[ \\t]+المستحق';
const RATE_LABEL = 'سعر[ \\t]+تحويل[ \\t]+العملات';

// KRW and JPY messages sometimes drop the decimal point from the SAR fee, VAT and
// total ("21" for 0.21, "1084" for 10.84). Only these currencies are checked.
export const DECIMAL_CHECK_CURRENCIES = new Set(['KRW', 'JPY']);
const toCents = value => Math.round(value * 100);

function centCandidates(raw) {
  const text = String(raw ?? '').replace(/,/g, '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error('invalid_amount');
  const value = Number(text);
  const values = [toCents(value)];
  if (!text.includes('.')) values.push(toCents(value / 100));
  return [...new Set(values)];
}

/**
 * Checks a KRW/JPY message against its own exchange rate:
 * foreign amount × rate + fee + VAT must equal the total, in halalas. A value
 * written without a decimal point may be read as-is or as hundredths; it is
 * corrected only when exactly one reading balances. The foreign amount, the
 * rate and the remaining balance are never changed. Anything else is flagged.
 */
export function checkForeignAmounts(row) {
  const raw = row.amounts_raw || {};
  // Without the bank's rate and total there is nothing to check against: the row keeps its existing handling.
  if (!DECIMAL_CHECK_CURRENCIES.has(row.currency) || row.exchange_rate === null || row.exchange_rate === undefined
    || raw.total === null || raw.total === undefined) return row;
  try {
    const amount = number(row.amount);
    const rate = number(row.exchange_rate);
    if (!(amount > 0) || !(rate > 0)) throw new Error('invalid_conversion');
    const base = toCents(amount * rate);
    const matches = [];
    for (const fee of centCandidates(raw.fee ?? '0.00')) {
      for (const vat of centCandidates(raw.vat ?? '0.00')) {
        for (const total of centCandidates(raw.total)) {
          if (base + fee + vat === total) matches.push({ fee, vat, total });
        }
      }
    }
    if (matches.length !== 1) throw new Error(matches.length ? 'ambiguous' : 'no_match');
    const [{ fee, vat, total }] = matches;
    const corrected = fee / 100 !== row.operation_fee_sar || vat / 100 !== row.vat_sar || total / 100 !== row.due_sar;
    return {
      ...row,
      converted_sar: base / 100,
      operation_fee_sar: fee / 100,
      vat_sar: vat / 100,
      due_sar: total / 100,
      due_sar_source: corrected ? 'bank_message_corrected' : 'bank_message',
      amount_check: corrected ? 'corrected' : 'validated'
    };
  } catch (error) {
    return { ...row, due_sar: null, due_sar_source: 'needs_review', amount_check: 'needs_review', review_reason: error.message };
  }
}

function splitMessages(text) {
  const blocks = [];
  let current = [];
  for (const line of text.replace(joinedMessageStart, '$1\n').split('\n')) {
    if (messageStart.test(line.trim()) && current.some(part => part.trim())) {
      blocks.push(current.join('\n').trim());
      current = [];
    }
    current.push(line);
  }
  if (current.some(part => part.trim())) blocks.push(current.join('\n').trim());
  return blocks.flatMap(block => messageStart.test(block) ? [block] : block.split(/\n[ \t]*\n+/)).filter(Boolean);
}

function parseMessage(text) {
  const inline = /عملية\s+[إا]نترنت\s+ب\s*[:：-]?\s*([^\n]+)/i.exec(text)?.[1];
  const field = (inline || readField(text, 'المبلغ|amount|ب')).trim();
  const match = amountPattern.exec(field);
  const currencyMissing = !match && /^عملية\s+[إا]نترنت/.test(text) && bareAmount.test(field);
  const amount = number(match?.[1] ?? (currencyMissing ? field : null));
  if (amount === null || amount <= 0) return null;

  const channel = readField(text, 'عبر');
  const [channelCard, ...accountParts] = channel.split(/[,،]/).map(part => part.trim());
  const inlineDetails = /(?:من|merchant)\s*[:：-]?\s*(.*?)\s+بطاقة\s*[:：-]?\s*(\*?\d+)/i.exec(text);
  const at = readField(text, 'ف[ىي]');
  const atIsDate = /^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(at);
  return {
    amount,
    currency: match ? currencyCode(match[2]) : 'SAR',
    ...(currencyMissing && { currencyMissing }),
    merchant: inlineDetails?.[1] || readField(text, 'merchant|من(?![ \\t]+حساب)|at') || (!atIsDate && at) || '—',
    card: readField(text, 'البطاقة|بطاقة|card') || inlineDetails?.[2] || channelCard || '',
    date: readField(text, 'بتاريخ|date') || (atIsDate ? at : ''),
    account: readField(text, 'من[ \\t]+حساب[ \\t]+رقم|account') || accountParts.join(', '),
    channel,
    country: readField(text, 'الدولة|country'),
    fx_fee: readAmount(text, 'رسوم[ \\t]+تحويل[ \\t]+العملات'),
    exchange_rate: readAmount(text, RATE_LABEL),
    vat_sar: readAmount(text, VAT_LABEL),
    operation_fee_sar: readAmount(text, FEE_LABEL),
    due_sar: readAmount(text, TOTAL_LABEL),
    amounts_raw: { fee: readRawAmount(text, FEE_LABEL), vat: readRawAmount(text, VAT_LABEL), total: readRawAmount(text, TOTAL_LABEL) },
    remaining_balance_sar: readAmount(text, 'الرصيد[ \\t]+المتبق[يى]'),
    raw: text
  };
}

export function identity(row) {
  // Existing entries may have the next receipt's heading in their saved date.
  const date = normalizeText(row.date ?? row.operationDate).replace(oldJoinedDate, '$1');
  return JSON.stringify([
    row.manualId || '', number(row.amount), searchText(row.currency), searchText(row.card).replace(/^—$/, ''),
    searchText(date).replace(/^—$/, ''), searchText(row.merchant)
  ]);
}

// Two purchases with the same amount, card, merchant and minute are still two
// purchases when the bank balance left after each one differs. Messages that
// state no balance fall back to the plain identity.
export function messageKey(row) {
  const currencyLessPrefix = 'currency-less:';
  if (typeof row.duplicateKey === 'string' && row.duplicateKey.startsWith(currencyLessPrefix)) return row.duplicateKey;
  // Keep matching receipts saved before SAR was inferred from the bank format.
  const key = identity(row.currencyMissing ? { ...row, currency: '' } : row);
  const balance = number(row.remaining_balance_sar ?? row.remainingBalanceSAR);
  const bankKey = balance !== null ? JSON.stringify([key, round(balance)]) : key;
  return row.currencyMissing ? currencyLessPrefix + bankKey : bankKey;
}

export function parseMessages(raw) {
  const entries = [];
  const skipped = [];
  const seen = new Map();
  let previous = null;
  for (const block of splitMessages(normalizeText(raw))) {
    let row = parseMessage(block);
    if (!row) {
      skipped.push(block);
      previous = null;
      continue;
    }
    row.due_sar_original = row.due_sar;
    row.due_sar_source = row.due_sar !== null ? 'bank_message' : row.currencyMissing ? 'message_amount_sar' : 'formula';
    row = checkForeignAmounts(row);
    const lastBalance = previous?.remaining_balance_sar;
    if (row.currency === 'JPY' && !row.amount_check && row.card && row.card === previous?.card && row.account === previous.account
      && Number.isFinite(lastBalance) && Number.isFinite(row.remaining_balance_sar) && lastBalance > row.remaining_balance_sar) {
      row.due_sar = round(lastBalance - row.remaining_balance_sar);
      row.due_sar_source = 'balance_diff_jpy';
    }
    const signature = messageKey(row);
    row.duplicateCount = (seen.get(signature) || 0) + 1;
    row.isDuplicate = row.duplicateCount > 1;
    seen.set(signature, row.duplicateCount);
    entries.push(row);
    previous = row;
  }
  return { entries, skipped };
}

function fixedSAR(amount, currency, egpPerUsd) {
  switch (currency) {
    case 'EGP': return round(amount / egpPerUsd * MARKUP * 3.76);
    case 'IQD': return round(amount / 3500 * MARKUP);
    case 'USD': return round(amount / 0.2666666 * 1.027);
    case 'MVR': return round(amount / 4.09 * MARKUP);
    case 'JPY': return round(amount * 0.00703 * MARKUP * 3.76);
    case 'SAR': return round(amount * MARKUP);
    default: return null;
  }
}

export function calculate(row, settings, rates) {
  const amount = number(row.amount);
  const currency = row.currency || (row.currencyMissing ? 'SAR' : '');
  const rate = rates[currency];
  const usd = amount > 0 && rate > 0 ? amount / (currency === 'IQD' ? 10 : 1) / rate : null;
  const estimate = row.currencyMissing && currency === 'SAR' ? amount
    : amount > 0 ? fixedSAR(amount, currency, settings.egpPerUsd) : null;
  const fixed = !currency || row.amount_check === 'needs_review' ? null : number(row.due_sar) ?? estimate;
  return {
    ...row,
    currency,
    fixed_sar: fixed,
    fixed_egp: fixed === null ? null : round(fixed * settings.sarToEgp),
    live_sar: usd === null ? null : round(usd * rates.SAR),
    live_egp: usd === null ? null : round(usd * rates.EGP * MARKUP)
  };
}

export function summarize(history) {
  let added = 0, deducted = 0;
  for (const entry of history) {
    const cents = Math.round((number(entry.fixedSAR) ?? 0) * 100);
    if (entry.type === 'add') added += cents;
    else deducted += cents;
  }
  return { added: added / 100, deducted: deducted / 100, net: (added - deducted) / 100 };
}
