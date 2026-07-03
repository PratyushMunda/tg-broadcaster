'use strict';

const API = '/api/admin';
let token = localStorage.getItem('dash_token') || '';

// ── Utilities ──────────────────────────────────────────────────────────────
async function req(method, path, body) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  };
  if (body != null) opts.body = JSON.stringify(body);
  const res = await fetch(API + path, opts);
  if (res.status === 401) { logout(); return null; }
  return res.json();
}

function get(path)        { return req('GET',    path); }
function post(path, body) { return req('POST',   path, body); }
function del(path)        { return req('DELETE', path); }

function showMsg(elId, text, isOk = true) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = text;
  el.className = `msg ${isOk ? 'ok' : 'error'}`;
  el.classList.remove('hidden');
  setTimeout(() => el.classList.add('hidden'), 4000);
}

function fmt(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

// ── Login ──────────────────────────────────────────────────────────────────
document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = document.getElementById('login-password').value;
  const res = await fetch(API + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const data = await res.json();
  if (data.token) {
    token = data.token;
    localStorage.setItem('dash_token', token);
    showDashboard();
  } else {
    document.getElementById('login-error').textContent = data.error || 'Login failed';
    document.getElementById('login-error').classList.remove('hidden');
  }
});

function logout() {
  post('/logout').catch(() => {});
  token = '';
  localStorage.removeItem('dash_token');
  document.getElementById('dashboard-screen').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
}

document.getElementById('logout-btn').addEventListener('click', logout);

// ── Sidebar navigation ─────────────────────────────────────────────────────
document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.section').forEach(s => s.classList.add('hidden'));
    btn.classList.add('active');
    const sec = btn.dataset.section;
    document.getElementById(`section-${sec}`)?.classList.remove('hidden');
    loadSection(sec);
  });
});

function loadSection(sec) {
  if (sec === 'overview')  refreshStatus();
  if (sec === 'accounts')  loadAccounts();
  if (sec === 'messages')  loadMessages();
  if (sec === 'blacklist') loadBlacklist();
  if (sec === 'settings')  loadSettings();
  if (sec === 'history')   loadHistory();
}

// ── Init ───────────────────────────────────────────────────────────────────
function showDashboard() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('dashboard-screen').classList.remove('hidden');
  refreshStatus();
}

window.addEventListener('load', () => {
  if (token) {
    // Verify token still valid
    get('/status').then(data => {
      if (data) showDashboard();
      else { token = ''; localStorage.removeItem('dash_token'); }
    });
  }
});

// ── Overview / Status ──────────────────────────────────────────────────────
async function refreshStatus() {
  const d = await get('/status');
  if (!d) return;

  document.getElementById('stat-accounts').textContent  = d.accounts;
  document.getElementById('stat-connected').textContent = d.connectedAccounts;
  document.getElementById('stat-messages').textContent  = d.messages;

  const broadcastEl = document.getElementById('stat-broadcast');
  const card        = document.getElementById('stat-broadcast-card');
  broadcastEl.textContent = d.broadcastRunning ? 'Running' : 'Idle';
  card.classList.toggle('running', d.broadcastRunning);

  document.getElementById('abort-btn').style.display = d.broadcastRunning ? 'inline-block' : 'none';

  document.getElementById('ov-active-account').textContent =
    d.activeAccount ? `${d.activeAccount.label} (${d.activeAccount.phone})` : 'None';

  document.getElementById('ov-live').textContent =
    d.selectedLive ? `${d.selectedLive.title} (${d.selectedLive.participantsCount} participants)` : 'None';

  // Find selected message name
  const msgs = await get('/messages');
  const selMsg = msgs?.find(m => m.selected);
  document.getElementById('ov-message').textContent = selMsg ? selMsg.name : 'None';

  if (d.lastBroadcast) {
    const lb = d.lastBroadcast;
    document.getElementById('ov-last-broadcast').textContent =
      `${lb.sent} sent / ${lb.failed} failed / ${lb.alreadyContacted || 0} already contacted — ${lb.account} — ${fmt(lb.ts)}`;
  } else {
    document.getElementById('ov-last-broadcast').textContent = 'None';
  }
}

