const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { server, openPage } = require('./manual-offers.cjs');
const mox1Document = page => page.frames().find(item => new URL(item.url()).pathname.endsWith('/mox1/index.html'));
const barePurchase = (amount, time) => `عملية انترنت
ب: ${amount}
من:متجر تجريبي برسالة مختصرة
بطاقة:*******1234
في:19/11/2026 ${time}`;

async function verifyEngine() {
  const { parseMessages, messageKey, calculate, DEFAULT_SETTINGS, FALLBACK_RATES } = await import('../mox1/engine.js');
  const purchase = (card, amount, currency, balance, due = '') => `شراء إنترنت
عبر: *${card}, Visa
ب: ${amount} ${currency}
من: Test Store
الرصيد المتبقى: ${balance} SAR
${due ? 'إجمالى المبلغ المستحق: ' + due + ' SAR' : ''}
فى: 20/05/26 22:07`;
  const { entries, skipped } = parseMessages([
    'رسالة غير مفهومة',
    purchase('١٢٣٤', '١٢٫٥٠', 'SAR', 500),
    purchase(1234, 125, 'JPY', 490, 150),
    purchase(4567, 175, 'JPY', 450, 25),
    `مشتريات إنترنت
المبلغ: 10,50 USD
البطاقة: *1234
في: Legacy Store
بتاريخ: 13/02/26 11:22
من حساب رقم: 123456`,
    `Amount: 9.50 USD
Merchant: Example
Card: *4567
Date: 20/05/26 22:25`
  ].join('\n'));
  assert.equal(skipped.length, 1);
  assert.equal(entries[0].amount, 12.5);
  assert.equal(entries[1].due_sar, 10);
  assert.equal(entries[1].due_sar_original, 150);
  assert.equal(entries[2].due_sar, 25);
  assert.equal(entries[3].merchant, 'Legacy Store');
  assert.equal(entries[3].account, '123456');
  assert.equal(entries[3].amount, 10.5);
  assert.equal(entries[4].merchant, 'Example');
  const fixed = calculate(entries[3], DEFAULT_SETTINGS, FALLBACK_RATES);
  assert.equal(fixed.fixed_sar, 40.44);
  assert.equal(fixed.fixed_egp, 566.16);

  const completeReceipts = [
    purchase(9876, 49.99, 'EGP', 900, 3.59),
    purchase(9876, 49.99, 'EGP', 897, 3.59)
  ];
  const shortReceipts = [barePurchase(18.57, '02:24'), barePurchase(3.74, '10:16')];
  for (const separator of [' ', '\n']) {
    const mixed = parseMessages(completeReceipts.join(separator) + ' ' + shortReceipts.join(separator) + ' شراء إنترنت');
    assert.deepEqual(mixed.skipped, ['شراء إنترنت']);
    assert.deepEqual(mixed.entries.map(row => [row.amount, row.currency, row.due_sar]), [
      [49.99, 'EGP', 3.59], [49.99, 'EGP', 3.59], [18.57, 'SAR', null], [3.74, 'SAR', null]
    ]);
    const [first, second, short] = mixed.entries;
    assert.equal(first.date, '20/05/26 22:07');
    assert.equal(second.isDuplicate, false);
    assert.equal(short.date, '19/11/2026 02:24');
    assert.equal(short.card, '*******1234');
    assert.equal(short.merchant, 'متجر تجريبي برسالة مختصرة');
    assert.equal(short.currencyMissing, true);
    assert.equal(calculate(short, DEFAULT_SETTINGS, FALLBACK_RATES).fixed_sar, 18.57);
    const olderDraft = calculate({ ...short, currency: '' }, DEFAULT_SETTINGS, FALLBACK_RATES);
    assert.equal(olderDraft.currency, 'SAR');
    assert.equal(olderDraft.fixed_sar, 18.57);
    const { date, ...oldRow } = first;
    assert.equal(messageKey({ ...oldRow, operationDate: date + ' شراء إنترنت', duplicateKey: '49.99|egp|legacy' }), messageKey(first));
  }
  const { historyRow, isRecorded, recordedOccurrences, inboxRows } = await import('../mox1/ledger.js');
  const [short] = parseMessages(shortReceipts.join(' ')).entries;
  const saved = historyRow(calculate(short, DEFAULT_SETTINGS, FALLBACK_RATES), { source: 'save_button' });
  assert.match(saved.duplicateKey, /^currency-less:/);
  assert.ok(isRecorded(recordedOccurrences([saved]), short));
  // The old release saved the duplicate key with the message's original blank currency.
  const oldKey = 'currency-less:["",18.57,"","*******1234","19/11/2026 02:24","متجر تجريبي برسالة مختصرة"]';
  assert.equal(saved.duplicateKey, oldKey);
  assert.ok(isRecorded(recordedOccurrences([{ ...saved, duplicateKey: oldKey }]), short));
  const batch = [{ id: 'bank-batch', text: completeReceipts.join(' ') + ' ' + shortReceipts.join(' ') }];
  const options = { settings: DEFAULT_SETTINGS, rates: FALLBACK_RATES };
  const delivered = inboxRows(batch, [], options);
  assert.deepEqual(delivered.rows.map(row => row.fixedSAR), [3.59, 3.59, 18.57, 3.74]);
  assert.equal(delivered.review.length, 0);
  assert.equal(inboxRows([{ ...batch[0], id: 'retry-with-another-id' }], delivered.rows, options).rows.length, 0);

  const { parseOperationDate, latestOperation } = await import('../mox1/engine.js');
  const bank = parseOperationDate('٢٠/٠٥/٢٦ ٢٢:٠٧');
  assert.equal(bank.day, '2026-05-20');
  assert.equal(bank.hasTime, true);
  assert.equal(new Date(bank.time).getHours(), 22);
  assert.equal(parseOperationDate('2026-05-20').hasTime, false);
  assert.equal(new Date(parseOperationDate('2026-05-20 09:30').time).getMinutes(), 30);
  assert.equal(new Date(parseOperationDate('20/05/2026 10:07 م').time).getHours(), 22);
  assert.equal(parseOperationDate('31/02/26 10:00'), null);
  assert.equal(parseOperationDate('Legacy Store'), null);
  const ledger = [
    { id: 'a', type: 'deduct', operationDate: '21/05/26 08:00', savedAt: '2026-05-01T00:00:00Z' },
    { id: 'b', type: 'deduct', operationDate: '20/05/26 23:59', savedAt: '2026-06-01T00:00:00Z' },
    { id: 'c', type: 'add', operationDate: '30/05/26 08:00', savedAt: '2026-06-02T00:00:00Z' }
  ];
  assert.equal(latestOperation(ledger, 'deduct').id, 'a');
  assert.equal(latestOperation([], 'deduct'), null);
}

