const express = require('express');
const crypto = require('crypto');

// Verifies a Telegram Mini App `initData` string per:
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
// Without this check, anyone could POST directly to these endpoints and add
// userbot accounts to *our* store using *their own* phone numbers/credentials —
// initData is the only proof a request actually came from the Mini App opened
// inside Telegram.
function verifyInitData(initData, botToken, maxAgeSeconds = 86400) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const a = Buffer.from(computedHash, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get('auth_date'));
  if (!authDate || (Date.now() / 1000 - authDate) > maxAgeSeconds) return null;

  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { /* ignore malformed user blob */ }

  return { user, authDate };
}

// Wraps an async route handler so rejected promises become JSON error replies
// instead of unhandled rejections / Express's default HTML error page.
const wrap = (fn) => (req, res) => {
  fn(req, res).catch((err) => {
    res.status(400).json({ error: err.message || 'Something went wrong.' });
  });
};

function createWebApi({ botToken, ubManager }) {
  const router = express.Router();

  // The Mini App is normally hosted on a different origin than this API
  // (e.g. a static host vs. your VPS) — without these headers browsers block
  // the cross-origin fetch() calls outright ("Failed to fetch"), and OPTIONS
  // preflights must be answered before they reach the JSON/initData checks.
  router.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  router.use(express.json());

  router.use((req, res, next) => {
    const auth = verifyInitData(req.body?.initData, botToken);
    if (!auth) {
      return res.status(401).json({ error: 'Invalid or expired Telegram session — please reopen the app.' });
    }
    req.tgUser = auth.user;
    next();
  });

  router.post('/start', wrap(async (req, res) => {
    const { apiId, apiHash, phone } = req.body || {};
    if (!Number.isInteger(apiId)) throw new Error('apiId must be an integer.');
    if (typeof apiHash !== 'string' || apiHash.length < 10) throw new Error('apiHash looks invalid.');
    if (typeof phone !== 'string' || !/^\+\d{6,15}$/.test(phone)) {
      throw new Error('phone must be in international format, e.g. +923001234567.');
    }

    const ownerId = req.tgUser?.id ?? null;
    const { sessionId } = await ubManager.startWebPhoneAuth({ apiId, apiHash, phone, ownerId });
    res.json({ sessionId });
  }));

  router.post('/resend', wrap(async (req, res) => {
    const { sessionId } = req.body || {};
    if (typeof sessionId !== 'string') throw new Error('sessionId is required.');

    const result = await ubManager.resendWebCode(sessionId);
    res.json(result);
  }));

  router.post('/code', wrap(async (req, res) => {
    const { sessionId, code } = req.body || {};
    if (typeof sessionId !== 'string') throw new Error('sessionId is required.');
    if (typeof code !== 'string' || !/^\d{4,7}$/.test(code)) throw new Error('code must be the numeric login code.');

    const result = await ubManager.submitWebCode(sessionId, code);
    res.json(result);
  }));

  router.post('/2fa', wrap(async (req, res) => {
    const { sessionId, password } = req.body || {};
    if (typeof sessionId !== 'string') throw new Error('sessionId is required.');
    if (typeof password !== 'string' || !password) throw new Error('password is required.');

    const result = await ubManager.submitWebPassword(sessionId, password);
    res.json(result);
  }));

  router.post('/session', wrap(async (req, res) => {
    const { apiId, apiHash, session } = req.body || {};
    if (!Number.isInteger(apiId)) throw new Error('apiId must be an integer.');
    if (typeof apiHash !== 'string' || apiHash.length < 10) throw new Error('apiHash looks invalid.');
    if (typeof session !== 'string' || session.length < 50) throw new Error('session string looks invalid.');

    const ownerId = req.tgUser?.id ?? null;
    const { phone } = await ubManager.addFromSession({ apiId, apiHash, session, ownerId });
    res.json({ status: 'connected', label: phone });
  }));

  return router;
}

module.exports = { createWebApi, verifyInitData };