async function abortBroadcast() {
  if (!confirm('Abort the running broadcast?')) return;
  await post('/broadcast/abort');
  refreshStatus();
}

// ── Accounts ───────────────────────────────────────────────────────────────
async function loadAccounts() {
  const data = await get('/accounts');
  if (!data) return;
  const tbody = document.getElementById('accounts-tbody');
  tbody.innerHTML = data.map(a => `
    <tr>
      <td>${a.index + 1}</td>
      <td>${esc(a.label)}</td>
      <td>${esc(a.phone)}</td>
      <td>
        <span class="badge ${a.connected ? 'badge-green' : 'badge-red'}">${a.connected ? 'Connected' : 'Disconnected'}</span>
        ${a.active ? '<span class="badge badge-blue" style="margin-left:4px">Active</span>' : ''}
      </td>
      <td style="display:flex;gap:6px">
        ${!a.active ? `<button class="btn-small" onclick="switchAccount(${a.index})">Set Active</button>` : ''}
        <button class="btn-small" onclick="healthCheck(${a.index})">Health</button>
        <button class="btn-small danger" onclick="removeAccount(${a.index})">Remove</button>
      </td>
    </tr>
  `).join('') || '<tr><td colspan="5" style="color:var(--muted);text-align:center">No accounts</td></tr>';
}

async function switchAccount(index) {
  await post(`/accounts/${index}/switch`);
  loadAccounts();
}

async function healthCheck(index) {
  const r = await post(`/accounts/${index}/health`);
  if (r) alert(r.ok ? 'Account is healthy.' : `Issue: ${r.reason}`);
}

async function removeAccount(index) {
  if (!confirm('Remove this account?')) return;
  await del(`/accounts/${index}`);
  loadAccounts();
}

// ── Messages ───────────────────────────────────────────────────────────────
async function loadMessages() {
  const data = await get('/messages');
  if (!data) return;
  const tbody = document.getElementById('messages-tbody');
  tbody.innerHTML = data.map(m => `
    <tr>
      <td>${esc(m.name)} ${m.selected ? '<span class="badge badge-blue">Selected</span>' : ''}</td>
      <td><span class="badge badge-green">${m.type}</span></td>
      <td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted)">
        ${esc(m.type === 'text' ? (m.text || '').slice(0, 80) : (m.caption || '(media)'))}
      </td>
      <td style="display:flex;gap:6px">
        ${!m.selected ? `<button class="btn-small" onclick="selectMessage('${m.id}')">Select</button>` : ''}
        <button class="btn-small danger" onclick="deleteMessage('${m.id}')">Delete</button>
      </td>
    </tr>
  `).join('') || '<tr><td colspan="4" style="color:var(--muted);text-align:center">No messages</td></tr>';
}

async function selectMessage(id) {
  await post(`/messages/${id}/select`);
  loadMessages();
}

async function deleteMessage(id) {
  if (!confirm('Delete this message?')) return;
  await del(`/messages/${id}`);
  loadMessages();
}

// ── Blacklist ──────────────────────────────────────────────────────────────
async function loadBlacklist() {
  const data = await get('/blacklist');
  if (!data) return;
  const ul = document.getElementById('blacklist-list');
  ul.innerHTML = data.map(id => `
    <li>${esc(id)}<button onclick="removeBlacklist('${id}')" title="Remove">&#x2715;</button></li>
  `).join('') || '<li style="color:var(--muted)">Empty</li>';
}

async function addBlacklist() {
  const val = document.getElementById('blacklist-input').value.trim();
  if (!val || isNaN(val)) return alert('Enter a valid numeric Telegram User ID.');
  await post('/blacklist', { userId: val });
  document.getElementById('blacklist-input').value = '';
  loadBlacklist();
}

async function removeBlacklist(id) {
  await del(`/blacklist/${id}`);
  loadBlacklist();
}