// KRW and JPY messages can drop the decimal point from the SAR fee, VAT and total.
async function verifyForeignAmounts() {
  const { parseMessages, calculate, checkForeignAmounts, DEFAULT_SETTINGS, FALLBACK_RATES } = await import('../mox1/engine.js');
  const { inboxRows } = await import('../mox1/ledger.js');
  const sms = ({ card = '1517', amount, currency, rate, vat = '0.00', fee, total, balance, at = '27/11/26 17:21', merchant = 'GOOGLE' }) => `شراء إنترنت
عبر: *${card}, Visa
ب: ${amount} ${currency}
من: ${merchant}
سعر تحويل العملات: ${rate}
ضريبة القيمة المضافة: ${vat} SAR
رسوم العملية: ${fee} SAR
إجمالى المبلغ المستحق: ${total} SAR
الرصيد المتبقى: ${balance} SAR
فى: ${at}`;
  const priced = text => parseMessages(text).entries.map(row => calculate(row, DEFAULT_SETTINGS, FALLBACK_RATES));

  // JPY, as the bank sent it: 450 × 0.02362222 = 10.63, + 0.21 fee = 10.84.
  const jpy = priced([
    sms({ amount: 450, currency: 'JPY', rate: '0.02362222', fee: '21', total: '1084', balance: '10471.18', at: '27/11/26 17:21' }),
    sms({ amount: 250, currency: 'JPY', rate: '0.0236', fee: '12', total: '602', balance: '10465.21', at: '27/11/26 17:23' }),
    sms({ amount: 150, currency: 'JPY', rate: '0.0236', fee: '7', total: '361', balance: '10461.6', at: '27/11/26 17:24' })
  ].join('\n'));
  assert.deepEqual(jpy.map(row => row.fixed_sar), [10.84, 6.02, 3.61]);
  assert.deepEqual(jpy.map(row => row.operation_fee_sar), [0.21, 0.12, 0.07]);
  assert.deepEqual(jpy.map(row => row.amount_check), ['corrected', 'corrected', 'corrected']);
  // The validated total wins over the balance difference; nothing else changes.
  assert.equal(jpy[1].due_sar_source, 'bank_message_corrected');
  assert.deepEqual(jpy.map(row => [row.amount, row.exchange_rate, row.remaining_balance_sar, row.due_sar_original]),
    [[450, 0.02362222, 10471.18, 1084], [250, 0.0236, 10465.21, 602], [150, 0.0236, 10461.6, 361]]);

  // KRW, including two purchases identical but for the balance left after each.
  const krw = priced([
    sms({ card: '0858', amount: 3600, currency: 'KRW', rate: '0.002863889', fee: '21', total: '1052', balance: '7075.37', at: '09/12/26 11:00', merchant: 'MP Cen' }),
    sms({ card: '0858', amount: 1170, currency: 'KRW', rate: '0.002863248', fee: '7', total: '342', balance: '7072', at: '09/12/26 11:01', merchant: 'MP Cen' }),
    sms({ card: '0858', amount: 1170, currency: 'KRW', rate: '0.002863248', fee: '7', total: '342', balance: '7068.6', at: '09/12/26 11:01', merchant: 'MP Cen' })
  ].join('\n'));
  assert.deepEqual(krw.map(row => row.fixed_sar), [10.52, 3.42, 3.42]);
  assert.deepEqual(krw.map(row => row.isDuplicate), [false, false, false]);
  // The same message twice (same balance) is still a duplicate.
  const twice = sms({ card: '0858', amount: 1170, currency: 'KRW', rate: '0.002863248', fee: '7', total: '342', balance: '7072', merchant: 'MP Cen' });
  assert.deepEqual(priced(`${twice}\n${twice}`).map(row => row.isDuplicate), [false, true]);

  // Amounts already written correctly are validated, not changed.
  const correct = priced(sms({ amount: 450, currency: 'JPY', rate: '0.02362222', fee: '0.21', total: '10.84', balance: '100' }))[0];
  assert.equal(correct.amount_check, 'validated');
  assert.equal(correct.fixed_sar, 10.84);
  // No reading balances: flagged, never guessed (no fixed-rate fallback, no ÷100).
  const wrong = priced(sms({ amount: 450, currency: 'JPY', rate: '0.02362222', fee: '21', total: '1090', balance: '100' }))[0];
  assert.equal(wrong.amount_check, 'needs_review');
  assert.equal(wrong.review_reason, 'no_match');
  assert.equal(wrong.fixed_sar, null);
  // Two readings balance (5.00 fee + 0.05 VAT, or 0.05 fee + 5.00 VAT): flagged.
  const ambiguous = priced(sms({ amount: 1000, currency: 'KRW', rate: '0.01', vat: '5', fee: '5', total: '15.05', balance: '100' }))[0];
  assert.equal(ambiguous.amount_check, 'needs_review');
  assert.equal(ambiguous.review_reason, 'ambiguous');
  assert.equal(checkForeignAmounts({ currency: 'KRW', amount: 0, exchange_rate: 0.01, amounts_raw: { total: '1' } }).review_reason, 'invalid_conversion');

  // Other currencies are never touched, even with the same missing decimal point.
  for (const currency of ['SAR', 'USD', 'EGP', 'EUR']) {
    const [row] = parseMessages(sms({ amount: 450, currency, rate: '0.02362222', fee: '21', total: '1084', balance: '100' })).entries;
    assert.equal(row.amount_check, undefined, currency);
    assert.equal(row.due_sar, 1084, currency);
    assert.equal(row.operation_fee_sar, 21, currency);
  }
  // Older JPY messages without a rate keep the balance-difference rule.
  const legacy = parseMessages(`شراء إنترنت\nعبر: *1234, Visa\nب: 125 JPY\nمن: A\nالرصيد المتبقى: 490 SAR\nفى: 20/05/26 22:07\nشراء إنترنت\nعبر: *1234, Visa\nب: 100 JPY\nمن: B\nإجمالى المبلغ المستحق: 150 SAR\nالرصيد المتبقى: 480 SAR\nفى: 20/05/26 22:09`).entries;
  assert.equal(legacy[1].due_sar_source, 'balance_diff_jpy');
  assert.equal(legacy[1].due_sar, 10);

  // iPhone: the two KRW purchases arrive as separate messages; both are recorded,
  // and a flagged message waits for review instead of being saved.
  const options = { settings: DEFAULT_SETTINGS, rates: FALLBACK_RATES, now: new Date('2026-12-09T12:00:00Z') };
  const inbox = [
    { id: 'k1', text: sms({ card: '0858', amount: 1170, currency: 'KRW', rate: '0.002863248', fee: '7', total: '342', balance: '7072', at: '09/12/26 11:01', merchant: 'MP Cen' }), receivedAt: '1' },
    { id: 'k2', text: sms({ card: '0858', amount: 1170, currency: 'KRW', rate: '0.002863248', fee: '7', total: '342', balance: '7068.6', at: '09/12/26 11:01', merchant: 'MP Cen' }), receivedAt: '2' },
    { id: 'k3', text: sms({ amount: 450, currency: 'JPY', rate: '0.02362222', fee: '21', total: '1090', balance: '100' }), receivedAt: '3' }
  ];
  const first = inboxRows(inbox.slice(0, 1), [], options).rows;
  const { rows, review } = inboxRows(inbox, first, options);
  assert.deepEqual([...first, ...rows].map(row => row.fixedSAR), [3.42, 3.42]);
  assert.equal(rows[0].dueSARSource, 'bank_message_corrected');
  assert.equal(rows[0].dueSAROriginal, 342);
  assert.equal(review.length, 1);
}

