// Receives one bank SMS from the owner's iPhone Shortcut and drops it in their
// mox 1 inbox (users/{uid}/mox1Inbox). The open site records it in the ledger.
//
// The Shortcut posts the message text as the body to /api/mox1-inbox?t=<uid>.<key>
// (one pasted link, no fields to fill). JSON { "token", "text" } is accepted too.
// No server secret is needed: Firestore rules accept the write only when the key
// matches users/{uid}/mox1Config/inbox, which only the signed-in owner can set.
import { FIREBASE_CONFIG } from '../firebase-config.js';
import { normalizeText, parseMessages } from '../mox1/engine.js';

const TOKEN = /^([A-Za-z0-9]{10,64})\.([A-Za-z0-9_-]{24,64})$/;
const MAX_TEXT = 3000;

// Vercel parses JSON, text/plain, octet-stream and form bodies; anything else
// (an iPhone file body with another type) is read from the request stream.
async function rawBody(req) {
  if (!req.readable || req.readableEnded || typeof req.on !== 'function') return '';
  return new Promise(resolve => {
    const chunks = [];
    const done = () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); };
    const timer = setTimeout(done, 4000);
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', done);
    req.on('error', done);
  });
}

async function readBody(req) {
  let body;
  try { body = req.body; } catch { body = undefined; }
  if (body === undefined || body === null || body === '') body = await rawBody(req);
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return body;
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* plain message text */ }
  return { text };
}

function queryParam(req, name) {
  const value = req.query?.[name] ?? new URL(req.url || '/', 'https://mox.local').searchParams.get(name);
  return Array.isArray(value) ? value[0] : value;
}

const reply = (res, status, body) => res.status(status).json(body);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return reply(res, 405, { ok: false, message: 'استخدم POST.' });
  }
  const body = await readBody(req);
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers?.authorization || '')?.[1];
  const token = String(body.token ?? queryParam(req, 't') ?? bearer ?? '').trim();
  const match = TOKEN.exec(token);
  if (!match) return reply(res, 401, { ok: false, message: 'رمز الربط ناقص أو غلط. انسخه تاني من mox 1.' });
  const [, uid, key] = match;

  const text = normalizeText(body.text).slice(0, MAX_TEXT);
  if (!text) return reply(res, 400, { ok: false, message: 'الرسالة فاضية.' });
  const test = body.test === true || body.test === 'true' || queryParam(req, 'test') === '1';
  if (!test && !parseMessages(text).entries.length) {
    return reply(res, 200, { ok: true, recorded: false, message: 'دي مش رسالة شراء، اتجاهلت.' });
  }

  // The same message sent twice maps to the same document, so retries never duplicate.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${uid}\n${test ? 'test' : ''}\n${text}`));
  const id = [...new Uint8Array(digest)].slice(0, 20).map(byte => byte.toString(16).padStart(2, '0')).join('');
  const { projectId, apiKey } = FIREBASE_CONFIG;
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/users/${uid}/mox1Inbox`
    + `?documentId=${id}&key=${encodeURIComponent(apiKey)}`;
  const document = {
    fields: {
      text: { stringValue: text },
      key: { stringValue: key },
      receivedAt: { stringValue: new Date().toISOString() },
      source: { stringValue: test ? 'test' : 'shortcut' }
    }
  };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Referer: 'https://mox-v4.vercel.app/' },
      body: JSON.stringify(document),
      signal: controller.signal
    }).finally(() => clearTimeout(timer));
    if (response.ok) return reply(res, 200, { ok: true, recorded: true, message: test ? '✓ الربط شغال' : '✓ اتبعتت لـ mox 1' });
    if (response.status === 409) return reply(res, 200, { ok: true, duplicate: true, message: 'الرسالة دي اتبعتت قبل كده.' });
    if (response.status === 403 || response.status === 401) {
      return reply(res, 401, { ok: false, message: 'الرمز غلط أو اتغير، أو قواعد Firestore لسه متنشرتش. افتح ربط الآيفون في mox 1.' });
    }
    console.warn('[mox1-inbox] Firestore rejected the message', response.status);
    return reply(res, 502, { ok: false, message: 'تعذّر الحفظ دلوقتي. الصق الرسالة يدوي في mox 1.' });
  } catch {
    return reply(res, 502, { ok: false, message: 'تعذّر الاتصال بقاعدة البيانات.' });
  }
}