// ── Settings ───────────────────────────────────────────────────────────────
async function loadSettings() {
  const s = await get('/settings');
  if (!s) return;
  document.getElementById('set-delay-min').value = s.delayMin / 1000;
  document.getElementById('set-delay-max').value = s.delayMax / 1000;
  document.getElementById('set-autolive').checked = s.autoLive;
  document.getElementById('set-reverse-mode').checked = !!s.reverseMode;
  document.getElementById('set-binary-search-mode').checked = !!s.binarySearchMode;
  document.getElementById('set-broadcast-mode').value = s.broadcastMode || 'single';
  toggleBroadcastModeWarning();
}

function toggleBroadcastModeWarning() {
  const mode = document.getElementById('set-broadcast-mode')?.value || 'single';
  document.getElementById('broadcast-mode-warning')?.classList.toggle('hidden', mode !== 'round_robin');
}

async function saveSettings() {
  const min = parseFloat(document.getElementById('set-delay-min').value);
  const max = parseFloat(document.getElementById('set-delay-max').value);
  const al  = document.getElementById('set-autolive').checked;
  const reverseMode = document.getElementById('set-reverse-mode').checked;
  const binarySearchMode = document.getElementById('set-binary-search-mode').checked;
  const broadcastMode = document.getElementById('set-broadcast-mode').value;
  if (isNaN(min) || isNaN(max) || min < 1 || max < min) {
    showMsg('settings-msg', 'Invalid delay values.', false);
    return;
  }
  const r = await post('/settings', { delayMin: min * 1000, delayMax: max * 1000, autoLive: al, broadcastMode, reverseMode, binarySearchMode });
  if (r?.ok) showMsg('settings-msg', 'Settings saved.', true);
  else showMsg('settings-msg', r?.error || 'Error saving.', false);
}

// ── History ────────────────────────────────────────────────────────────────
async function loadHistory() {
  const data = await get('/history');
  if (!data) return;
  const tbody = document.getElementById('history-tbody');
  tbody.innerHTML = data.map(h => `
    <tr>
      <td>${fmt(h.ts)}</td>
      <td>${esc(h.account)}</td>
      <td>${esc(h.live)}</td>
      <td style="color:var(--success)">${h.sent}</td>
      <td style="color:var(--danger)">${h.failed}</td>
      <td style="color:var(--muted)">${h.skipped}</td>
      <td style="color:var(--muted)">${h.alreadyContacted || 0}</td>
      <td>${h.elapsed}s</td>
    </tr>
  `).join('') || '<tr><td colspan="8" style="color:var(--muted);text-align:center">No history</td></tr>';
}

// ── Security ───────────────────────────────────────────────────────────────
async function changeBotPassword() {
  const pwd = document.getElementById('bot-pwd-new').value.trim();
  if (!pwd || pwd.length < 4) { showMsg('bot-pwd-msg', 'Minimum 4 characters.', false); return; }
  const r = await post('/password/bot', { password: pwd });
  if (r?.ok) { showMsg('bot-pwd-msg', 'Bot password changed.', true); document.getElementById('bot-pwd-new').value = ''; }
  else showMsg('bot-pwd-msg', r?.error || 'Error', false);
}

async function changeDashboardPassword() {
  const cur = document.getElementById('dash-pwd-current').value;
  const nw  = document.getElementById('dash-pwd-new').value.trim();
  if (!nw || nw.length < 4) { showMsg('dash-pwd-msg', 'Minimum 4 characters.', false); return; }
  const r = await post('/password/dashboard', { currentPassword: cur, newPassword: nw });
  if (r?.ok) {
    showMsg('dash-pwd-msg', 'Dashboard password changed. Please log in again.', true);
    setTimeout(logout, 2000);
  } else showMsg('dash-pwd-msg', r?.error || 'Error', false);
}

// ── HTML escape ────────────────────────────────────────────────────────────
function esc(str) {
  return String(str ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Make functions available globally (called from HTML onclick) ────────────
Object.assign(window, {
  refreshStatus, abortBroadcast,
  loadAccounts, switchAccount, healthCheck, removeAccount,
  loadMessages, selectMessage, deleteMessage,
  loadBlacklist, addBlacklist, removeBlacklist,
  loadSettings, saveSettings,
  loadHistory,
  changeBotPassword, changeDashboardPassword,
});