async function verifyLedger() {
  const { inboxRows, findGaps, isRecorded, recordedOccurrences } = await import('../mox1/ledger.js');
  const { DEFAULT_SETTINGS, FALLBACK_RATES } = await import('../mox1/engine.js');
  const sms = (amount, due, balance, time, card = 1234) => `شراء إنترنت
عبر: *${card}, Visa
ب: ${amount} SAR
من: Store ${time}
إجمالى المبلغ المستحق: ${due} SAR
الرصيد المتبقى: ${balance} SAR
فى: 20/05/26 ${time}`;
  const options = { settings: DEFAULT_SETTINGS, rates: FALLBACK_RATES, now: new Date('2026-05-21T10:00:00Z') };
  const inbox = [
    { id: 'b', text: sms(20, 20.5, 459.5, '10:30'), receivedAt: '2026-05-20T10:31:00Z' },
    { id: 'a', text: sms(20, 20.5, 480, '10:00'), receivedAt: '2026-05-20T10:01:00Z' },
    { id: 'c', text: 'رمز التحقق 1234', receivedAt: '2026-05-20T10:40:00Z' }
  ];
  const { rows, review } = inboxRows(inbox, [], options);
  assert.deepEqual(rows.map(row => row.id), ['sms-a-0', 'sms-b-0']);
  assert.equal(rows[0].type, 'deduct');
  assert.equal(rows[0].source, 'sms_auto');
  assert.equal(rows[0].fixedSAR, 20.5);
  assert.equal(review.length, 0);
  // A second device, or the same message pasted later, adds nothing.
  assert.equal(inboxRows(inbox, rows, options).rows.length, 0);
  const pasted = [{ ...rows[0], id: 'pasted', source: 'save_button' }];
  assert.equal(inboxRows([inbox[1]], pasted, options).rows.length, 0);
  // Two identical purchases in the same minute (same amount, store, card) differ only by the
  // balance left after each: both are recorded, together or one after the other.
  const same = (balance, card = 1234) => ({ id: `same${balance}`, text: sms(20, 20, balance, '10:05', card).replace('Store 10:05', 'Store'), receivedAt: String(balance) });
  const pair = inboxRows([same(400), same(380)], [], options);
  assert.equal(pair.rows.length, 2);
  assert.deepEqual(pair.rows.map(row => row.fixedSAR), [20, 20]);
  const firstOnly = inboxRows([same(400)], [], options).rows;
  assert.equal(inboxRows([same(380)], firstOnly, options).rows.length, 1, 'second purchase arrives later');
  assert.equal(inboxRows([same(400)], firstOnly, { ...options }).rows.length, 0, 'same message again is a duplicate');
  assert.equal(inboxRows([{ ...same(400), id: 'other-device' }], pair.rows, options).rows.length, 0, 'another device sends the same message');
  // Three at once, and a row saved before the balance was part of the key.
  assert.equal(inboxRows([same(400), same(380), same(360)], [], options).rows.length, 3);
  const { remainingBalanceSAR, ...legacyRow } = firstOnly[0];
  assert.equal(inboxRows([same(400)], [legacyRow], options).rows.length, 0, 'old row without balance still blocks a re-paste');
  const recorded = recordedOccurrences(firstOnly);
  assert.equal(isRecorded(recorded, { ...firstOnly[0], duplicateCount: 2 }), true);
  assert.equal(isRecorded(recorded, { ...firstOnly[0], remainingBalanceSAR: 380 }), false);
  assert.equal(isRecorded(recorded, legacyRow), true);
  assert.equal(isRecorded(recordedOccurrences([legacyRow]), firstOnly[0]), true);
  // Unknown currencies wait for review instead of being guessed.
  const euro = inboxRows([{ id: 'e', text: 'شراء إنترنت\nب: 5 EUR\nمن: X\nفى: 20/05/26 11:00', receivedAt: '1' }], [], options);
  assert.equal(euro.rows.length, 0);
  assert.equal(euro.review.length, 1);

  // 480 → (20.50) → 459.50 is consistent; 459.50 → (10.00) → 400.00 hides a 49.50 deduction.
  const ledger = [...rows, ...inboxRows([{ id: 'd', text: sms(10, 10, 400, '11:00'), receivedAt: '3' }], rows, options).rows];
  const gaps = findGaps(ledger);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].missing, 49.5);
  assert.equal(gaps[0].before.id, 'sms-b-0');
  assert.equal(findGaps(ledger, [gaps[0].key]).length, 0);
  // Two cards on one balance: the other card's purchase in between is not a missing message.
  const card = (id, cardNo, due, balance, time) => ({ id, source: 'sms_auto', type: 'deduct', card: cardNo, dueSAR: due, fixedSAR: due, remainingBalanceSAR: balance, operationDate: `20/05/26 ${time}` });
  const shared = [card('a1', '*1', 10, 1000, '10:00'), card('b1', '*2', 30, 970, '10:05'), card('a2', '*1', 10, 960, '10:10')];
  assert.equal(findGaps(shared).length, 0);
  // What the other card does not explain is still reported.
  const short = findGaps([shared[0], shared[1], { ...shared[2], remainingBalanceSAR: 910 }]);
  assert.deepEqual(short.map(gap => gap.missing), [50]);
  // A separate balance (far outside the range) changes nothing.
  assert.equal(findGaps([shared[0], { ...shared[1], remainingBalanceSAR: 5000 }, shared[2]])[0].missing, 30);
  // Three cards interleaved on one balance: one missing purchase is reported once, not per card.
  const three = [card('x1', '*1', 5, 1000, '11:00'), card('y1', '*2', 5, 995, '11:01'), card('z1', '*3', 5, 990, '11:02'),
    card('x2', '*1', 5, 985, '11:03'), card('y2', '*2', 5, 940, '11:04'), card('z2', '*3', 5, 935, '11:05')];
  assert.deepEqual(findGaps(three).map(gap => gap.missing), [40]);
  // Top-ups raise the balance: not a missing message.
  assert.equal(findGaps([...rows, { ...ledger[2], remainingBalanceSAR: 900 }]).length, 0);
}

