'use strict';
const express = require('express');
const crypto  = require('crypto');

const TOKEN_TTL = 2 * 60 * 60 * 1000; // 2 hours

module.exports = function createDashboardApi({ store, ubMgr, bQueue }) {
  const router   = express.Router();
  const sessions = new Map(); // token -> { expiresAt }

  // Super admin uid used for per-user state lookups from the dashboard
  // Falls back to null if not configured (dashboard shows global-level data)
  const getAdminUid = () => store.getSuperAdminId();

  // ── CORS ──────────────────────────────────────────────────────────────────
  router.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  router.use(express.json());

  // ── Token auth middleware (skip /login) ───────────────────────────────────
  router.use((req, res, next) => {
    if (req.path === '/login') return next();
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    const sess = sessions.get(token);
    if (!sess || sess.expiresAt < Date.now()) {
      sessions.delete(token);
      return res.status(401).json({ error: 'Session expired' });
    }
    sess.expiresAt = Date.now() + TOKEN_TTL; // rolling
    next();
  });

  // ── POST /login ───────────────────────────────────────────────────────────
  router.post('/login', (req, res) => {
    const { password } = req.body || {};
    if (!password) return res.status(400).json({ error: 'Password required' });

    if (!store.hasDashboardPassword()) {
      store.setDashboardPassword(password);
    } else if (!store.checkDashboardPassword(password)) {
      return res.status(401).json({ error: 'Wrong password' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { expiresAt: Date.now() + TOKEN_TTL });
    res.json({ token });
  });

  // ── POST /logout ──────────────────────────────────────────────────────────
  router.post('/logout', (req, res) => {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (token) sessions.delete(token);
    res.json({ ok: true });
  });

  // ── GET /status ───────────────────────────────────────────────────────────
  router.get('/status', (req, res) => {
    const adminUid = getAdminUid();
    const bots     = store.getUserbots();
    const s        = store.getSettings();
    const live     = adminUid ? store.getSelectedLive(adminUid) : null;
    const msgs     = store.getMessages();
    const hist     = store.getHistory();
    const idx      = adminUid ? store.getActiveIdx(adminUid) : null;
    const account  = idx != null ? bots[idx] : null;

    res.json({
      accounts:          bots.length,
      connectedAccounts: ubMgr.getConnectedClients().length,
      activeAccount:     account ? { index: idx, label: account.label, phone: account.phone } : null,
      selectedLive:      live,
      messages:          msgs.length,
      selectedMsgId:     adminUid ? store.getSelectedMsgId(adminUid) : null,
      broadcastRunning:  bQueue.isAnyRunning(),
      settings:          s,
      lastBroadcast:     hist[0] || null,
    });
  });

  // ── GET /accounts ─────────────────────────────────────────────────────────
  router.get('/accounts', (req, res) => {
    const adminUid = getAdminUid();
    const bots     = store.getUserbots();
    const active   = adminUid ? store.getActiveIdx(adminUid) : null;
    res.json(bots.map((b, i) => ({
      index:     i,
      label:     b.label,
      phone:     b.phone,
      connected: b.connected,
      active:    i === active,
      owner:     b.ownerId || null,
    })));
  });

  // ── POST /accounts/:index/switch ──────────────────────────────────────────
  router.post('/accounts/:index/switch', (req, res) => {
    const idx      = parseInt(req.params.index);
    const adminUid = getAdminUid();
    if (!store.getUserbots()[idx]) return res.status(404).json({ error: 'Account not found' });
    if (adminUid) store.setActiveIdx(adminUid, idx);
    res.json({ ok: true });
  });

  // ── DELETE /accounts/:index ───────────────────────────────────────────────
  router.delete('/accounts/:index', async (req, res) => {
    const idx = parseInt(req.params.index);
    if (!store.getUserbots()[idx]) return res.status(404).json({ error: 'Account not found' });
    await ubMgr.disconnect(idx);
    store.removeUserbot(idx);
    res.json({ ok: true });
  });

  // ── POST /accounts/:index/health ──────────────────────────────────────────
  router.post('/accounts/:index/health', async (req, res) => {
    const idx    = parseInt(req.params.index);
    const result = await ubMgr.getAccountHealth(idx);
    res.json(result);
  });

  // ── GET /messages ─────────────────────────────────────────────────────────
  router.get('/messages', (req, res) => {
    const adminUid   = getAdminUid();
    const selectedId = adminUid ? store.getSelectedMsgId(adminUid) : null;
    res.json(store.getMessages().map(m => ({
      id:      m.id,
      name:    m.name,
      type:    m.type,
      caption: m.caption,
      text:    m.text,
      selected: m.id === selectedId,
    })));
  });

  // ── POST /messages/:id/select ─────────────────────────────────────────────
  router.post('/messages/:id/select', (req, res) => {
    const adminUid = getAdminUid();
    const msg = store.getMessage(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    if (adminUid) store.setSelectedMsgId(adminUid, req.params.id);
    res.json({ ok: true });
  });

  // ── DELETE /messages/:id ──────────────────────────────────────────────────
  router.delete('/messages/:id', (req, res) => {
    const ok = store.deleteMessage(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Message not found' });
    res.json({ ok: true });
  });

  // ── GET /blacklist ────────────────────────────────────────────────────────
  router.get('/blacklist', (req, res) => {
    res.json(store.getBlacklist());
  });

  // ── POST /blacklist ───────────────────────────────────────────────────────
  router.post('/blacklist', (req, res) => {
    const { userId } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const ok = store.addBlacklist(String(userId));
    res.json({ ok, alreadyExisted: !ok });
  });

  // ── DELETE /blacklist/:userId ─────────────────────────────────────────────
  router.delete('/blacklist/:userId', (req, res) => {
    const ok = store.removeBlacklist(req.params.userId);
    if (!ok) return res.status(404).json({ error: 'Not in blacklist' });
    res.json({ ok: true });
  });

  // ── GET /settings ─────────────────────────────────────────────────────────
  router.get('/settings', (req, res) => {
    res.json(store.getSettings());
  });

  // ── POST /settings ────────────────────────────────────────────────────────
  router.post('/settings', (req, res) => {
    const { delayMin, delayMax, autoLive, broadcastLimit, broadcastMode, reverseMode, binarySearchMode } = req.body || {};
    const upd = {};
    if (delayMin != null)       upd.delayMin       = Math.max(500, Number(delayMin));
    if (delayMax != null)       upd.delayMax       = Math.max(upd.delayMin || 500, Number(delayMax));
    if (autoLive != null)       upd.autoLive       = !!autoLive;
    if (broadcastLimit != null) upd.broadcastLimit = Math.max(0, parseInt(broadcastLimit) || 0);
    if (broadcastMode != null && ['single', 'round_robin'].includes(broadcastMode)) upd.broadcastMode = broadcastMode;
    if (reverseMode != null)    upd.reverseMode    = !!reverseMode;
    if (binarySearchMode != null) upd.binarySearchMode = !!binarySearchMode;
    store.setSettings(upd);
    res.json({ ok: true, settings: store.getSettings() });
  });

  // ── POST /password/bot ────────────────────────────────────────────────────
  router.post('/password/bot', (req, res) => {
    const { password } = req.body || {};
    if (!password || password.length < 4) return res.status(400).json({ error: 'Password too short (min 4 chars)' });
    store.setBotPassword(password);
    res.json({ ok: true });
  });

  // ── POST /password/dashboard ──────────────────────────────────────────────
  router.post('/password/dashboard', (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (store.hasDashboardPassword() && !store.checkDashboardPassword(currentPassword)) {
      return res.status(401).json({ error: 'Current password incorrect' });
    }
    if (!newPassword || newPassword.length < 4) return res.status(400).json({ error: 'New password too short (min 4 chars)' });
    store.setDashboardPassword(newPassword);
    res.json({ ok: true });
  });

  // ── GET /history ──────────────────────────────────────────────────────────
  router.get('/history', (req, res) => {
    res.json(store.getHistory());
  });

  // ── POST /broadcast/abort ─────────────────────────────────────────────────
  router.post('/broadcast/abort', (req, res) => {
    if (!bQueue.isAnyRunning()) return res.status(400).json({ error: 'No broadcast running' });
    bQueue.abortAll();
    res.json({ ok: true });
  });

  return router;
};
