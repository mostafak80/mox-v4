export const FALLBACK_RATES = { EGP: 50.5, SAR: 3.75, IQD: 1310, MVR: 15.4, JPY: 149.5, USD: 1 };
export const DEFAULT_SETTINGS = { sarToEgp: 14, egpPerUsd: 53 };
const MARKUP = 1.025;
const currencyPattern = 'ين[ \\t]+ياباني|ين|ياباني|[A-Za-z]{3}|SR';
const amountPattern = new RegExp(`([+-]?\\d[\\d,]*(?:\\.\\d+)?)\\s*(${currencyPattern})(?=\\W|$)`, 'i');
const messageStart = /^(?:شراء\s+(?:[إا])?نترنت|عملية\s+[إا]نترنت|مشتريات\s+[إا]نترنت|amount[ \t]*[:：])/im;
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

function currencyCode(value) {
  const code = String(value).toUpperCase();
  if (/ين|يابان|^(JPY|JPN|YEN)$/.test(code)) return 'JPY';
  return code === 'SR' ? 'SAR' : code;
}

function readField(text, label) {
  const pattern = new RegExp(`^[ \\t]*(?:${label})(?=[ \\t:：-])[ \\t]*[:：-]?[ \\t]*([^\\n]+)`, 'im');
  return pattern.exec(text)?.[1].trim() || '';
}

function readAmount(text, label) {
  const field = readField(text, label);
  return number(/^[+-]?\d[\d,]*(?:\.\d+)?/.exec(field)?.[0]);
}

function splitMessages(text) {
  const blocks = [];
  let current = [];
  for (const line of text.split('\n')) {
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
  const match = amountPattern.exec(inline || readField(text, 'المبلغ|amount|ب'));
  const amount = number(match?.[1]);
  if (amount === null || amount <= 0) return null;

  const channel = readField(text, 'عبر');
  const [channelCard, ...accountParts] = channel.split(/[,،]/).map(part => part.trim());
  const inlineDetails = /(?:من|merchant)\s*[:：-]?\s*(.*?)\s+بطاقة\s*[:：-]?\s*(\*?\d+)/i.exec(text);
  const at = readField(text, 'ف[ىي]');
  const atIsDate = /^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(at);
  return {
    amount,
    currency: currencyCode(match[2]),
    merchant: inlineDetails?.[1] || readField(text, 'merchant|من(?![ \\t]+حساب)|at') || (!atIsDate && at) || '—',
    card: readField(text, 'البطاقة|بطاقة|card') || inlineDetails?.[2] || channelCard || '',
    date: readField(text, 'بتاريخ|date') || (atIsDate ? at : ''),
    account: readField(text, 'من[ \\t]+حساب[ \\t]+رقم|account') || accountParts.join(', '),
    channel,
    country: readField(text, 'الدولة|country'),
    fx_fee: readAmount(text, 'رسوم[ \\t]+تحويل[ \\t]+العملات'),
    vat_sar: readAmount(text, 'ضريبة[ \\t]+القيمة[ \\t]+المضافة'),
    operation_fee_sar: readAmount(text, 'رسوم[ \\t]+العملية'),
    due_sar: readAmount(text, '[إا]جمال[يى][ \\t]+المبلغ[ \\t]+المستحق'),
    remaining_balance_sar: readAmount(text, 'الرصيد[ \\t]+المتبق[يى]'),
    raw: text
  };
}

export function identity(row) {
  return JSON.stringify([
    row.manualId || '', number(row.amount), searchText(row.currency), searchText(row.card).replace(/^—$/, ''),
    searchText(row.date ?? row.operationDate).replace(/^—$/, ''), searchText(row.merchant)
  ]);
}

export function parseMessages(raw) {
  const entries = [];
  const skipped = [];
  const seen = new Map();
  let previous = null;
  for (const block of splitMessages(normalizeText(raw))) {
    const row = parseMessage(block);
    if (!row) {
      skipped.push(block);
      previous = null;
      continue;
    }
    row.due_sar_original = row.due_sar;
    row.due_sar_source = row.due_sar === null ? 'formula' : 'bank_message';
    const lastBalance = previous?.remaining_balance_sar;
    if (row.currency === 'JPY' && row.card && row.card === previous?.card && row.account === previous.account
      && Number.isFinite(lastBalance) && Number.isFinite(row.remaining_balance_sar) && lastBalance > row.remaining_balance_sar) {
      row.due_sar = round(lastBalance - row.remaining_balance_sar);
      row.due_sar_source = 'balance_diff_jpy';
    }
    const signature = identity(row);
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
  const rate = rates[row.currency];
  const usd = amount > 0 && rate > 0 ? amount / (row.currency === 'IQD' ? 10 : 1) / rate : null;
  const fixed = number(row.due_sar) ?? (amount > 0 ? fixedSAR(amount, row.currency, settings.egpPerUsd) : null);
  return {
    ...row,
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