async function verifyInboxHandler() {
  const { default: handler } = await import('../api/mox1-inbox.js');
  const originalFetch = global.fetch;
  const calls = [];
  const respond = async (body, method = 'POST') => {
    const result = {};
    await handler({ method, body, headers: {} }, {
      setHeader() {},
      status: status => { result.status = status; return { json: value => { result.body = value; } }; }
    });
    return result;
  };
  const token = 'abcdefghij1234567890ABCDEFGH.' + 'k'.repeat(32);
  const text = 'شراء إنترنت\nب: 10 SAR\nمن: Store\nفى: 20/05/26 10:00';
  try {
    global.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response('{}', { status: 200 }); };
    assert.equal((await respond({ token, text }, 'GET')).status, 405);
    assert.equal((await respond({ token: 'bad', text })).status, 401);
    const ignored = await respond({ token, text: 'رمز التحقق 5521' });
    assert.equal(ignored.body.recorded, false);
    assert.equal(calls.length, 0);
    const sent = await respond(JSON.stringify({ token, text }));
    assert.equal(sent.body.recorded, true);
    assert.match(calls[0].url, /users\/abcdefghij1234567890ABCDEFGH\/mox1Inbox\?documentId=[0-9a-f]{40}&key=/);
    assert.equal(calls[0].body.fields.key.stringValue, 'k'.repeat(32));
    assert.equal(calls[0].body.fields.source.stringValue, 'shortcut');
    await respond({ token, text });
    assert.equal(calls[1].url, calls[0].url, 'Same message, same document');
    // The iPhone Shortcut: one ready link (?t=token) and the raw message as the body,
    // whether Vercel hands it over as a string, a Buffer, or not at all (stream).
    const { Readable } = require('node:stream');
    const viaLink = async (request) => {
      const result = {};
      await handler({ method: 'POST', headers: {}, ...request }, {
        setHeader() {},
        status: status => { result.status = status; return { json: value => { result.body = value; } }; }
      });
      return result;
    };
    const before = calls.length;
    assert.equal((await viaLink({ body: text, query: { t: token } })).body.recorded, true);
    assert.equal(calls[before].url, calls[0].url, 'Ready link stores the same document as JSON');
    assert.equal((await viaLink({ body: Buffer.from(text), url: `/api/mox1-inbox?t=${token}` })).body.recorded, true);
    const stream = Object.assign(Readable.from([Buffer.from(text)]), { method: 'POST', headers: {}, url: `/api/mox1-inbox?t=${token}` });
    const streamed = {};
    await handler(stream, { setHeader() {}, status: status => { streamed.status = status; return { json: value => { streamed.body = value; } }; } });
    assert.equal(streamed.body.recorded, true);
    assert.equal(calls.at(-1).body.fields.text.stringValue, text);
    await viaLink({ body: text, query: { t: token, test: '1' } });
    assert.equal(calls.at(-1).body.fields.source.stringValue, 'test');
    assert.equal((await viaLink({ body: text, query: { t: 'bad' } })).status, 401);
    global.fetch = async () => new Response('{}', { status: 409 });
    assert.equal((await respond({ token, text })).body.duplicate, true);
    global.fetch = async () => new Response('{}', { status: 403 });
    assert.equal((await respond({ token, text })).status, 401);
  } finally {
    global.fetch = originalFetch;
  }
}

