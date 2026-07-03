'use strict';
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, '../data/contactHistory.json');

function emptyData() {
  return { admins: {} };
}

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!data.admins) data.admins = {};
    return data;
  } catch {
    return emptyData();
  }
}

function save(data) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function ensureAccount(data, adminId, accountKey, account = {}) {
  const adminKey = String(adminId);
  const key = String(accountKey);
  data.admins[adminKey] ??= { accounts: {} };
  data.admins[adminKey].accounts ??= {};
  data.admins[adminKey].accounts[key] ??= {
    phone: account.phone || key,
    sessionKey: account.sessionKey || account.session || key,
    recipients: {},
  };
  const rec = data.admins[adminKey].accounts[key];
  rec.phone = account.phone || rec.phone || key;
  rec.sessionKey = account.sessionKey || account.session || rec.sessionKey || key;
  rec.recipients ??= {};
  return rec;
}

function toDateKey(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function recordContact({ adminId, accountKey, account = {}, recipientId, sentAt = new Date().toISOString() }) {
  if (adminId == null || accountKey == null || recipientId == null) return false;
  const data = load();
  const acct = ensureAccount(data, adminId, accountKey, account);
  const rid = String(recipientId);
  if (acct.recipients[rid]) {
    acct.recipients[rid].lastSentAt = sentAt;
  } else {
    acct.recipients[rid] = {
      recipientId: rid,
      firstSentAt: sentAt,
      lastSentAt: sentAt,
    };
  }
  save(data);
  return true;
}

function getAccounts(adminId) {
  const data = load();
  return Object.entries(data.admins?.[String(adminId)]?.accounts || {}).map(([accountKey, account]) => ({
    accountKey,
    phone: account.phone || accountKey,
    sessionKey: account.sessionKey || '',
    count: Object.keys(account.recipients || {}).length,
  }));
}

function getRecipients(adminId, accountKey, dateFilter) {
  const data = load();
  const recipients = data.admins?.[String(adminId)]?.accounts?.[String(accountKey)]?.recipients || {};
  const wanted = toDateKey(dateFilter);
  return Object.values(recipients)
    .filter(r => !wanted || toDateKey(r.firstSentAt) === wanted)
    .map(r => ({
      recipientId: String(r.recipientId),
      firstSentAt: r.firstSentAt,
      lastSentAt: r.lastSentAt,
    }));
}

module.exports = {
  recordContact,
  getAccounts,
  getRecipients,
  toDateKey,
};
