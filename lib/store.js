'use strict';
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_FILE = path.join(__dirname, '../data/store.json');

const hashPwd = (raw) => crypto.createHash('sha256').update('v2:' + raw).digest('hex');
const DAY_MS = 24 * 60 * 60 * 1000;
const REACHABILITY_RETRY_MS = {
  ENTITY_NOT_FOUND:      Infinity,
  USER_DELETED:          Infinity,
  PRIVACY_RESTRICTED:    30 * DAY_MS,
  USER_BLOCKED_ACCOUNT:  30 * DAY_MS,
  ACCESS_HASH_INVALID:   7 * DAY_MS,
  INVALID_PEER:          30 * DAY_MS,
};

const DEFAULTS = {
  botPassword:       null,
  dashboardPassword: null,
  superAdminId:      null,  // primary owner (first to set password)
  adminIds:          [],    // all admins including super admin
  userbots:          [],
  userState:         {},
  messages:          [],
  messageGroups:     [],
  blacklist:         [],
  settings:          { delayMin: 1000, delayMax: 3000, autoLive: false, broadcastLimit: 0, broadcastMode: 'single', reverseMode: false, binarySearchMode: false },
  broadcastHistory:  [],
  sentHistory:       {},
  reachabilityCache: {},
  authSessions:      {},
  userProfiles:      {}, // uid -> { firstName, lastName, username }
};

function freshDefaults() {
  return {
    ...DEFAULTS,
    settings: { ...DEFAULTS.settings },
    userbots: [],
    userState: {},
    messages: [],
    messageGroups: [],
    blacklist: [],
    broadcastHistory: [],
    sentHistory: {},
    reachabilityCache: {},
    authSessions: {},
    userProfiles: {},
  };
}