async function verifyCloudMerging() {
  const { applyCloudRecords, seedCloudState, trackCloudChanges, acknowledgeCloudRecords } = await import('../mox1/sync-state.js');
  const settings = { sarToEgp: 14, egpPerUsd: 53 };
  const row = { id: 'old/record', type: 'deduct', amount: 2, fixedSAR: 2, raw: 'private draft' };
  let local = seedCloudState({ history: [row], settings }, settings);
  const [seed] = Object.values(local.cloud.pending);
  assert.equal(Object.hasOwn(seed.row, 'raw'), false);
  const deletion = { ...seed, row: null, revision: { at: 15, id: 'other' } };
  local = applyCloudRecords(local, [deletion]);
  assert.equal(local.history.length, 0);
  assert.equal(Object.keys(local.cloud.pending).length, 0);
  local = trackCloudChanges(local, { ...local, history: [row] }, { at: 11, id: 'this' });
  const [restored] = Object.values(local.cloud.pending);
  assert.equal(restored.revision.at, 16);
  local = acknowledgeCloudRecords(applyCloudRecords(local, [deletion]), [seed]);
  assert.equal(local.history.length, 1);
  assert.equal(Object.keys(local.cloud.pending).length, 1);
  const fresh = seedCloudState({ history: [], settings }, settings);
  assert.equal(applyCloudRecords(fresh, [restored, seed, deletion]).history[0].id, row.id);
}