class Store {
  constructor() { this.d = this._load(); }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      const d   = { ...DEFAULTS, ...raw };
      if (!d.userState) d.userState = {};
      if (!d.userbots)  d.userbots  = [];
      if (!d.messageGroups) d.messageGroups = [];
      if (!d.sentHistory) d.sentHistory = {};
      if (!d.reachabilityCache) d.reachabilityCache = {};
      d.settings = { ...DEFAULTS.settings, ...(d.settings || {}) };
      if (!d.settings.broadcastLimit) d.settings.broadcastLimit = 0;
      if (!['single', 'round_robin'].includes(d.settings.broadcastMode)) d.settings.broadcastMode = 'single';
      delete d.activeAccountIndex;
      delete d.selectedLive;
      delete d.selectedMessageId;
      return d;
    } catch { return freshDefaults(); }
  }

  _save() {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(this.d, null, 2));
  }

  // ── Passwords ──────────────────────────────────────────────────────────────
  hasBotPassword()            { return !!this.d.botPassword; }
  setBotPassword(raw)         { this.d.botPassword = hashPwd(raw); this._save(); }
  checkBotPassword(raw)       { return this.d.botPassword === hashPwd(raw); }

  hasDashboardPassword()      { return !!this.d.dashboardPassword; }
  setDashboardPassword(raw)   { this.d.dashboardPassword = hashPwd(raw); this._save(); }
  checkDashboardPassword(raw) { return this.d.dashboardPassword === hashPwd(raw); }

  resetAllExceptAdmins() {
    const preserved = {
      botPassword: this.d.botPassword || null,
      superAdminId: this.d.superAdminId || null,
      adminIds: Array.isArray(this.d.adminIds) ? [...this.d.adminIds] : [],
    };
    if (preserved.superAdminId && !preserved.adminIds.includes(String(preserved.superAdminId))) {
      preserved.adminIds.push(String(preserved.superAdminId));
    }
    this.d = { ...freshDefaults(), ...preserved };
    this._save();
  }

  // ── Admin management (supports multiple admins) ───────────────────────────
  getSuperAdminId()    { return this.d.superAdminId; }
  setSuperAdminId(uid) {
    this.d.superAdminId = String(uid);
    if (!this.d.adminIds) this.d.adminIds = [];
    if (!this.d.adminIds.includes(String(uid))) this.d.adminIds.push(String(uid));
    this._save();
  }

  isAdmin(uid) {
    if (!this.d.adminIds) this.d.adminIds = [];
    // Backward compat: if adminIds empty but superAdminId set, treat it as the only admin
    if (this.d.adminIds.length === 0 && this.d.superAdminId) {
      return String(uid) === String(this.d.superAdminId);
    }
    // No admin set at all → everyone is admin (fresh install compat)
    if (this.d.adminIds.length === 0 && !this.d.superAdminId) return true;
    return this.d.adminIds.includes(String(uid));
  }

  addAdmin(uid) {
    if (!this.d.adminIds) this.d.adminIds = [];
    const id = String(uid);
    if (!this.d.adminIds.includes(id)) { this.d.adminIds.push(id); this._save(); return true; }
    return false; // already admin
  }

  removeAdmin(uid) {
    if (!this.d.adminIds) return false;
    const id  = String(uid);
    if (id === String(this.d.superAdminId)) return false; // can't remove primary owner
    const idx = this.d.adminIds.indexOf(id);
    if (idx === -1) return false;
    this.d.adminIds.splice(idx, 1); this._save(); return true;
  }

  getAdminIds() {
    if (!this.d.adminIds || this.d.adminIds.length === 0) {
      return this.d.superAdminId ? [String(this.d.superAdminId)] : [];
    }
    return [...this.d.adminIds];
  }

  // ── Bot user auth sessions ─────────────────────────────────────────────────
  _sess(uid) { return (this.d.authSessions[uid] ??= { ok: false, fails: 0, lockedUntil: 0 }); }
  isAuth(uid)   { return !!this._sess(uid).ok; }
  isLocked(uid) {
    const s = this._sess(uid);
    if (!s.lockedUntil || Date.now() >= s.lockedUntil) { s.lockedUntil = 0; return false; }
    return true;
  }
  lockRemain(uid) { return Math.max(0, Math.ceil((this._sess(uid).lockedUntil - Date.now()) / 1000)); }
  grantAuth(uid)  { const s = this._sess(uid); s.ok = true; s.fails = 0; s.lockedUntil = 0; this._save(); }
  revokeAuth(uid) { this._sess(uid).ok = false; this._save(); }
  failAuth(uid)   {
    const s = this._sess(uid);
    s.fails = (s.fails || 0) + 1;
    if (s.fails >= 5) s.lockedUntil = Date.now() + 10 * 60 * 1000;
    this._save();
    return s.fails;
  }

  // ── User profiles (name/username, saved on auth) ──────────────────────────
  saveUserProfile(uid, { firstName = '', lastName = '', username = '' }) {
    if (!this.d.userProfiles) this.d.userProfiles = {};
    this.d.userProfiles[String(uid)] = { firstName, lastName, username };
    this._save();
  }

  getUserProfile(uid) {
    return this.d.userProfiles?.[String(uid)] || null;
  }

  getUserDisplayName(uid) {
    const p = this.getUserProfile(uid);
    if (!p) return `User ${uid}`;
    const name = [p.firstName, p.lastName].filter(Boolean).join(' ');
    return name || p.username || `User ${uid}`;
  }

  getAllUsers() {
    if (!this.d.userProfiles) return [];
    return Object.entries(this.d.userProfiles).map(([uid, p]) => ({
      uid,
      ...p,
      isSuperAdmin: this.isAdmin(uid),
      accountCount: this.d.userbots.filter(b => String(b.ownerId) === String(uid)).length,
    }));
  }

  // ── Userbots ───────────────────────────────────────────────────────────────
  getUserbots() { return this.d.userbots; }

  getUserbotsFor(uid) {
    const sad = this.getSuperAdminId();
    const isSuper = sad ? String(uid) === String(sad) : true;
    if (isSuper) return this.d.userbots;
    return this.d.userbots.filter(b => b.ownerId && String(b.ownerId) === String(uid));
  }

  getUserbotIndicesFor(uid) {
    const sad = this.getSuperAdminId();
    const isSuper = sad ? String(uid) === String(sad) : true;
    return this.d.userbots
      .map((b, i) => {
        if (isSuper) return i;
        return (b.ownerId && String(b.ownerId) === String(uid)) ? i : null;
      })
      .filter(i => i !== null);
  }

  addUserbot(b, ownerId = null) {
    this.d.userbots.push({ ...b, ownerId: ownerId ? String(ownerId) : null });
    this._save();
    return this.d.userbots.length - 1;
  }

  updateUserbot(i, upd) {
    if (this.d.userbots[i]) { Object.assign(this.d.userbots[i], upd); this._save(); }
  }

  removeUserbot(i) {
    this.d.userbots.splice(i, 1);
    for (const uid of Object.keys(this.d.userState)) {
      const s = this.d.userState[uid];
      if (s.activeAccountIndex === i) s.activeAccountIndex = null;
      else if (s.activeAccountIndex != null && s.activeAccountIndex > i) s.activeAccountIndex--;
    }
    this._save();
  }

  // ── Per-user state ─────────────────────────────────────────────────────────
  _userState(uid) {
    const key = String(uid);
    if (!this.d.userState[key]) {
      this.d.userState[key] = { activeAccountIndex: null, selectedLive: null, selectedMessageId: null };
    }
    return this.d.userState[key];
  }

  getActiveIdx(uid)     { return this._userState(uid).activeAccountIndex; }
  setActiveIdx(uid, i)  { this._userState(uid).activeAccountIndex = i; this._save(); }

  getSelectedLive(uid)       { return this._userState(uid).selectedLive; }
  setSelectedLive(uid, live) { this._userState(uid).selectedLive = live; this._save(); }

  getSelectedMsgId(uid)      { return this._userState(uid).selectedMessageId; }
  setSelectedMsgId(uid, id)  { this._userState(uid).selectedMessageId = id; this._save(); }

  // ── Messages (per-user) ───────────────────────────────────────────────────
  // Every user (including admins) sees only their own messages
  getMessages()  { return this.d.messages; }

  getMessagesFor(uid) {
    return this.d.messages.filter(m => m.ownerId && String(m.ownerId) === String(uid));
  }

  getMessage(id) { return this.d.messages.find(m => m.id === id); }

  canAccessMessage(id, uid) {
    const m = this.getMessage(id);
    if (!m) return false;
    return m.ownerId && String(m.ownerId) === String(uid);
  }

  addMessage(m, uid = null) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.d.messages.push({ id, ...m, ownerId: uid ? String(uid) : null });
    this._save();
    return id;
  }

  updateMessage(id, upd) {
    const m = this.d.messages.find(m => m.id === id);
    if (!m) return false;
    Object.assign(m, upd); this._save(); return true;
  }

  deleteMessage(id) {
    const i = this.d.messages.findIndex(m => m.id === id);
    if (i === -1) return false;
    this.d.messages.splice(i, 1);
    if (!this.d.messageGroups) this.d.messageGroups = [];
    for (const g of this.d.messageGroups) {
      g.messageIds = (g.messageIds || []).filter(mid => mid !== id);
    }
    for (const uid of Object.keys(this.d.userState)) {
      if (this.d.userState[uid].selectedMessageId === id) {
        this.d.userState[uid].selectedMessageId = null;
      }
    }
    this._save(); return true;
  }

  // ── Message groups (per-user) ─────────────────────────────────────────────
  getMessageGroups() {
    if (!this.d.messageGroups) this.d.messageGroups = [];
    return this.d.messageGroups;
  }

  getMessageGroupsFor(uid) {
    return this.getMessageGroups().filter(g => g.ownerId && String(g.ownerId) === String(uid));
  }

  getMessageGroup(id) {
    return this.getMessageGroups().find(g => g.id === id);
  }

  canAccessMessageGroup(id, uid) {
    const g = this.getMessageGroup(id);
    if (!g) return false;
    return g.ownerId && String(g.ownerId) === String(uid);
  }

  addMessageGroup({ name, messageIds }, uid = null) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.getMessageGroups().push({
      id,
      name,
      messageIds: [...messageIds],
      ownerId: uid ? String(uid) : null,
    });
    this._save();
    return id;
  }

  deleteMessageGroup(id) {
    const groups = this.getMessageGroups();
    const i = groups.findIndex(g => g.id === id);
    if (i === -1) return false;
    groups.splice(i, 1);
    this._save();
    return true;
  }

  // ── Blacklist ──────────────────────────────────────────────────────────────
  getBlacklist()    { return this.d.blacklist; }
  addBlacklist(uid) {
    const id = String(uid);
    if (this.d.blacklist.includes(id)) return false;
    this.d.blacklist.push(id); this._save(); return true;
  }
  removeBlacklist(uid) {
    const i = this.d.blacklist.indexOf(String(uid));
    if (i === -1) return false;
    this.d.blacklist.splice(i, 1); this._save(); return true;
  }
  isBlacklisted(uid) { return this.d.blacklist.includes(String(uid)); }

  // ── Settings ───────────────────────────────────────────────────────────────
  getSettings()    { return { ...this.d.settings }; }
  setSettings(upd) {
    if (upd.broadcastMode != null && !['single', 'round_robin'].includes(upd.broadcastMode)) {
      delete upd.broadcastMode;
    }
    Object.assign(this.d.settings, upd);
    if (!['single', 'round_robin'].includes(this.d.settings.broadcastMode)) this.d.settings.broadcastMode = 'single';
    this._save();
  }

  // ── Broadcast history — stored with ownerUid so we can filter per user ─────
  addHistory(r) {
    this.d.broadcastHistory.unshift({ ...r, ts: Date.now() });
    if (this.d.broadcastHistory.length > 200) this.d.broadcastHistory.pop();
    this._save();
  }

  getHistory() { return this.d.broadcastHistory; }

  getHistoryFor(uid) {
    return this.d.broadcastHistory.filter(h => String(h.ownerUid) === String(uid));
  }

  // ── Duplicate Contact Protection ───────────────────────────────────────────
  hasContacted(ownerId, recipientId) {
    const ownerKey = String(ownerId);
    const recipientKey = String(recipientId);
    if (!this.d.sentHistory) this.d.sentHistory = {};
    if (!this.d.sentHistory[ownerKey]) return false;
    return !!this.d.sentHistory[ownerKey][recipientKey];
  }

  markRecipientAsContacted(ownerId, recipientId) {
    const ownerKey = String(ownerId);
    const recipientKey = String(recipientId);
    if (!this.d.sentHistory) this.d.sentHistory = {};
    if (!this.d.sentHistory[ownerKey]) this.d.sentHistory[ownerKey] = {};
    this.d.sentHistory[ownerKey][recipientKey] = true;
    this._save();
  }

  // ── Reachability Cache ─────────────────────────────────────────────────────
  getReachability(userId, now = Date.now()) {
    if (!this.d.reachabilityCache) this.d.reachabilityCache = {};
    const rec = this.d.reachabilityCache[String(userId)];
    if (!rec || rec.reachable !== false) return null;
    const retryAfter = REACHABILITY_RETRY_MS[rec.reason];
    if (retryAfter == null) return null;
    if (retryAfter !== Infinity && now - (rec.lastChecked || 0) >= retryAfter) return null;
    return rec;
  }

  markUserNotReachable(userId, reason, now = Date.now()) {
    if (!REACHABILITY_RETRY_MS.hasOwnProperty(reason)) return false;
    if (!this.d.reachabilityCache) this.d.reachabilityCache = {};
    this.d.reachabilityCache[String(userId)] = { reachable: false, reason, lastChecked: now };
    this._save();
    console.log(`[reachability] cached user=${userId} reason=${reason}`);
    return true;
  }
}

module.exports = new Store();