async function verifyRatesHandler() {
  const { default: handler } = await import('../api/market-rates.js');
  const originalFetch = global.fetch;
  const originalKey = process.env.EXCHANGE_RATE_API_KEY;
  const now = Math.floor(Date.now() / 1000);
  const rates = { USD: 1, EGP: 60, SAR: 3.75, IQD: 1310, MVR: 15.4, JPY: 149.5 };
  const calls = [];
  const payload = { result: 'success', base_code: 'USD', time_last_update_unix: now - 600, time_next_update_unix: now + 1800 };
  const respond = async (method = 'GET', url = '/api/market-rates') => {
    const result = { headers: {} };
    await handler({ method, url }, {
      setHeader: (name, value) => { result.headers[name] = value; },
      status: status => { result.status = status; return { json: body => { result.body = body; } }; }
    });
    return result;
  };
  try {
    process.env.EXCHANGE_RATE_API_KEY = 'test-only-key';
    global.fetch = async url => {
      calls.push(new URL(url).hostname);
      return Response.json({ ...payload, conversion_rates: rates });
    };
    const account = await respond();
    assert.equal(account.status, 200);
    assert.deepEqual(calls, ['v6.exchangerate-api.com']);
    assert.deepEqual(account.body.rates, rates);
    assert.match(account.headers['Vercel-CDN-Cache-Control'], /s-maxage=/);
    assert.equal(JSON.stringify(account).includes('test-only-key'), false);
    calls.length = 0;
    global.fetch = async url => {
      const hostname = new URL(url).hostname;
      calls.push(hostname);
      return hostname === 'v6.exchangerate-api.com' ? Response.json({ result: 'error' }) : Response.json({ ...payload, rates });
    };
    assert.equal((await respond()).status, 200);
    assert.deepEqual(calls, ['v6.exchangerate-api.com', 'open.er-api.com']);
    assert.equal((await respond('GET', '/api/market-rates?bypass=1')).status, 400);
    global.fetch = async () => Response.json({ result: 'error' });
    assert.equal((await respond()).status, 503);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.EXCHANGE_RATE_API_KEY;
    else process.env.EXCHANGE_RATE_API_KEY = originalKey;
  }
}

async function run() {
  await verifyEngine();
  await verifyCloudMerging();
  await verifyForeignAmounts();
  await verifyLedger();
  await verifyInboxHandler();
  await verifyRatesHandler();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await openPage(browser, url, 390);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const frame = page.frameLocator('#mox1Frame');
    const element = id => frame.locator('#' + id);
    await page.locator('#moxLocalModeBtn').click();
    await page.evaluate(() => localStorage.setItem('mox1-workspace-v1:mox-v4-db', JSON.stringify({
      history: [], settings: { sarToEgp: 14.75, egpPerUsd: 53 }
    })));
    assert.equal(await page.locator('#mox1Frame').getAttribute('src'), null);
    await page.locator('.mobile-nav [data-view="mox1"]').click();
    await element('messages').waitFor();
    assert.equal(new URL(page.url()).hash, '#mox1');
    if (process.env.TEST_OUTPUT_DIR) {
      await fs.mkdir(process.env.TEST_OUTPUT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'mox1-mobile.png') });
    }
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await element('mox1Workspace').evaluate(el => el.scrollWidth <= innerWidth), true, `Frame fits ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `App fits ${width}px`);
    }
    if (process.env.TEST_OUTPUT_DIR) await page.screenshot({ path: path.join(process.env.TEST_OUTPUT_DIR, 'mox1-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await element('loadExample').click();
    const sample = await element('messages').inputValue();
    const first = sample.split('\n\n')[0];
    await element('messages').fill(`${first} ${barePurchase(18.57, '02:24')}\n\n${sample.split('\n\n')[1]}`);
    await frame.getByRole('button', { name: 'تحويل الرسائل', exact: true }).click();
    await element('selectionMeta').filter({ hasText: '3 مختارة من 3' }).waitFor();
    assert.equal(await frame.locator('[data-result="1"]').isChecked(), true);
    assert.equal(await frame.locator('[data-result-currency="1"]').count(), 0);
    assert.match(await element('selectedSar').textContent(), /^70.31/);
    await element('tab-convert').click();
    await element('messages').fill(`نص غير قابل للتحويل\n\n${sample}\n\n${first}`);
    await frame.getByRole('button', { name: 'تحويل الرسائل', exact: true }).click();
    await element('skippedSummary').filter({ hasText: /1 نص/ }).waitFor();
    assert.match(await element('selectionMeta').textContent(), /2 مختارة من 3/);
    assert.match(await element('skippedSummary').textContent(), /1 نص/);
    assert.equal(await frame.locator('[data-result="2"]').isChecked(), false);
    assert.match(await element('selectedSar').textContent(), /^51.74/);
    await frame.locator('[data-result="1"]').uncheck();
    assert.match(await element('selectedSar').textContent(), /^15.15/);
    const resultsCsv = page.waitForEvent('download');
    await element('exportResults').click();
    assert.match((await resultsCsv).suggestedFilename(), /^mox1-results-/);
    await element('saveSelection').click();
    await element('historyList').getByText('متجر تجريبي', { exact: true }).waitFor();
    assert.match(await element('historyBalance').textContent(), /^-15.15/);
    assert.equal(await element('lastDeduct').locator('.stamp').textContent(), '20/05/26 22:07');
    assert.match(await element('lastDeduct').textContent(), /متجر تجريبي/);
    assert.equal(await element('heroLastDeduct').isVisible(), true);
    assert.equal(await element('mox1Workspace').evaluate(el => el.scrollWidth <= innerWidth), true);

    await element('tab-results').click();
    assert.equal(await frame.locator('[data-result="0"]').isDisabled(), true);
    await element('tab-convert').click();
    const sameMinute = first.replace('484.85 SAR', '469.70 SAR');
    const older = first.replace('22:07', '21:57').replace('484.85 SAR', '499.00 SAR');
    await element('messages').fill([first, first, sameMinute, older, barePurchase(2.10, '22:27')].join('\n'));
    await frame.getByRole('button', { name: 'تحويل الرسائل', exact: true }).click();
    await element('selectionMeta').filter({ hasText: /2 مختارة من 5/ }).waitFor();
    await element('resultSort').selectOption('saved');
    assert.equal(await frame.locator('[data-result]').count(), 2);
    assert.equal(await frame.locator('[data-result="0"]').isDisabled(), true);
    assert.equal(await frame.locator('[data-result="1"]').isDisabled(), true);
    await element('selectEligible').click();
    assert.equal(await element('resultSort').inputValue(), 'unsaved');
    assert.equal(await frame.locator('[data-result]').count(), 3);
    assert.equal(await frame.locator('[data-result="2"]').isChecked(), true);
    assert.equal(await frame.locator('[data-result="3"]').isChecked(), true);
    assert.equal(await frame.locator('[data-result="4"]').isChecked(), true);
    assert.match(await element('selectionMeta').textContent(), /3 مختارة من 5/);
    await element('resultSort').selectOption('merchant');
    assert.equal(await frame.locator('[data-result]').count(), 5);
    await element('tab-history').click();
    await frame.locator('#pane-history [data-open-manual="balance"]').click();
    await element('manualAmount').fill('100');
    await element('manualNote').fill('رصيد يدوي');
    await element('manualSubmit').click();
    await element('historyBalance').filter({ hasText: '84.85' }).waitFor();
    assert.match(await element('historyBalance').textContent(), /^84.85/);
    await element('historyType').selectOption('add');
    assert.match(await element('historyMeta').textContent(), /1 من 2/);
    assert.match(await element('historyBalance').textContent(), /^84.85/);

    const backup = {
      appName: 'MOX-V1 Backup', version: 2,
      data: {
        rateSARToEGP: '15.50',
        history: [{
          id: 'old"record', type: 'add', source: 'manual', savedAt: '2026-05-20T12:00:00Z',
          savedDay: '2026-05-20', currency: 'SAR', amount: 50, fixedSAR: 50, merchant: 'سجل سابق'
        }]
      }
    };
    const file = { name: 'moxx3-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) };
    await element('backupFile').setInputFiles(file);
    await element('historyList').getByText('سجل سابق', { exact: true }).waitFor();
    await element('backupFile').setInputFiles(file);
    await frame.getByText('تم استيراد النسخة. اتضافت 0 عملية للسجل.', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^134.85/);
    await element('historySearch').fill('سجل سابق');
    await frame.locator('.history-record summary').click();
    await frame.locator('[data-delete]').click();
    await frame.locator('.data-tools summary').click();
    await element('undoDelete').click();
    await element('historyList').getByText('سجل سابق', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^134.85/);

    assert.equal(await element('ratePanel').isHidden(), true);
    await element('tab-convert').click();
    await element('ratePanel').locator('summary').click();
    assert.equal(await element('rateSarEgp').inputValue(), '15.5');
    await element('rateSarEgp').fill('17');
    const next = Math.floor(Date.now() / 1000) + 3600;
    const mockRates = { USD: 1, EGP: 60, SAR: 3.75, IQD: 1310, MVR: 15.4, JPY: 149.5 };
    let apiCalls = 0;
    await page.route('**/api/market-rates', route => {
      apiCalls++;
      return route.fulfill({ json: { rates: mockRates, asOf: (next - 7200) * 1000, next: next * 1000 } });
    });
    await element('refreshRates').click();
    await frame.getByText('تم تحديث أسعار السوق.', { exact: true }).waitFor();
    assert.match(await element('rateSummary').textContent(), /آخر نشر/);
    assert.equal(await element('marketUsdEgp').textContent(), '60.00');
    assert.equal(await element('marketSarEgp').textContent(), '16.00');
    assert.equal(await element('rateSarEgp').inputValue(), '17');
    await element('refreshRates').click();
    await frame.getByText('اتأكدنا إن دي آخر أسعار نشرها المزوّد.', { exact: true }).waitFor();
    assert.equal(apiCalls, 2);
    await page.unroute('**/api/market-rates');
    await page.route('https://open.er-api.com/v6/latest/USD', route => route.fulfill({
      contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
      json: { result: 'success', base_code: 'USD', rates: { ...mockRates, EGP: 63 },
        time_last_update_unix: next - 7000, time_next_update_unix: next }
    }));
    await element('refreshRates').click();
    await frame.getByText('تم تحديث أسعار السوق.', { exact: true }).waitFor();
    assert.equal(await element('marketUsdEgp').textContent(), '63.00');

    await page.locator('.mobile-nav [data-view="today"]').click();
    assert.equal(await page.locator('#view-today').isVisible(), true);
    await page.locator('.mobile-nav [data-view="mox1"]').click();
    await page.reload();
    await page.locator('#moxLocalModeBtn').click();
    await frame.getByText('تحويل الرسائل وسجل الرصيد', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^134.85/);
    assert.match(await element('messages').inputValue(), /متجر تجريبي/);

    await mox1Document(page).evaluate(() => {
      Storage.prototype.setItem = () => { throw new DOMException('Quota exhausted', 'QuotaExceededError'); };
    });
    const history = Array.from({ length: 2321 }, (_, index) => ({
      ...backup.data.history[0], id: `large-${index}`, fixedSAR: 1, amount: 1, note: 'x'.repeat(1300)
    }));
    await element('backupFile').setInputFiles({
      name: 'large-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ history }))
    });
    await frame.getByText('تم استيراد النسخة. اتضافت 2321 عملية للسجل.', { exact: true }).waitFor();
    assert.match(await element('historyMeta').textContent(), /2324 من 2324/);
    await page.reload();
    await page.locator('#moxLocalModeBtn').click();
    await element('tab-history').click();
    assert.match(await element('historyMeta').textContent(), /2324 من 2324/);

    // A signed-in profile never inherits the guest's bank history or draft.
    await page.goto(url + '/?signed-in#mox1');
    await page.getByText('Test user', { exact: true }).first().waitFor({ state: 'attached' });
    await page.waitForFunction(() => document.querySelector('#mox1Frame').dataset.storageScope === 'mox-v4-manual-test');
    await frame.getByText('تحويل الرسائل وسجل الرصيد', { exact: true }).waitFor();
    assert.match(await element('heroBalance').textContent(), /^0.00/);
    assert.equal(await element('messages').inputValue(), '');
    const signedInUrl = url + '/?signed-in#mox1';
    const otherDevice = await openPage(browser, signedInUrl, 390);
    const otherFrame = otherDevice.frameLocator('#mox1Frame');
    const other = id => otherFrame.locator('#' + id);
    const synced = /تمت مزامنة سجل mox 1/;
    await element('mox1CloudStatus').filter({ hasText: synced }).waitFor();
    await other('mox1CloudStatus').filter({ hasText: synced }).waitFor();
    const cloudLedger = history.slice(0, 250);
    await element('backupFile').setInputFiles({
      name: 'sync-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ history: cloudLedger }))
    });
    await element('historyMeta').filter({ hasText: '250 من 250' }).waitFor();
    await element('mox1CloudStatus').filter({ hasText: synced }).waitFor();
    await other('tab-history').click();
    await other('historyMeta').filter({ hasText: '250 من 250' }).waitFor();
    assert.match(await other('historyBalance').textContent(), /^250.00/);

    await mox1Document(otherDevice).evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
      window.dispatchEvent(new Event('offline'));
    });
    await otherFrame.locator('#pane-history [data-open-manual="balance"]').click();
    await other('manualAmount').fill('50');
    await other('manualNote').fill('من جهاز تاني');
    await other('manualSubmit').click();
    await other('historyMeta').filter({ hasText: '251 من 251' }).waitFor();
    assert.match(await element('historyMeta').textContent(), /250 من 250/);
    await mox1Document(otherDevice).evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
      window.dispatchEvent(new Event('online'));
    });
    await element('historyMeta').filter({ hasText: '251 من 251' }).waitFor();
    await other('historySearch').fill('من جهاز تاني');
    await otherFrame.locator('.history-record summary').click();
    await otherFrame.locator('[data-delete]').click();
    await element('historyMeta').filter({ hasText: '250 من 250' }).waitFor();
    await otherFrame.locator('.data-tools summary').click();
    await other('undoDelete').click();
    await element('historyMeta').filter({ hasText: '251 من 251' }).waitFor();

    await element('tab-convert').click();
    await element('ratePanel').locator('summary').click();
    await element('rateSarEgp').fill('18');
    await element('rateForm').getByRole('button').click();
    await other('tab-convert').click();
    await other('ratePanel').locator('summary').click();
    await otherDevice.waitForFunction(() => document.querySelector('#mox1Frame').contentDocument?.getElementById('rateSarEgp')?.value === '18',
      null, { timeout: 7000 });
    assert.deepEqual(errors, []);
    console.log('mox 1: rates, large backup, account isolation, two devices, offline replay, deletion and settings sync passed.');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => server.close());
