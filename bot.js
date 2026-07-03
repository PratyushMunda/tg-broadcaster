'use strict';
require('dotenv').config();
const path          = require('path');
const express       = require('express');
const { Telegraf, Markup } = require('telegraf');

const store         = require('./lib/store');
const ubMgr         = require('./lib/userbotManager');
const bQueue        = require('./lib/broadcastQueue');
const liveMonitor   = require('./lib/liveMonitor');
const contactHistory = require('./lib/contactHistory');
const followupSchedule = require('./lib/followupSchedule');
const FollowupBroadcast = require('./lib/followupBroadcast');
const { createWebApi }    = require('./webApi');
const createDashboardApi  = require('./dashboardApi');

const BOT_TOKEN    = process.env.BOT_TOKEN;
const MINI_APP_URL = process.env.MINI_APP_URL;
const WEB_PORT     = Number(process.env.WEB_PORT) || 3000;

if (!BOT_TOKEN) { console.error('BOT_TOKEN is required'); process.exit(1); }

const bot = new Telegraf(BOT_TOKEN);
const followupBroadcast = new FollowupBroadcast({ store, ubMgr, botToken: BOT_TOKEN });

const liveScanCache = new Map(); // uid -> lives[]
const pending       = new Map(); // uid -> { type, data }
const followupScheduleTimers = new Map();
const menuKeyboardShown = new Set();

const persistentMenuKB = Markup.keyboard([
  ['📢 Broadcast', '👥 Accounts'],
  ['💬 Saved Messages', '📅 Schedule'],
  ['🔁 Follow-up Broadcast', '⚙ Settings'],
  ['📡 Scan Lives', '📊 Status', '🚫 Blacklist'],
]).resize();

// ── Admin check (supports multiple admins) ────────────────────────────────
function isSuperAdmin(uid) { return store.isAdmin(uid); }
function isPrimaryOwner(uid) {
  const sad = store.getSuperAdminId();
  return sad ? String(uid) === String(sad) : true;
}

// ── Notification helpers ───────────────────────────────────────────────────
function notifyUser(uid, text, extra = {}) {
  if (store.isAuth(uid)) {
    bot.telegram.sendMessage(String(uid), text, { parse_mode: 'Markdown', ...extra }).catch(() => {});
  }
}

function notifyAll(text, extra = {}) {
  for (const [userId, s] of Object.entries(store.d.authSessions)) {
    if (s.ok) {
      bot.telegram.sendMessage(userId, text, { parse_mode: 'Markdown', ...extra }).catch(() => {});
    }
  }
}

// Notify all admins, optionally skipping one (e.g. the user who triggered the event)
function notifyAdmins(text, extra = {}, excludeUid = null) {
  for (const id of store.getAdminIds()) {
    if (excludeUid != null && String(id) === String(excludeUid)) continue;
    notifyUser(id, text, extra);
  }
}

// ── Auth ───────────────────────────────────────────────────────────────────
function isAuth(uid) { return !store.hasBotPassword() || store.isAuth(uid); }

async function promptPassword(ctx) {
  const uid = ctx.from?.id;
  if (store.isLocked(uid))
    return ctx.reply(`🔒 Too many failed attempts. Try again in ${store.lockRemain(uid)}s.`);
  pending.set(uid, { type: 'awaitingPassword' });
  return ctx.reply('🔒 Enter Access Password:');
}

const ack = (ctx) => ctx.answerCbQuery().catch(() => {});

// ── Progress bar helper ────────────────────────────────────────────────────
function buildBar(pct, len = 10) {
  const filled = Math.round(pct / 100 * len);
  return '█'.repeat(filled) + '░'.repeat(len - filled);
}

function messageLabel(m) {
  if (!m) return 'Missing message';
  const mediaMark = m.type === 'text' ? '' : ' 📎';
  return `${m.name} [${m.type}]${mediaMark}`;
}

function getResolvedGroupMessages(group) {
  return (group?.messageIds || []).map(id => store.getMessage(id)).filter(Boolean);
}

const IST_OFFSET_MINUTES = 5 * 60 + 30;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;

function toIstDate(date) {
  return new Date(new Date(date).getTime() + IST_OFFSET_MS);
}

function makeIstDate(year, month, day, hour = 0, minute = 0) {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0) - IST_OFFSET_MS);
}

function getIstParts(date) {
  const d = toIstDate(date);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

function parseDateInput(text) {
  const m = String(text || '').trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const d = makeIstDate(Number(m[3]), Number(m[2]), Number(m[1]));
  const parts = getIstParts(d);
  if (parts.year !== Number(m[3]) || parts.month !== Number(m[2]) || parts.day !== Number(m[1])) return null;
  return d;
}

function parseDateTimeInput(text) {
  const m = String(text || '').trim().match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})$/);
  if (!m) return null;
  const d = makeIstDate(Number(m[3]), Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]));
  const parts = getIstParts(d);
  if (
    parts.year !== Number(m[3]) ||
    parts.month !== Number(m[2]) ||
    parts.day !== Number(m[1]) ||
    parts.hour !== Number(m[4]) ||
    parts.minute !== Number(m[5])
  ) return null;
  return d;
}

function formatDateLabel(date) {
  const { year, month, day } = getIstParts(date);
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
}

function formatDateTimeLabel(date) {
  const { year, month, day, hour, minute } = getIstParts(date);
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

// ── Per-user setup state ───────────────────────────────────────────────────
function setupState(uid) {
  const allBots = store.getUserbots();
  const idx     = store.getActiveIdx(uid);
  const live    = store.getSelectedLive(uid);
  const msgId   = store.getSelectedMsgId(uid);
  const msg     = msgId ? store.getMessage(msgId) : null;
  const account = (idx != null && allBots[idx]) ? allBots[idx] : null;
  return { allBots, idx, live, msg, account };
}

// ── Home screen ───────────────────────────────────────────────────────────
function homeText(uid) {
  const { account, live, msg } = setupState(uid);
  const lines = [
    `${account ? '✅' : '1️⃣'} Account: ${account ? account.label || account.phone : 'Not set'}`,
    `${live    ? '✅' : '2️⃣'} Live:    ${live    ? live.title                       : 'Not selected'}`,
    `${msg     ? '✅' : '3️⃣'} Message: ${msg     ? msg.name                         : 'Not selected'}`,
  ];
  const hint = !account
    ? '\n👆 Start by adding or selecting an account.'
    : !live
    ? '\n👆 Now scan for a live stream.'
    : !msg
    ? '\n👆 Now set a message to send.'
    : '\n🚀 Everything is ready! Tap Broadcast.';
  return `📡 *VC Broadcaster*\n\n${lines.join('\n')}${hint}`;
}

function homeKB(uid) {
  const { account, live, msg } = setupState(uid);
  const idx = store.getActiveIdx(uid);
  const isRunning = idx != null && bQueue.isRunningOn(idx);
  const mainRows = [
    [Markup.button.callback('📢 Broadcast', 'broadcast'), Markup.button.callback('👥 Accounts', 'accounts')],
    [Markup.button.callback('💬 Saved Messages', 'messages'), Markup.button.callback('📅 Schedule', 'schedule')],
    [Markup.button.callback('🔁 Follow-up Broadcast', 'followup'), Markup.button.callback('⚙ Settings', 'settings')],
  ];

  if (isRunning) {
    // Find other accounts that are NOT currently broadcasting
    const myIndices = store.getUserbotIndicesFor(uid);
    const myBots    = store.getUserbotsFor(uid);
    const freeAccounts = myIndices
      .map((gi, li) => ({ gi, label: myBots[li]?.label || myBots[li]?.phone, connected: myBots[li]?.connected }))
      .filter(a => a.gi !== idx && !bQueue.isRunningOn(a.gi) && a.connected);

    const switchRows = freeAccounts.slice(0, 3).map(a =>
      [Markup.button.callback(`📱 Use ${a.label}`, `switch:${a.gi}`)]
    );

    return Markup.inlineKeyboard([
      [Markup.button.callback('⏳ Broadcast Running...', 'broadcast_status')],
      [Markup.button.callback('🛑 Stop Broadcast', 'stopbroadcast')],
      ...switchRows,
      ...mainRows,
      [Markup.button.callback('📊 Status', 'status'), Markup.button.callback('🚫 Blacklist', 'blacklist_ui')],
    ]);
  }

  if (account && live && msg) {
    return Markup.inlineKeyboard([
      ...mainRows,
      [Markup.button.callback('📡 Re-scan Lives', 'lives'),   Markup.button.callback('💬 Messages', 'messages')],
      [Markup.button.callback('📊 Status',        'status'),   Markup.button.callback('🚫 Blacklist', 'blacklist_ui')],
    ]);
  }

  if (!account) {
    return Markup.inlineKeyboard([
      ...mainRows,
      [Markup.button.callback('👤 Add / Select Account', 'accounts')],
      [Markup.button.callback('📊 Status', 'status'), Markup.button.callback('🚫 Blacklist', 'blacklist_ui')],
    ]);
  }

  if (!live) {
    return Markup.inlineKeyboard([
      ...mainRows,
      [Markup.button.callback('📡 Scan Lives', 'lives')],
      [Markup.button.callback('📊 Status', 'status'), Markup.button.callback('🚫 Blacklist', 'blacklist_ui')],
    ]);
  }

  return Markup.inlineKeyboard([
    ...mainRows,
    [Markup.button.callback('💬 Set / Select Message', 'messages')],
    [Markup.button.callback('📡 Re-scan Lives', 'lives')],
    [Markup.button.callback('📊 Status', 'status'), Markup.button.callback('🚫 Blacklist', 'blacklist_ui')],
  ]);
}

async function showHome(ctx) {
  const uid = ctx.from?.id;
  if (uid != null && !menuKeyboardShown.has(String(uid))) {
    menuKeyboardShown.add(String(uid));
    await ctx.reply('📋 Menu button enabled below.', persistentMenuKB);
  }
  return ctx.reply(homeText(uid), { parse_mode: 'Markdown', ...homeKB(uid) });
}

// ── /start ─────────────────────────────────────────────────────────────────
bot.start(async (ctx) => {
  const uid = ctx.from.id;
  if (!store.hasBotPassword()) {
    pending.set(uid, { type: 'awaitingNewPassword', data: { isFirstSetup: true } });
    return ctx.reply(
      '👋 *Welcome to VC Broadcaster!*\n\nFirst time setup — set a password to protect this bot:',
      { parse_mode: 'Markdown' }
    );
  }
  if (!isAuth(uid)) return promptPassword(ctx);
  return showHome(ctx);
});

bot.command('menu', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  return showHome(ctx);
});

bot.action('home', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  return showHome(ctx);
});

bot.action('broadcast_status', async (ctx) => {
  await ack(ctx);
  ctx.reply('A broadcast is currently running. Use /stopbroadcast to stop it.');
});

bot.action('schedule', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  return ctx.reply('📅 *Schedule*\n\nChoose what you want to schedule.', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🔁 Schedule Follow-up Broadcast', 'followup')],
      [Markup.button.callback('🏠 Home', 'home')],
    ]),
  });
});

// ── Accounts screen ────────────────────────────────────────────────────────
async function showAccounts(ctx) {
  const uid       = ctx.from.id;
  const myBots    = store.getUserbotsFor(uid);
  const myIndices = store.getUserbotIndicesFor(uid);
  const activeIdx = store.getActiveIdx(uid);

  // ── No accounts yet ─────────────────────────────────────────────────────
  if (!myBots.length) {
    const msg = '👤 *My Accounts*\n\n⚠️ You have not added any accounts yet.\n\nYou need to add your own Telegram account to start broadcasting.\n\nTap *Add My Account* below to get started.';
    return ctx.reply(msg, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('➕ Add My Account', 'add:account')],
        [Markup.button.callback('🏠 Home', 'home')],
      ]),
    });
  }

  const activeBot = activeIdx != null ? store.getUserbots()[activeIdx] : null;

  // ── Only the user's own accounts ────────────────────────────────────────
  let text = `👤 *My Accounts*\n\n`;
  text += activeBot && myIndices.includes(activeIdx)
    ? `🟢 *Using:* ${activeBot.label || activeBot.phone}\n\n`
    : `⚠️ No account selected\n\n`;
  text += `*Your accounts:*\n`;
  text += myBots.map((b, li) => {
    const gi = myIndices[li];
    const running = bQueue.isRunningOn(gi) ? ' 📤' : '';
    return `${gi === activeIdx ? '▶️' : `${li + 1}.`} ${b.label || b.phone}  ${b.connected ? '🟢' : '🔴'}${running}`;
  }).join('\n');

  const switchRows = myBots.map((b, li) => {
    const gi = myIndices[li];
    const running = bQueue.isRunningOn(gi) ? ' 📤' : '';
    return [Markup.button.callback(
      gi === activeIdx
        ? `▶️ ${b.label || b.phone}${running}  ← using now`
        : `📱 ${b.label || b.phone}${running}`,
      `switch:${gi}`
    )];
  });

  return ctx.reply(text, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      ...switchRows,
      [Markup.button.callback('➕ Add My Account', 'add:account'), Markup.button.callback('🗑 Remove', 'remove:account')],
      [Markup.button.callback('💊 Health Check', 'health'),         Markup.button.callback('🏠 Home', 'home')],
    ]),
  });
}

bot.action('accounts',       async (ctx) => { await ack(ctx); if (!isAuth(ctx.from.id)) return; await showAccounts(ctx); });
bot.command('accounts',      async (ctx) => { if (!isAuth(ctx.from.id)) return promptPassword(ctx); await showAccounts(ctx); });
bot.command('switchaccount', async (ctx) => { if (!isAuth(ctx.from.id)) return promptPassword(ctx); await showAccounts(ctx); });

bot.action('add:account', async (ctx) => {
  await ack(ctx);
  if (MINI_APP_URL) {
    return ctx.reply('Tap below to add a Telegram account:',
      Markup.inlineKeyboard([
        [Markup.button.webApp('➕ Add Account', MINI_APP_URL)],
        [Markup.button.callback('⬅️ Back', 'accounts')],
      ])
    );
  }
  ctx.reply('Set MINI_APP_URL in .env to enable account login.');
});
bot.command('login', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (MINI_APP_URL) return ctx.reply('Tap to add account:', Markup.inlineKeyboard([[Markup.button.webApp('➕ Add Account', MINI_APP_URL)]]));
  ctx.reply('Set MINI_APP_URL in .env to enable account login.');
});

bot.action('remove:account', async (ctx) => {
  await ack(ctx);
  const uid       = ctx.from.id;
  const myBots    = store.getUserbotsFor(uid);
  const myIndices = store.getUserbotIndicesFor(uid);
  if (!myBots.length) return ctx.reply('No accounts to remove.');
  ctx.reply('Select account to remove:',
    Markup.inlineKeyboard([
      ...myBots.map((b, li) => [Markup.button.callback(`🗑 ${b.label || b.phone}`, `remove:${myIndices[li]}`)]),
      [Markup.button.callback('⬅️ Back', 'accounts')],
    ])
  );
});

bot.command('remove', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  const uid       = ctx.from.id;
  const myBots    = store.getUserbotsFor(uid);
  const myIndices = store.getUserbotIndicesFor(uid);
  if (!myBots.length) return ctx.reply('No accounts to remove.');
  ctx.reply('Select account to remove:',
    Markup.inlineKeyboard(myBots.map((b, li) => [Markup.button.callback(`🗑 ${b.label || b.phone}`, `remove:${myIndices[li]}`)]))
  );
});

bot.action(/^switch:(\d+)$/, async (ctx) => {
  await ack(ctx);
  const uid     = ctx.from.id;
  const idx     = parseInt(ctx.match[1]);
  const allBots = store.getUserbots();
  if (!allBots[idx]) return ctx.reply('Account not found.');
  if (String(allBots[idx].ownerId) !== String(uid)) {
    return ctx.reply('❌ You can only use accounts you added.');
  }
  store.setActiveIdx(uid, idx);
  const label = allBots[idx].label || allBots[idx].phone;
  // Show home screen immediately so they can start broadcasting right away
  return ctx.reply(
    `✅ *Switched to ${label}*\n\n${homeText(uid)}`,
    { parse_mode: 'Markdown', ...homeKB(uid) }
  );
});

bot.action(/^remove:(\d+)$/, async (ctx) => {
  await ack(ctx);
  const uid     = ctx.from.id;
  const idx     = parseInt(ctx.match[1]);
  const allBots = store.getUserbots();
  if (!allBots[idx]) return ctx.reply('Account not found.');
  if (String(allBots[idx].ownerId) !== String(uid)) {
    return ctx.reply('❌ You can only remove accounts you added.');
  }
  if (bQueue.isRunningOn(idx)) return ctx.reply('❌ A broadcast is running on this account. Stop it first.');
  const label = allBots[idx].label || allBots[idx].phone;
  await ubMgr.disconnect(idx);
  store.removeUserbot(idx);
  ctx.reply(`🗑 *${label}* removed.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts'), Markup.button.callback('🏠 Home', 'home')]]) }
  );
  notifyAdmins(`🗑 *Account Removed*\n\n${label} was removed by ${store.getUserDisplayName(uid)}.`, {}, uid);
});

bot.action('health', async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  const idx = store.getActiveIdx(uid);
  if (idx == null) return ctx.reply('No active account selected.', Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts')]]));
  await ctx.reply('Checking...');
  const r = await ubMgr.getAccountHealth(idx);
  const b = store.getUserbots()[idx];
  ctx.reply(r.ok ? `✅ ${b.label || b.phone} is healthy.` : `❌ ${b.label || b.phone}: ${r.reason}`,
    Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts'), Markup.button.callback('🏠 Home', 'home')]])
  );
});
bot.command('health', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  const uid = ctx.from.id;
  const idx = store.getActiveIdx(uid);
  if (idx == null) return ctx.reply('No active account.');
  await ctx.reply('Checking...');
  const r = await ubMgr.getAccountHealth(idx);
  const b = store.getUserbots()[idx];
  ctx.reply(r.ok ? `✅ ${b.label || b.phone} is healthy.` : `❌ ${b.label || b.phone}: ${r.reason}`);
});

// ── Lives screen ───────────────────────────────────────────────────────────
bot.action('lives',    async (ctx) => { await ack(ctx); if (!isAuth(ctx.from.id)) return; await doScanLives(ctx); });
bot.command('lives',   async (ctx) => { if (!isAuth(ctx.from.id)) return promptPassword(ctx); await doScanLives(ctx); });
bot.command('selectlive', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  const lives = liveScanCache.get(ctx.from.id);
  if (!lives?.length) return ctx.reply('No scan results. Use /lives to scan first.');
  await showLivesList(ctx, lives);
});

async function doScanLives(ctx) {
  const uid = ctx.from?.id;
  const idx = store.getActiveIdx(uid);
  if (idx == null) {
    return ctx.reply('❌ No active account selected.',
      Markup.inlineKeyboard([[Markup.button.callback('👤 Go to Accounts', 'accounts')]]));
  }
  await ctx.reply('🔍 Scanning for active lives...');
  try {
    const lives = await ubMgr.getActiveLives(idx);
    if (!lives.length) {
      return ctx.reply(
        'No active voice chats or live streams found.\n\nMake sure your account is in a channel that has an active live.',
        Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Scan Again', 'lives')],
          [Markup.button.callback('🏠 Home', 'home')],
        ])
      );
    }
    liveScanCache.set(uid, lives);
    await showLivesList(ctx, lives);
  } catch (err) {
    ctx.reply(`❌ Scan failed: ${err.message}`,
      Markup.inlineKeyboard([[Markup.button.callback('🔄 Try Again', 'lives'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }
}

async function showLivesList(ctx, lives) {
  const text = lives.map(l =>
    `🔴 *${l.title}*\nParticipants: ${l.participantsCount}`
  ).join('\n\n');
  const buttons = lives.map((l, i) => [Markup.button.callback(`✅ ${l.title}`, `setlive:${i}`)]);
  buttons.push([Markup.button.callback('🔄 Scan Again', 'lives'), Markup.button.callback('🏠 Home', 'home')]);
  ctx.reply(`*Active Lives Found:*\n\n${text}\n\nTap to select:`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) }
  );
}

bot.action(/^setlive:(\d+)$/, async (ctx) => {
  await ack(ctx);
  const uid   = ctx.from.id;
  const lives = liveScanCache.get(uid);
  const live  = lives?.[parseInt(ctx.match[1])];
  if (!live) return ctx.reply('Scan expired. Tap below to scan again.', Markup.inlineKeyboard([[Markup.button.callback('📡 Scan Lives', 'lives')]]));
  store.setSelectedLive(uid, live);
  const msgId = store.getSelectedMsgId(uid);
  const msg   = msgId ? store.getMessage(msgId) : null;
  ctx.reply(
    `✅ *Live Selected*\n\n${live.title}\nParticipants: ${live.participantsCount}\n\n${msg ? '💬 Message already set. Ready to broadcast!' : '👆 Next: set a message to send.'}`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(
      msg
        ? [[Markup.button.callback('📢 Broadcast Now', 'broadcast')],
           [Markup.button.callback('💬 Change Message', 'messages'), Markup.button.callback('🏠 Home', 'home')]]
        : [[Markup.button.callback('💬 Set Message', 'messages')],
           [Markup.button.callback('🏠 Home', 'home')]]
    )}
  );
});

// ── Messages screen ────────────────────────────────────────────────────────
bot.action('messages', async (ctx) => { await ack(ctx); if (!isAuth(ctx.from.id)) return; await showMessages(ctx); });
bot.command('msglist', async (ctx) => { if (!isAuth(ctx.from.id)) return promptPassword(ctx); await showMessages(ctx); });

async function showMessages(ctx) {
  const uid        = ctx.from.id;
  const msgs       = store.getMessagesFor(uid);
  const selectedId = store.getSelectedMsgId(uid);
  const groups     = store.getMessageGroupsFor(uid);

  if (!msgs.length) {
    return ctx.reply(
      '💬 *Messages*\n\nNo messages saved yet.\nSend a message (text, photo, video, GIF, document) after tapping Add.',
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback('➕ Add Message', 'add:message')],
        [Markup.button.callback('🏠 Home', 'home')],
      ])}
    );
  }

  const lines = msgs.map((m, i) =>
    `${m.id === selectedId ? '✅' : `${i + 1}.`} ${messageLabel(m)}`
  ).join('\n');

  const selectRows = msgs.map(m => [
    Markup.button.callback(`${m.id === selectedId ? '✅ ' : ''}${messageLabel(m)}`, `selectmsg:${m.id}`),
  ]);

  ctx.reply(
    `💬 *My Messages*\n\n${lines}\n\nGroups: ${groups.length}\n\nTap to select for broadcast:`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
      ...selectRows,
      [Markup.button.callback('➕ Add', 'add:message'), Markup.button.callback('✏️ Edit', 'edit:message'), Markup.button.callback('🗑 Delete', 'delete:message')],
      [Markup.button.callback('🧩 Groups', 'groups'), Markup.button.callback('➕ Create Group', 'create_group')],
      [Markup.button.callback('👁 Preview', 'preview:message'), Markup.button.callback('🏠 Home', 'home')],
    ])}
  );
}

bot.action('add:message', async (ctx) => {
  await ack(ctx);
  pending.set(ctx.from.id, { type: 'awaitingMsgKind', data: {} });
  ctx.reply('Choose message type:', Markup.inlineKeyboard([
    [Markup.button.callback('Text Message', 'msgtype:text')],
    [Markup.button.callback('Media Message', 'msgtype:media')],
  ]));
});
bot.command('setmsg', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  pending.set(ctx.from.id, { type: 'awaitingMsgKind', data: {} });
  ctx.reply('Choose message type:', Markup.inlineKeyboard([
    [Markup.button.callback('Text Message', 'msgtype:text')],
    [Markup.button.callback('Media Message', 'msgtype:media')],
  ]));
});

bot.action(/^msgtype:(text|media)$/, async (ctx) => {
  await ack(ctx);
  pending.set(ctx.from.id, { type: 'awaitingMsgName', data: { kind: ctx.match[1] } });
  ctx.reply('Enter a name for this message:');
});

bot.action('edit:message', async (ctx) => {
  await ack(ctx);
  const uid  = ctx.from.id;
  const msgs = store.getMessagesFor(uid);
  if (!msgs.length) return ctx.reply('No messages saved.');
  ctx.reply('Select message to edit:', Markup.inlineKeyboard([
    ...msgs.map(m => [Markup.button.callback(m.name, `editmsg:${m.id}`)]),
    [Markup.button.callback('⬅️ Back', 'messages')],
  ]));
});
bot.action('delete:message', async (ctx) => {
  await ack(ctx);
  const uid  = ctx.from.id;
  const msgs = store.getMessagesFor(uid);
  if (!msgs.length) return ctx.reply('No messages saved.');
  ctx.reply('Select message to delete:', Markup.inlineKeyboard([
    ...msgs.map(m => [Markup.button.callback(`🗑 ${m.name}`, `deletemsg:${m.id}`)]),
    [Markup.button.callback('⬅️ Back', 'messages')],
  ]));
});
bot.action('preview:message', async (ctx) => {
  await ack(ctx);
  const uid  = ctx.from.id;
  const msgs = store.getMessagesFor(uid);
  if (!msgs.length) return ctx.reply('No messages saved.');
  ctx.reply('Select message to preview:', Markup.inlineKeyboard([
    ...msgs.map(m => [Markup.button.callback(m.name, `previewmsg:${m.id}`)]),
    [Markup.button.callback('⬅️ Back', 'messages')],
  ]));
});

bot.action(/^selectmsg:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  if (!store.canAccessMessage(ctx.match[1], uid)) return ctx.reply('❌ Message not found.');
  const msg = store.getMessage(ctx.match[1]);
  store.setSelectedMsgId(uid, ctx.match[1]);
  const live = store.getSelectedLive(uid);
  ctx.reply(
    `✅ *Message Selected*\n\n"${msg.name}" [${msg.type}]\n\n${live ? '🚀 Everything is ready! Start broadcast?' : '👆 Next: scan for a live stream.'}`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(
      live
        ? [[Markup.button.callback('📢 Broadcast Now', `startbroadcast:${ctx.match[1]}`)],
           [Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]]
        : [[Markup.button.callback('📡 Scan Lives', 'lives')],
           [Markup.button.callback('🏠 Home', 'home')]]
    )}
  );
});

bot.action(/^editmsg:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  if (!store.canAccessMessage(ctx.match[1], uid)) return ctx.reply('❌ Message not found.');
  const msg = store.getMessage(ctx.match[1]);
  pending.set(uid, { type: 'awaitingMsgEdit', data: { id: ctx.match[1], name: msg.name } });
  ctx.reply(`Editing: *${msg.name}*\n\nSend the new content:`, { parse_mode: 'Markdown' });
});
bot.action(/^deletemsg:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  if (!store.canAccessMessage(ctx.match[1], uid)) return ctx.reply('❌ Message not found.');
  const msg = store.getMessage(ctx.match[1]);
  store.deleteMessage(ctx.match[1]);
  ctx.reply(`🗑 "${msg.name}" deleted.`,
    Markup.inlineKeyboard([[Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]])
  );
});
bot.action(/^previewmsg:(.+)$/, async (ctx) => {
  await ack(ctx);
  const msg = store.getMessage(ctx.match[1]);
  if (!msg) return ctx.reply('Message not found.');
  await ctx.reply(`👁 *${msg.name}* [${msg.type}]`, { parse_mode: 'Markdown' });
  if (msg.type === 'text') { await ctx.reply(msg.text); }
  else if (msg.fileId) {
    try {
      await mediaPreview(ctx, msg);
    } catch { await ctx.reply('(Could not preview media)'); }
  }
});

async function showGroups(ctx) {
  const uid = ctx.from.id;
  const groups = store.getMessageGroupsFor(uid);
  if (!groups.length) {
    return ctx.reply('🧩 *Message Groups*\n\nNo groups saved yet.',
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
        [Markup.button.callback('➕ Create Group', 'create_group')],
        [Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')],
      ])}
    );
  }

  const lines = groups.map((g, i) => {
    const messages = getResolvedGroupMessages(g);
    return `${i + 1}. ${g.name} (${messages.length} messages)\n${messages.map((m, n) => `   ${n + 1}. ${messageLabel(m)}`).join('\n')}`;
  }).join('\n\n');
  const rows = groups.map(g => [Markup.button.callback(`📢 ${g.name}`, `startgroup:${g.id}`)]);
  rows.push([Markup.button.callback('➕ Create Group', 'create_group')]);
  rows.push([Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]);

  ctx.reply(`🧩 *Message Groups*\n\n${lines}\n\nTap a group to broadcast it:`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
  );
}

async function showGroupPicker(ctx, state) {
  const uid = ctx.from.id;
  const msgs = store.getMessagesFor(uid);
  const selected = state.data.messageIds || [];
  const rows = msgs.map(m => {
    const pos = selected.indexOf(m.id);
    const prefix = pos === -1 ? '➕' : `${pos + 1}.`;
    return [Markup.button.callback(`${prefix} ${messageLabel(m)}`, `group_pick:${m.id}`)];
  });
  rows.push([Markup.button.callback('✅ Save Group', 'group_save')]);
  rows.push([Markup.button.callback('❌ Cancel', 'groups')]);

  const selectedLines = selected
    .map((id, i) => `${i + 1}. ${messageLabel(store.getMessage(id))}`)
    .join('\n') || 'None yet';

  return ctx.reply(
    `🧩 *Create Group:* ${state.data.name}\n\nSelected order:\n${selectedLines}\n\nTap messages in the order they should be sent.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
  );
}

bot.action('groups', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  pending.delete(ctx.from.id);
  await showGroups(ctx);
});
bot.command('sendgroup', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  await showGroups(ctx);
});
bot.action('create_group', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  if (!store.getMessagesFor(ctx.from.id).length) return ctx.reply('Create at least one message first.',
    Markup.inlineKeyboard([[Markup.button.callback('➕ Add Message', 'add:message')]])
  );
  pending.set(ctx.from.id, { type: 'awaitingGroupName', data: {} });
  ctx.reply('Enter a name for this group:');
});
bot.command('create_group', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!store.getMessagesFor(ctx.from.id).length) return ctx.reply('Create at least one message first.');
  pending.set(ctx.from.id, { type: 'awaitingGroupName', data: {} });
  ctx.reply('Enter a name for this group:');
});

bot.action(/^group_pick:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  const state = pending.get(uid);
  if (state?.type !== 'awaitingGroupSelect') return ctx.reply('Start with /create_group.');
  if (!store.canAccessMessage(ctx.match[1], uid)) return ctx.reply('Message not found.');
  state.data.messageIds = state.data.messageIds || [];
  const existing = state.data.messageIds.indexOf(ctx.match[1]);
  if (existing === -1) state.data.messageIds.push(ctx.match[1]);
  else state.data.messageIds.splice(existing, 1);
  pending.set(uid, state);
  await showGroupPicker(ctx, state);
});

bot.action('group_save', async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  const state = pending.get(uid);
  if (state?.type !== 'awaitingGroupSelect') return ctx.reply('Start with /create_group.');
  const messageIds = state.data.messageIds || [];
  if (!messageIds.length) return ctx.reply('Select at least one message for this group.');
  const id = store.addMessageGroup({ name: state.data.name, messageIds }, uid);
  pending.delete(uid);
  ctx.reply(`✅ Group saved: ${state.data.name}`,
    Markup.inlineKeyboard([[Markup.button.callback('📢 Send Group', `startgroup:${id}`)], [Markup.button.callback('🧩 Groups', 'groups'), Markup.button.callback('🏠 Home', 'home')]])
  );
});

// ── Broadcast ──────────────────────────────────────────────────────────────
bot.action('broadcast', async (ctx) => { await ack(ctx); if (!isAuth(ctx.from.id)) return; await doBroadcastMenu(ctx); });
bot.command('broadcast', async (ctx) => { if (!isAuth(ctx.from.id)) return promptPassword(ctx); await doBroadcastMenu(ctx); });

function showFollowupDateMenu(ctx) {
  return ctx.reply('Choose previously contacted members.', Markup.inlineKeyboard([
    [Markup.button.callback("Today's Members", 'followup_date:today')],
    [Markup.button.callback("Yesterday's Members", 'followup_date:yesterday')],
    [Markup.button.callback('Custom Date', 'followup_custom')],
    [Markup.button.callback('🏠 Home', 'home')],
  ]));
}

function showFollowupAccounts(ctx, state) {
  const uid = ctx.from.id;
  const accounts = contactHistory.getAccounts(uid)
    .filter(a => contactHistory.getRecipients(uid, a.accountKey, state.data.sourceDate).length > 0);

  if (!accounts.length) {
    pending.delete(uid);
    return ctx.reply('No recipients found.', Markup.inlineKeyboard([[Markup.button.callback('🔁 Follow-up Broadcast', 'followup'), Markup.button.callback('🏠 Home', 'home')]]));
  }

  pending.set(uid, state);
  return ctx.reply('Choose which Telegram account should send the follow-up.', Markup.inlineKeyboard([
    ...accounts.map(a => [Markup.button.callback(`${a.phone}`, `followup_account:${encodeURIComponent(a.accountKey)}`)]),
    [Markup.button.callback('Cancel', 'followup_cancel')],
  ]));
}

function showFollowupMessages(ctx, state) {
  const uid = ctx.from.id;
  const msgs = store.getMessagesFor(uid);
  if (!msgs.length) {
    pending.delete(uid);
    return ctx.reply('No messages saved.', Markup.inlineKeyboard([[Markup.button.callback('💬 Saved Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]]));
  }
  pending.set(uid, state);
  return ctx.reply('Select Saved Message.', Markup.inlineKeyboard([
    ...msgs.map(m => [Markup.button.callback(`${m.name} [${m.type}]`, `followup_msg:${m.id}`)]),
    [Markup.button.callback('Cancel', 'followup_cancel')],
  ]));
}

function findAccountIndexForKey(uid, accountKey) {
  const indices = store.getUserbotIndicesFor(uid);
  return indices.find(i => {
    const b = store.getUserbots()[i];
    return b && String(b.phone || b.label || i) === String(accountKey);
  });
}

async function runFollowupBroadcastJob({ uid, chatId, sourceDate, sourceDateLabel, accountKey, messageId, scheduledJobId = null }) {
  const accountIndex = findAccountIndexForKey(uid, accountKey);
  const msg = store.getMessage(messageId);
  const recipients = contactHistory.getRecipients(uid, accountKey, sourceDate);
  const account = accountIndex != null ? store.getUserbots()[accountIndex] : null;

  if (!msg || !account || !recipients.length) {
    const reason = !msg ? 'saved message is missing' : !account ? 'account is not available' : 'no recipients found';
    if (scheduledJobId) followupSchedule.updateJob(scheduledJobId, { status: 'failed', finishedAt: new Date().toISOString(), error: reason });
    await bot.telegram.sendMessage(chatId, `❌ Scheduled follow-up could not start: ${reason}.`).catch(() => {});
    return;
  }

  if (followupBroadcast.isRunning(uid)) {
    const reason = 'another follow-up broadcast is already running';
    if (scheduledJobId) followupSchedule.updateJob(scheduledJobId, { status: 'failed', finishedAt: new Date().toISOString(), error: reason });
    await bot.telegram.sendMessage(chatId, `❌ Scheduled follow-up could not start: ${reason}.`).catch(() => {});
    return;
  }

  if (scheduledJobId) followupSchedule.updateJob(scheduledJobId, { status: 'running', startedAt: new Date().toISOString() });

  const progressMsg = await bot.telegram.sendMessage(
    chatId,
    `🔁 *Follow-up Broadcasting*\n\n${buildBar(0)} 0%\n\nSent:\n0\n\nFailed:\n0\n\nRemaining:\n${recipients.length}\n\nCurrent Account:\n${account.phone || account.label || accountKey}`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('Cancel', 'followup_stop')]])}
  );
  let lastEditAt = 0;

  try {
    const result = await followupBroadcast.start({
      uid,
      accountIndex,
      accountKey,
      sourceDate,
      recipients,
      message: msg,
      onProgress: ({ sent, failed, remaining, total, account: acct }) => {
        const now = Date.now();
        if (now - lastEditAt < 1500 && remaining !== 0) return;
        lastEditAt = now;
        const done = sent + failed;
        const pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0;
        bot.telegram.editMessageText(
          chatId, progressMsg.message_id, null,
          `🔁 *Follow-up Broadcasting*\n\n${buildBar(pct)} ${pct}%\n\n` +
          `Sent:\n${sent}\n\nFailed:\n${failed}\n\nRemaining:\n${remaining}\n\nCurrent Account:\n${acct.phone || acct.label || accountKey}`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('Cancel', 'followup_stop')]])}
        ).catch(() => {});
      },
    });

    if (scheduledJobId) {
      followupSchedule.updateJob(scheduledJobId, {
        status: result.cancelled ? 'cancelled' : 'completed',
        finishedAt: new Date().toISOString(),
        sent: result.sent,
        failed: result.failed,
      });
    }

    await bot.telegram.sendMessage(
      chatId,
      `${result.cancelled ? '🛑 Follow-up Broadcast Stopped' : '✅ Follow-up Broadcast Completed'}\n\n` +
      `Account:\n${result.account.phone || result.account.label || accountKey}\n\n` +
      `Source Date:\n${sourceDateLabel}\n\n` +
      `Recipients:\n${result.total}\n\n` +
      `Sent:\n${result.sent}\n\n` +
      `Failed:\n${result.failed}\n\n` +
      `Time:\n${result.elapsed}`,
      Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'home')]])
    ).catch(() => {});
  } catch (err) {
    if (scheduledJobId) followupSchedule.updateJob(scheduledJobId, { status: 'failed', finishedAt: new Date().toISOString(), error: err.message });
    await bot.telegram.sendMessage(chatId, `❌ Follow-up broadcast error: ${err.message}`).catch(() => {});
  }
}

function armFollowupSchedule(job) {
  if (!job?.id || !job.runAt) return;
  if (followupScheduleTimers.has(job.id)) clearTimeout(followupScheduleTimers.get(job.id));
  const delay = Math.max(0, new Date(job.runAt).getTime() - Date.now());
  const maxDelay = 2_147_000_000;
  const timer = setTimeout(() => {
    followupScheduleTimers.delete(job.id);
    if (delay > maxDelay) return armFollowupSchedule(job);
    runFollowupBroadcastJob({
      uid: job.uid,
      chatId: job.chatId,
      sourceDate: job.sourceDate,
      sourceDateLabel: job.sourceDateLabel,
      accountKey: job.accountKey,
      messageId: job.messageId,
      scheduledJobId: job.id,
    });
  }, Math.min(delay, maxDelay));
  timer.unref?.();
  followupScheduleTimers.set(job.id, timer);
}

bot.action('followup', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  return showFollowupDateMenu(ctx);
});

bot.action(/^followup_date:(today|yesterday)$/, async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  const sourceDate = ctx.match[1] === 'today' ? new Date() : addDays(new Date(), -1);
  return showFollowupAccounts(ctx, {
    type: 'followup',
    data: { sourceDate: sourceDate.toISOString(), sourceDateLabel: formatDateLabel(sourceDate) },
  });
});

bot.action('followup_custom', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  pending.set(ctx.from.id, { type: 'awaitingFollowupDate', data: {} });
  return ctx.reply('Enter date\n\nDD/MM/YYYY');
});

bot.action(/^followup_account:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  if (!isAuth(uid)) return;
  const state = pending.get(uid);
  if (state?.type !== 'followup') return showFollowupDateMenu(ctx);
  const accountKey = decodeURIComponent(ctx.match[1]);
  const accountIndex = findAccountIndexForKey(uid, accountKey);
  if (accountIndex == null) return ctx.reply('Selected account is not available.', Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts')]]));
  const recipients = contactHistory.getRecipients(uid, accountKey, state.data.sourceDate);
  if (!recipients.length) {
    pending.delete(uid);
    return ctx.reply('No recipients found.');
  }
  state.data.accountKey = accountKey;
  state.data.accountIndex = accountIndex;
  state.data.recipients = recipients;
  return showFollowupMessages(ctx, state);
});

bot.action(/^followup_msg:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  if (!isAuth(uid)) return;
  const state = pending.get(uid);
  if (state?.type !== 'followup') return showFollowupDateMenu(ctx);
  if (!store.canAccessMessage(ctx.match[1], uid)) return ctx.reply('❌ Message not found.');
  const msg = store.getMessage(ctx.match[1]);
  const account = store.getUserbots()[state.data.accountIndex];
  state.data.messageId = msg.id;
  pending.set(uid, state);
  return ctx.reply(
    `*Follow-up Broadcast*\n\n` +
    `Source Date:\n${state.data.sourceDateLabel}\n\n` +
    `Sending Account:\n${account?.phone || account?.label || state.data.accountKey}\n\n` +
    `Recipients:\n${state.data.recipients.length}\n\n` +
    `Message:\n${msg.name}\n\n` +
    `Start Broadcast?`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
      [Markup.button.callback('Start Now', 'followup_start'), Markup.button.callback('Schedule', 'followup_schedule')],
      [Markup.button.callback('Cancel', 'followup_cancel')],
    ])}
  );
});

bot.action('followup_start', async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  if (!isAuth(uid)) return;
  const state = pending.get(uid);
  if (state?.type !== 'followup') return showFollowupDateMenu(ctx);
  pending.delete(uid);
  return runFollowupBroadcastJob({
    uid,
    chatId: ctx.chat.id,
    sourceDate: state.data.sourceDate,
    sourceDateLabel: state.data.sourceDateLabel,
    accountKey: state.data.accountKey,
    messageId: state.data.messageId,
  });
});

bot.action('followup_schedule', async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  if (!isAuth(uid)) return;
  const state = pending.get(uid);
  if (state?.type !== 'followup') return showFollowupDateMenu(ctx);
  state.type = 'awaitingFollowupSchedule';
  pending.set(uid, state);
  return ctx.reply('Enter schedule date and time\n\nDD/MM/YYYY HH:mm\n\nExample: 30/06/2026 21:30');
});

bot.action('followup_cancel', async (ctx) => {
  await ack(ctx);
  pending.delete(ctx.from.id);
  return ctx.reply('Cancelled.', Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'home')]]));
});

bot.action('followup_stop', async (ctx) => {
  await ack(ctx);
  const stopped = followupBroadcast.cancel(ctx.from.id);
  return ctx.reply(stopped ? 'Stopping follow-up broadcast after the current send finishes.' : 'No follow-up broadcast is running.');
});

async function doBroadcastMenu(ctx) {
  const uid  = ctx.from?.id;
  const { account, live, msg } = setupState(uid);
  const msgs = store.getMessagesFor(uid);
  const idx  = store.getActiveIdx(uid);

  if (!account) return ctx.reply('❌ No active account.',
    Markup.inlineKeyboard([[Markup.button.callback('👤 Go to Accounts', 'accounts')]]));
  if (!live) return ctx.reply('❌ No live selected.',
    Markup.inlineKeyboard([[Markup.button.callback('📡 Scan Lives', 'lives')]]));
  if (!msgs.length) return ctx.reply('❌ No messages saved.',
    Markup.inlineKeyboard([[Markup.button.callback('💬 Add Message', 'add:message')]]));
  if (bQueue.isRunningOn(idx)) return ctx.reply(`⚠️ A broadcast is already running on *${account.label || account.phone}*.\nUse /stopbroadcast to cancel it.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🛑 Stop Broadcast', 'stopbroadcast'), Markup.button.callback('🏠 Home', 'home')]])}
  );

  await ctx.reply('🔍 Checking if live is still active...');
  try {
    const currentLives = await ubMgr.getActiveLives(idx);
    const stillLive    = currentLives.find(l => l.chatId === live.chatId);

    if (!stillLive) {
      store.setSelectedLive(uid, null);
      if (!currentLives.length) {
        return ctx.reply(
          `⚠️ *Live Ended*\n\n"${live.title}" is no longer active and no other lives were found.`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
            [Markup.button.callback('🔄 Scan Again', 'lives')],
            [Markup.button.callback('🏠 Home', 'home')],
          ])}
        );
      }
      liveScanCache.set(uid, currentLives);
      const text = currentLives.map(l => `🔴 *${l.title}*\nParticipants: ${l.participantsCount}`).join('\n\n');
      const buttons = currentLives.map((l, i) => [Markup.button.callback(`✅ ${l.title}`, `setlive:${i}`)]);
      buttons.push([Markup.button.callback('🏠 Home', 'home')]);
      return ctx.reply(
        `⚠️ *Live Ended*\n\n"${live.title}" is no longer active.\n\n*Other active lives:*\n\n${text}\n\nSelect one:`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) }
      );
    }

    store.setSelectedLive(uid, { ...live, participantsCount: stillLive.participantsCount });
  } catch { /* proceed with cached live info */ }

  const updatedLive = store.getSelectedLive(uid) || live;
  const selectedId  = store.getSelectedMsgId(uid);
  const groups      = store.getMessageGroupsFor(uid);
  const rows = msgs.map(m => [
    Markup.button.callback(`${m.id === selectedId ? '✅ ' : ''}${m.name} [${m.type}]`, `startbroadcast:${m.id}`),
  ]);
  if (groups.length) {
    rows.push(...groups.map(g => [Markup.button.callback(`🧩 ${g.name}`, `startgroup:${g.id}`)]));
  }
  rows.push([Markup.button.callback('🏠 Home', 'home')]);

  ctx.reply(
    `📢 *Start Broadcast*\n\n🔴 Live: *${updatedLive.title}*\nParticipants: ${updatedLive.participantsCount}\n\nSelect message or group to send:`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
  );
}

bot.action(/^startbroadcast:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid  = ctx.from.id;
  const id   = ctx.match[1];
  if (!store.canAccessMessage(id, uid)) return ctx.reply('❌ Message not found.');
  const msg  = store.getMessage(id);
  return startCampaign(ctx, { messageSequence: [msg], campaignLabel: messageLabel(msg), selectedMessageId: id });
});

bot.action(/^startgroup:(.+)$/, async (ctx) => {
  await ack(ctx);
  const uid = ctx.from.id;
  const id = ctx.match[1];
  if (!store.canAccessMessageGroup(id, uid)) return ctx.reply('❌ Group not found.');
  const group = store.getMessageGroup(id);
  const messageSequence = getResolvedGroupMessages(group);
  if (!messageSequence.length) return ctx.reply('❌ This group has no valid messages.');
  return startCampaign(ctx, { messageSequence, campaignLabel: `Group: ${group.name}` });
});

async function startCampaign(ctx, { messageSequence, campaignLabel, selectedMessageId = null }) {
  const uid  = ctx.from.id;
  const msg  = messageSequence[0];

  const idx  = store.getActiveIdx(uid);
  const live = store.getSelectedLive(uid);
  if (idx == null) return ctx.reply('❌ No active account.', Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts')]]));
  if (!live)       return ctx.reply('❌ No live selected.', Markup.inlineKeyboard([[Markup.button.callback('📡 Scan Lives', 'lives')]]));
  if (bQueue.isRunningOn(idx)) return ctx.reply('Already running on this account. Use /stopbroadcast to cancel.');

  if (selectedMessageId) store.setSelectedMsgId(uid, selectedMessageId);
  await ctx.reply(`⏳ Fetching participants from *${live.title}*...`, { parse_mode: 'Markdown' });

  let data;
  try {
    data = await ubMgr.getVcParticipants(live.chatId, idx);
  } catch (err) {
    return ctx.reply(`❌ Failed to fetch participants: ${err.message}`,
      Markup.inlineKeyboard([[Markup.button.callback('🔄 Try Again', 'broadcast'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  const { participants, count, source } = data;
  const bl        = store.getBlacklist();
  const settings  = store.getSettings();
  const { broadcastLimit } = settings;
  const broadcastMode = settings.broadcastMode === 'round_robin' ? 'round_robin' : 'single';
  const reverseMode = !!settings.reverseMode;
  const binarySearchMode = !!settings.binarySearchMode;
  const isChannelFallback = source === 'channel_members';

  let reachable = participants.filter(p => !p.isBot && !p.deleted && !p.restricted && !p.premium && !bl.includes(String(p.id)));
  let broadcastTargets = reachable.map(p => ({ id: p.id, accessHash: p.accessHash }));
  if (reverseMode) broadcastTargets.reverse();
  const skipped = participants.length - reachable.length;
  const targetCount = broadcastTargets.length;
  reachable = null;

  // Show success target only (do not limit participants here)
  let limitNotice = '';
  if (broadcastLimit > 0) {
    limitNotice = `\n🎯 Success Target: *${broadcastLimit}* successful deliveries`;
  }

  const sourceNote = isChannelFallback
    ? `\nℹ️ _All VC participants joined anonymously — broadcasting to channel members instead_`
    : '';

  await ctx.reply(
    `👥 *${isChannelFallback ? 'Channel Members' : 'VC Participants'} Found:* ${count}\n` +
    `✅ *Reachable Users:* ${targetCount}\n` +
    `⏭ *Skipped (bots/restricted/premium):* ${skipped}\n` +
    `🔁 *Reverse Mode:* ${reverseMode ? 'ON' : 'OFF'}` +
    `\n🔎 *Binary Search Mode:* ${binarySearchMode ? 'ON' : 'OFF'}` +
    limitNotice + sourceNote,
    { parse_mode: 'Markdown' }
  );

  if (targetCount === 0) {
    broadcastTargets = null;
    return ctx.reply('No reachable participants after filtering.',
      Markup.inlineKeyboard([[Markup.button.callback('📡 Scan Lives Again', 'lives'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  const chatId = ctx.chat.id;

  // ── Sender pool: collector only in single mode, all free accounts in round-robin mode
  const myIndices = store.getUserbotIndicesFor(uid);
  const pool = broadcastMode === 'round_robin'
    ? myIndices.filter(i => store.getUserbots()[i]?.connected && !bQueue.isRunningOn(i))
    : (store.getUserbots()[idx]?.connected && !bQueue.isRunningOn(idx) ? [idx] : []);

  if (pool.length === 0) {
    const noAccountMsg = broadcastMode === 'round_robin'
      ? '❌ No connected accounts available for broadcasting (all are busy or disconnected).'
      : '❌ The collector account is not available for broadcasting.';
    broadcastTargets = null;
    return ctx.reply(noAccountMsg,
      Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  const labelFor = (i) => {
    const acct = store.getUserbots()[i];
    return acct?.label || acct?.phone || `Account #${i + 1}`;
  };
  const poolLabels = pool.map(labelFor);
  if (broadcastMode === 'single') {
    console.log(`[broadcast] mode=single collector=#${idx + 1} sender=#${idx + 1}`);
  } else {
    console.log(`[broadcast] mode=round_robin collector=#${idx + 1}`);
  }

  let progressTargetStr = broadcastLimit > 0 ? `\n🎯 Success Target: ${broadcastLimit}\nSuccessful Sends: 0/${broadcastLimit}` : '';

  const progressMsg = await ctx.reply(
    `📢 *Broadcast Started*\n` +
    `Live: ${live.title}\n` +
    `Campaign: ${campaignLabel}\n` +
    `${binarySearchMode ? 'Mode: Binary Search\n' : ''}` +
    `Accounts: ${poolLabels.join(', ')}\n\n` +
    `${buildBar(0)} 0%${progressTargetStr}\n\nSent: 0  Failed: 0\nAlready Contacted: 0\nTotal: 0/${targetCount}`,
    { parse_mode: 'Markdown' }
  );
  const progressMsgId = progressMsg.message_id;

  let lastEditAt = 0;

  const broadcastStartMsg =
    `📤 *Broadcast Started*\n\nBy: ${store.getUserDisplayName(uid)}\nLive: ${live.title}\nCampaign: ${campaignLabel}\nTargets: ${targetCount}\nAccounts: ${poolLabels.join(', ')}${reverseMode ? '\nReverse Mode: ON' : ''}${binarySearchMode ? '\nBinary Search Mode: ON' : ''}`;
  notifyUser(uid, broadcastStartMsg);
  notifyAdmins(broadcastStartMsg, {}, uid);

  const rr = bQueue.startRoundRobin(uid, pool);

  rr.start({
    ctx,
    participants: broadcastTargets,
    initialSkipped: skipped,
    successLimit: broadcastLimit,
    msgObj: msg,
    msgSequence: messageSequence,
    botToken: BOT_TOKEN,
    uid,
    liveChatId: live.chatId,
    broadcastMode,
    binarySearchMode,
    collectorAccountIdx: idx,

    onProgress: (sent, failed, sk, total, alreadyContacted, reachabilityStats = {}) => {
      const now = Date.now();
      if (now - lastEditAt < 2000) return;
      lastEditAt = now;
      const cachedReachabilitySkipped = reachabilityStats.cachedReachabilitySkipped || 0;
      const done = sent + failed + (alreadyContacted || 0) + cachedReachabilitySkipped;

      let pct = 0;
      if (broadcastLimit > 0) {
        pct = Math.round((sent / broadcastLimit) * 100);
      } else {
        pct = total > 0 ? Math.round((done / total) * 100) : 0;
      }
      if (pct > 100) pct = 100;

      let targetStr = broadcastLimit > 0 ? `\n🎯 Success Target: ${broadcastLimit}\nSuccessful Sends: ${sent}/${broadcastLimit}` : '';

      bot.telegram.editMessageText(
        chatId, progressMsgId, null,
        `📢 *Broadcasting...*\n` +
        `Live: ${live.title}\n` +
        `Campaign: ${campaignLabel}\n` +
        `${binarySearchMode ? 'Mode: Binary Search\n' : ''}` +
        `Accounts: ${poolLabels.join(', ')}\n\n` +
        `${buildBar(pct)} *${pct}%*${targetStr}\n\n` +
        `✅ Sent: ${sent}  ❌ Failed: ${failed}\n` +
        `⏭️ Already Contacted: ${alreadyContacted}\n` +
        `📵 Skipped Cached: ${cachedReachabilitySkipped}\n` +
        `Total: ${done}/${total}`,
        { parse_mode: 'Markdown' }
      ).catch(() => {});
    },

    onFloodWait: (accountIdx, sec) => {
      const text = `⏳ *FloodWait Triggered*\n\n${labelFor(accountIdx)} is waiting ${sec}s before continuing...`;
      bot.telegram.sendMessage(chatId, text, { parse_mode: 'Markdown' }).catch(() => {});
      notifyAdmins(text, {}, uid);
    },

    onAccountFlood: (accountIdx, reason) => {
      const noteMap = {
        peerflood: 'hit PEER\\_FLOOD',
        media:     'failed to send media',
        loggedout: 'was logged out',
      };
      const note = noteMap[reason] || 'failed';
      const remaining = rr.accountIndices.map(labelFor);
      bot.telegram.sendMessage(chatId,
        `🔄 *${labelFor(accountIdx)}* ${note} and was removed from rotation.\n` +
        (remaining.length > 0
          ? `Continuing with: ${remaining.join(', ')}`
          : `⚠️ No accounts left — broadcast will stop.`),
        { parse_mode: 'Markdown' }
      ).catch(() => {});

      if (reason === 'peerflood') {
        notifyAdmins(`🚫 *Account Restricted*\n\n${labelFor(accountIdx)} hit PEER\\_FLOOD and was removed from rotation.`, {}, uid);
      } else if (reason === 'loggedout') {
        notifyAdmins(`🚪 *Account Logged Out*\n\n${labelFor(accountIdx)} was logged out and removed from rotation.`, {}, uid);
      }
    },

    onDone: (sent, failed, sk, total, elapsed, stopReason, failReasons, perAccount, alreadyContacted, reachabilityStats = {}) => {
      bQueue.finishRoundRobin(uid, pool);
      broadcastTargets = null;

      let pct = 0;
      if (broadcastLimit > 0) {
        pct = Math.round((sent / broadcastLimit) * 100);
      } else {
        pct = total > 0 ? Math.round((sent / total) * 100) : 0;
      }
      if (pct > 100) pct = 100;

      const isAborted = stopReason === 'aborted';
      const noMore    = stopReason === 'peerflood' || stopReason === 'media' || stopReason === 'loggedout';
      const noSuccess = stopReason === 'no_success';

      bot.telegram.editMessageText(
        chatId, progressMsgId, null,
        isAborted
          ? `🛑 *Broadcast Aborted*\n\n${buildBar(pct)} ${pct}%`
          : noSuccess
          ? `🔎 *No Successful Recipient Found*\n\n${buildBar(pct)} ${pct}%`
          : noMore
          ? `🚫 *All Accounts Restricted*\n\n${buildBar(pct)} ${pct}%`
          : `${pct >= 100 ? '✅' : '📊'} *Broadcast Completed*\n\n${buildBar(100)} 100%`,
        { parse_mode: 'Markdown' }
      ).catch(() => {});

      let stopNote = '';
      if (isAborted) stopNote = `\n🛑 *Stopped:* Manually aborted`;
      else if (stopReason === 'peerflood') stopNote = `\n🚫 *Stopped:* All accounts hit PEER\\_FLOOD`;
      else if (stopReason === 'media')     stopNote = `\n🚫 *Stopped:* All accounts failed to send media`;
      else if (stopReason === 'loggedout') stopNote = `\n🚪 *Stopped:* All accounts were logged out`;
      else if (stopReason === 'target_reached') stopNote = `\n🎯 *Stopped:* Success target reached`;
      else if (stopReason === 'no_success') stopNote = `\n🔎 *Stopped:* No successful recipient found`;

      const reasonLabels = {
        ENTITY_NOT_FOUND:     'Entity Not Found',
        PRIVACY_RESTRICTED:   'Privacy Restricted',
        USER_BLOCKED_ACCOUNT: 'User Blocked Account',
        INVALID_PEER:         'Invalid Peer',
        USER_DELETED:         'User Deleted',
        ACCESS_HASH_INVALID:  'Access Hash Invalid',
        bot:                  'Bot',
        error:                'Other',
        privacy:              'Privacy Restricted',
        deactivated:          'User Deleted',
        unreachable:          'Entity Not Found',
      };
      const reachabilityReasons = reachabilityStats.reachabilityReasons || {};
      const cachedReachabilitySkipped = reachabilityStats.cachedReachabilitySkipped || 0;
      const notReachable = Object.values(reachabilityReasons).reduce((sum, n) => sum + n, 0);
      const reasonLines = Object.entries(reachabilityReasons)
        .map(([reason, n]) => `• ${reasonLabels[reason] || reason}: ${n}`);

      // Build failure reason breakdown
      const reasonParts = [];
      for (const [reason, n] of Object.entries(failReasons)) {
        reasonParts.push(`${reasonLabels[reason] || reason}: ${n}`);
      }
      const failNote = reasonParts.length > 0 ? `\n_${reasonParts.join('  |  ')}_` : '';

      // Per-account breakdown
      const accountLines = pool.map(i => {
        const stats = perAccount.get(i) || { sent: 0, failed: 0 };
        return `• ${labelFor(i)}: ✅${stats.sent} ❌${stats.failed}`;
      });

      let limitReport = broadcastLimit > 0 ? `*Success Target:* ${broadcastLimit}\n*Successful Sends:* ${sent}/${broadcastLimit}\n` : `*Messages Sent:* ${sent}\n`;

      bot.telegram.sendMessage(
        chatId,
        `📋 *Broadcast Report*\n` +
        `${'─'.repeat(22)}\n` +
        `*Accounts Used:*\n${accountLines.join('\n')}\n\n` +
        `*Selected Live:*\n${live.title}\n\n` +
        `*Campaign:*\n${campaignLabel}\n\n` +
        `*${isChannelFallback ? 'Channel Members' : 'VC Participants'} Found:* ${count}\n\n` +
        `*Reachable:* ${Math.max(0, total - notReachable)}\n` +
        `*Not Reachable:* ${notReachable}\n` +
        (reasonLines.length ? `\n*Reasons:*\n${reasonLines.join('\n')}\n\n` : '\n') +
        `*Already Contacted By You:* ${alreadyContacted || 0}\n` +
        `*Bots/Restricted/Blacklisted:* ${sk}\n\n` +
        limitReport +
        `*Skipped Cached:* ${cachedReachabilitySkipped}\n` +
        `*Failed During Send:* ${failed}${failNote}\n\n` +
        `*Total Processed:* ${sent + failed + (alreadyContacted || 0) + cachedReachabilitySkipped}\n` +
        `*Time Taken:* ${elapsed}s\n` +
        `${'─'.repeat(22)}\n` +
        `*Success Rate:* ${pct}%` +
        stopNote,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[
          Markup.button.callback('📡 Scan Lives Again', 'lives'),
          Markup.button.callback('🏠 Home', 'home'),
        ]])}
      ).catch(() => {});

      notifyAdmins(
        `📋 *Broadcast Completed*\n\n` +
        `By: ${store.getUserDisplayName(uid)}\n` +
        `Live: ${live.title}\n` +
        `✅ Sent: ${sent}  ❌ Failed: ${failed}\n` +
        `Already Contacted By You: ${alreadyContacted || 0}\n` +
        `Success Rate: ${pct}%` +
        stopNote,
        {}, uid
      );

      // Clear selections so home screen is fresh for the next broadcast
      store.setSelectedLive(uid, null);
      store.setSelectedMsgId(uid, null);
    },
  }).catch(err => {
    bQueue.finishRoundRobin(uid, pool);
    broadcastTargets = null;
    bot.telegram.sendMessage(chatId, `❌ Broadcast error: ${err.message}`).catch(() => {});
  });
}

bot.action('stopbroadcast', async (ctx) => {
  await ack(ctx);
  const uid     = ctx.from.id;
  const stopped = bQueue.abortForUser(uid);
  if (!stopped) return ctx.reply('No broadcast running on your accounts.');
  ctx.reply(`🛑 Broadcast stopped.`,
    Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'home')]])
  );
});
bot.command('stopbroadcast', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  const uid     = ctx.from.id;
  const stopped = bQueue.abortForUser(uid);
  if (!stopped) return ctx.reply('No broadcast running on your accounts.');
  ctx.reply(`🛑 Broadcast stopped.`);
});

// ── Test send ──────────────────────────────────────────────────────────────
bot.command('testsend', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  const uid   = ctx.from.id;
  const msgId = store.getSelectedMsgId(uid);
  if (!msgId) return ctx.reply('No message selected. Use /setmsg first.');
  const msg = store.getMessage(msgId);
  if (!msg) return ctx.reply('Selected message not found.');
  await ctx.reply(`🧪 *Test Preview: ${msg.name}* [${msg.type}]`, { parse_mode: 'Markdown' });
  if (msg.type === 'text') { await ctx.reply(msg.text); }
  else if (msg.fileId) {
    try {
      await mediaPreview(ctx, msg);
    } catch { await ctx.reply('(Could not preview media)'); }
  }
});

// ── Settings ───────────────────────────────────────────────────────────────
bot.action('settings', async (ctx) => { await ack(ctx); if (!isAuth(ctx.from.id)) return; await showSettings(ctx); });
bot.command('autolive', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  const sub = ctx.message.text.trim().split(/\s+/)[1]?.toLowerCase();
  if (sub !== 'on' && sub !== 'off') return ctx.reply('Usage: /autolive on  or  /autolive off');
  toggleAutoLive(ctx, sub === 'on');
});
bot.command('resetstore', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  pending.set(ctx.from.id, { type: 'awaitingStoreResetPassword' });
  ctx.reply('⚠️ This will reset all bot data in store.json except admin and owner IDs.\n\nEnter the current bot password to confirm:');
});
bot.command('changepassword', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Only the bot owner can change the password.');
  pending.set(ctx.from.id, { type: 'awaitingNewPassword', data: { change: true } });
  ctx.reply('Enter new password:');
});

async function showSettings(ctx) {
  const uid = ctx.from.id;
  const s   = store.getSettings();
  const sad = isSuperAdmin(uid);
  const modeLabel = s.broadcastMode === 'round_robin' ? 'Round Robin' : 'Single Account (Recommended)';

  let text = `⚙️ *Settings*\n\n`;
  text += `🔴 Auto Live Monitor: ${s.autoLive ? '✅ ON' : '❌ OFF'}\n`;
  text += `📡 Broadcast Mode: ${modeLabel}\n`;
  text += `🔁 Reverse Mode: ${s.reverseMode ? '✅ ON' : '❌ OFF'}\n`;
  text += `🔎 Binary Search Mode: ${s.binarySearchMode ? '✅ ON' : '❌ OFF'}\n`;
  if (s.broadcastMode === 'round_robin') {
    text += `_Round Robin may reduce delivery rates because Telegram entities are account-specific._\n`;
  }
  if (sad) {
    text += `⏱ Message Delay: ${s.delayMin/1000}s – ${s.delayMax/1000}s\n`;
    text += `👥 Broadcast Limit: ${s.broadcastLimit > 0 ? s.broadcastLimit + ' recipients' : 'Unlimited'}\n`;
  }

  const btns = [
    [Markup.button.callback(s.autoLive ? '🔴 Disable Auto Live' : '🟢 Enable Auto Live', 'toggle:autolive')],
  ];

  if (sad) {
    btns.push([Markup.button.callback('⏱ Change Message Delay', 'set:delay')]);
    btns.push([Markup.button.callback('👥 Set Broadcast Limit', 'set:blimit')]);
    btns.push([Markup.button.callback('📡 Change Broadcast Mode', 'set:bmode')]);
    btns.push([Markup.button.callback(s.reverseMode ? '🔁 Disable Reverse Mode' : '🔁 Enable Reverse Mode', 'toggle:reverse')]);
    btns.push([Markup.button.callback(s.binarySearchMode ? '🔎 Disable Binary Search Mode' : '🔎 Enable Binary Search Mode', 'toggle:binary')]);
    btns.push([Markup.button.callback('🧹 Reset Store', 'resetstore')]);
    btns.push([Markup.button.callback('🔑 Change Password', 'changepassword')]);
  }

  btns.push([Markup.button.callback('🏠 Home', 'home')]);

  ctx.reply(text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(btns) });
}

bot.action('set:delay', async (ctx) => {
  await ack(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const s = store.getSettings();
  pending.set(ctx.from.id, { type: 'awaitingDelay' });
  ctx.reply(`⏱ *Message Delay*\n\nCurrent: ${s.delayMin/1000}s – ${s.delayMax/1000}s\n\nEnter new delay as "min max" in seconds (e.g. "1 3").\nLower = faster but higher flood risk.`, { parse_mode: 'Markdown' });
});

bot.action('set:blimit', async (ctx) => {
  await ack(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const s = store.getSettings();
  pending.set(ctx.from.id, { type: 'awaitingBroadcastLimit' });
  ctx.reply(`👥 *Broadcast Recipient Limit*\n\nCurrent: ${s.broadcastLimit > 0 ? s.broadcastLimit : 'Unlimited'}\n\nEnter max recipients per broadcast, or 0 for unlimited:`, { parse_mode: 'Markdown' });
});

bot.action('set:bmode', async (ctx) => {
  await ack(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const s = store.getSettings();
  const current = s.broadcastMode === 'round_robin' ? 'Round Robin' : 'Single Account';
  ctx.reply(
    `📡 *Broadcast Mode*\n\nCurrent: ${current}\n\nSingle Account uses the same account that collected participants. Round Robin may reduce delivery rates because Telegram entities are account-specific.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
      [Markup.button.callback('✅ Single Account (Recommended)', 'bmode:single')],
      [Markup.button.callback('🔄 Round Robin', 'bmode:round_robin')],
      [Markup.button.callback('⚙️ Settings', 'settings')],
    ])}
  );
});

bot.action(/^bmode:(single|round_robin)$/, async (ctx) => {
  await ack(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const mode = ctx.match[1];
  store.setSettings({ broadcastMode: mode });
  const label = mode === 'round_robin' ? 'Round Robin' : 'Single Account';
  ctx.reply(`✅ Broadcast mode set: ${label}`,
    Markup.inlineKeyboard([[Markup.button.callback('⚙️ Settings', 'settings'), Markup.button.callback('🏠 Home', 'home')]])
  );
});

bot.action('toggle:reverse', async (ctx) => {
  await ack(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const next = !store.getSettings().reverseMode;
  store.setSettings({ reverseMode: next });
  ctx.reply(`✅ Reverse Mode ${next ? 'enabled' : 'disabled'}.`,
    Markup.inlineKeyboard([[Markup.button.callback('⚙️ Settings', 'settings'), Markup.button.callback('🏠 Home', 'home')]])
  );
});

bot.action('toggle:binary', async (ctx) => {
  await ack(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const next = !store.getSettings().binarySearchMode;
  store.setSettings({ binarySearchMode: next });
  ctx.reply(`✅ Binary Search Mode ${next ? 'enabled' : 'disabled'}.`,
    Markup.inlineKeyboard([[Markup.button.callback('⚙️ Settings', 'settings'), Markup.button.callback('🏠 Home', 'home')]])
  );
});

bot.command('delay', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const s = store.getSettings();
  pending.set(ctx.from.id, { type: 'awaitingDelay' });
  ctx.reply(`⏱ Current delay: ${s.delayMin/1000}s – ${s.delayMax/1000}s\n\nEnter new delay as "min max" seconds (e.g. "1 3"):`);
});

bot.action('toggle:autolive', async (ctx) => {
  await ack(ctx);
  toggleAutoLive(ctx, !store.getSettings().autoLive);
});
bot.action('resetstore', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  pending.set(ctx.from.id, { type: 'awaitingStoreResetPassword' });
  ctx.reply('⚠️ This will reset all bot data in store.json except admin and owner IDs.\n\nEnter the current bot password to confirm:');
});
bot.action('changepassword', async (ctx) => {
  await ack(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Only the bot owner can change the password.');
  pending.set(ctx.from.id, { type: 'awaitingNewPassword', data: { change: true } });
  ctx.reply('Enter new password:');
});

function toggleAutoLive(ctx, on) {
  store.setSettings({ autoLive: on });
  if (on) {
    liveMonitor.start((live) => {
      notifyAll(
        `🔴 *New Live Detected!*\n\nChannel: ${live.title}\nParticipants: ${live.participantsCount}`,
        Markup.inlineKeyboard([[Markup.button.callback('📡 Scan & Select', 'lives')]])
      );
    });
  } else {
    liveMonitor.stop();
  }
  ctx.reply(
    `Auto Live Monitor: ${on ? '✅ ON — You will be notified when a new live starts.' : '❌ OFF'}`,
    Markup.inlineKeyboard([[Markup.button.callback('⚙️ Settings', 'settings'), Markup.button.callback('🏠 Home', 'home')]])
  );
}

// ── Blacklist UI Action Handlers ───────────────────────────────────────────────
async function showBlacklist(ctx) {
  const bl = store.getBlacklist();
  const text = `🚫 *Blacklist*\n\nUsers: ${bl.length}\n${bl.length ? '\n' + bl.slice(0, 20).join('\n') + (bl.length > 20 ? `\n...and ${bl.length - 20} more` : '') : 'List is empty.'}`;
  return ctx.reply(text, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('➕ Add User', 'bl:add'), Markup.button.callback('➖ Remove User', 'bl:rem')],
      [Markup.button.callback('🏠 Home', 'home')]
    ])
  });
}

bot.action('blacklist_ui', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  return showBlacklist(ctx);
});

bot.action('bl:add', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  pending.set(ctx.from.id, { type: 'awaitingBlacklistAdd' });
  ctx.reply('Enter the Telegram User ID to add to the blacklist:', Markup.forceReply());
});

bot.action('bl:rem', async (ctx) => {
  await ack(ctx);
  if (!isAuth(ctx.from.id)) return;
  pending.set(ctx.from.id, { type: 'awaitingBlacklistRem' });
  ctx.reply('Enter the Telegram User ID to remove from the blacklist:', Markup.forceReply());
});

// ── Status — per-user view ─────────────────────────────────────────────────
bot.action('status',   async (ctx) => { await ack(ctx); if (!isAuth(ctx.from.id)) return; await showStatus(ctx); });
bot.command('status',  async (ctx) => { if (!isAuth(ctx.from.id)) return promptPassword(ctx); await showStatus(ctx); });
bot.command('current', async (ctx) => { if (!isAuth(ctx.from.id)) return promptPassword(ctx); await showStatus(ctx); });

async function showStatus(ctx) {
  const uid     = ctx.from.id;
  const { account, live, msg } = setupState(uid);
  const myBots  = store.getUserbotsFor(uid);
  const s       = store.getSettings();
  const history = store.getHistoryFor(uid);
  const last    = history[0];
  const idx     = store.getActiveIdx(uid);
  const isRunning = idx != null && bQueue.isRunningOn(idx);

  ctx.reply(
    `📊 *Status*\n\n` +
    `Your Accounts: ${myBots.length} (connected: ${myBots.filter(b => b.connected).length})\n` +
    `Selected Account: ${account ? account.label || account.phone : '❌ None'}\n` +
    `Selected Live: ${live ? live.title : '❌ None'}\n` +
    `Saved Messages: ${store.getMessagesFor(uid).length}\n` +
    `Selected Message: ${msg ? msg.name : '❌ None'}\n` +
    `Auto Live Monitor: ${s.autoLive ? '✅ ON' : '❌ OFF'}\n` +
    `Broadcast Running: ${isRunning ? '✅ Yes' : 'No'}\n` +
    (last ? `\n*Last Broadcast:*\n${last.account} → ${last.live}\n${last.sent} sent / ${last.failed} failed / ${last.alreadyContacted || 0} already contacted (${last.elapsed}s)` : ''),
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'home')]]) }
  );
}

// ── Blacklist ──────────────────────────────────────────────────────────────
// ── /users — admin only: see all staff and their accounts ─────────────────
bot.command('users', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!isSuperAdmin(ctx.from.id)) return ctx.reply('❌ Admin only.');
  const adminIds = store.getAdminIds();
  const users = store.getAllUsers();
  if (!users.length) return ctx.reply('No users have authenticated yet.');
  const lines = users.map(u => {
    const name  = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || `ID ${u.uid}`;
    const uname = u.username ? ` (@${u.username})` : '';
    const isAdm = adminIds.includes(u.uid);
    const isPri = u.uid === String(store.getSuperAdminId());
    const role  = isPri ? ' 👑 Owner' : isAdm ? ' 🔑 Admin' : ' 👤 Staff';
    return `${name}${uname}${role} — ${u.accountCount} account${u.accountCount !== 1 ? 's' : ''} \`${u.uid}\``;
  });
  ctx.reply(`*Users (${users.length})*\n\n${lines.join('\n')}\n\n_Use /addadmin <id> or /removeadmin <id> to manage admins_`, { parse_mode: 'Markdown' });
});

bot.command('addadmin', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!isPrimaryOwner(ctx.from.id)) return ctx.reply('❌ Only the bot owner can add admins.');
  const targetId = ctx.message.text.trim().split(/\s+/)[1];
  if (!targetId || isNaN(targetId)) return ctx.reply('Usage: /addadmin <telegramUserId>');
  const added = store.addAdmin(targetId);
  ctx.reply(added ? `✅ User ${targetId} is now an Admin.` : `ℹ️ User ${targetId} is already an Admin.`);
});

bot.command('removeadmin', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  if (!isPrimaryOwner(ctx.from.id)) return ctx.reply('❌ Only the bot owner can remove admins.');
  const targetId = ctx.message.text.trim().split(/\s+/)[1];
  if (!targetId || isNaN(targetId)) return ctx.reply('Usage: /removeadmin <telegramUserId>');
  const removed = store.removeAdmin(targetId);
  ctx.reply(removed ? `✅ User ${targetId} is now Staff (admin removed).` : `❌ Cannot remove: user is the owner or not an admin.`);
});

bot.command('blacklist', async (ctx) => {
  if (!isAuth(ctx.from.id)) return promptPassword(ctx);
  const args = ctx.message.text.trim().split(/\s+/);
  const sub = args[1]; const val = args[2];
  if (sub === 'add')    { if (!val || isNaN(val)) return ctx.reply('Usage: /blacklist add <userId>'); store.addBlacklist(val); return ctx.reply(`✅ User ${val} blacklisted.`); }
  if (sub === 'remove') { if (!val || isNaN(val)) return ctx.reply('Usage: /blacklist remove <userId>'); store.removeBlacklist(val); return ctx.reply(`✅ User ${val} removed.`); }
  if (sub === 'list')   { const bl = store.getBlacklist(); return ctx.reply(bl.length ? `🚫 Blacklisted:\n\n${bl.join('\n')}` : 'Blacklist is empty.'); }
  ctx.reply('Blacklist commands:\n/blacklist add <userId>\n/blacklist remove <userId>\n/blacklist list');
});

function mediaFromMessage(message) {
  if (message.photo) return { type: 'photo', fileId: message.photo.at(-1).file_id, caption: message.caption || '' };
  if (message.video) return { type: 'video', fileId: message.video.file_id, caption: message.caption || '' };
  if (message.audio) return { type: 'audio', fileId: message.audio.file_id, caption: message.caption || '' };
  if (message.document) return { type: 'document', fileId: message.document.file_id, caption: message.caption || '' };
  if (message.animation) return { type: 'animation', fileId: message.animation.file_id, caption: message.caption || '' };
  if (message.voice) return { type: 'voice', fileId: message.voice.file_id, caption: message.caption || '' };
  return null;
}

function mediaPreview(ctx, msg) {
  const cap = { caption: msg.caption || '' };
  if (msg.type === 'photo') return ctx.replyWithPhoto(msg.fileId, cap);
  if (msg.type === 'video') return ctx.replyWithVideo(msg.fileId, cap);
  if (msg.type === 'audio') return ctx.replyWithAudio(msg.fileId, cap);
  if (msg.type === 'document') return ctx.replyWithDocument(msg.fileId, cap);
  if (msg.type === 'animation') return ctx.replyWithAnimation(msg.fileId, cap);
  if (msg.type === 'voice') return ctx.replyWithVoice(msg.fileId, cap);
  return null;
}

function savePendingMessage(uid, state, msgData) {
  if (state.data.id) {
    store.updateMessage(state.data.id, msgData);
    return state.data.id;
  }
  return store.addMessage(msgData, uid);
}

// ── Text / media message handler ───────────────────────────────────────────
bot.on('message', async (ctx) => {
  const uid   = ctx.from.id;
  const text  = ctx.message.text?.trim();
  const state = pending.get(uid);

  if (text === '📋 Menu') {
    if (!isAuth(uid)) return promptPassword(ctx);
    pending.delete(uid);
    return showHome(ctx);
  }

  const keyboardRoutes = {
    '📢 Broadcast': () => doBroadcastMenu(ctx),
    '👥 Accounts': () => showAccounts(ctx),
    '💬 Saved Messages': () => showMessages(ctx),
    '📅 Schedule': () => ctx.reply('📅 *Schedule*\n\nChoose what you want to schedule.', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔁 Schedule Follow-up Broadcast', 'followup')],
        [Markup.button.callback('🏠 Home', 'home')],
      ]),
    }),
    '🔁 Follow-up Broadcast': () => showFollowupDateMenu(ctx),
    '⚙ Settings': () => showSettings(ctx),
    '📡 Scan Lives': () => doScanLives(ctx),
    '📊 Status': () => showStatus(ctx),
    '🚫 Blacklist': () => showBlacklist(ctx),
  };

  if (keyboardRoutes[text]) {
    if (!isAuth(uid)) return promptPassword(ctx);
    pending.delete(uid);
    return keyboardRoutes[text]();
  }

  if (!isAuth(uid)) {
    if (!store.hasBotPassword()) {
      if (!text) return;
      if (state?.type === 'awaitingNewPassword') {
        if (!state.data.confirm) { state.data.password = text; state.data.confirm = true; return ctx.reply('Confirm password:'); }
        if (text !== state.data.password) { pending.delete(uid); return ctx.reply('Passwords do not match. Send /start to try again.'); }
        store.setBotPassword(text);
        if (state.data.isFirstSetup) store.setSuperAdminId(uid);
        store.grantAuth(uid);
        store.saveUserProfile(uid, { firstName: ctx.from.first_name || '', lastName: ctx.from.last_name || '', username: ctx.from.username || '' });
        pending.delete(uid);
        return ctx.reply(
          state.data.isFirstSetup ? '✅ Password set! Welcome, Super Admin.' : '✅ Password changed.',
          homeKB(uid)
        );
      }
      return;
    }
    if (!text) return;
    if (store.isLocked(uid)) return ctx.reply(`🔒 Locked. Wait ${store.lockRemain(uid)}s.`);
    if (store.checkBotPassword(text)) {
      store.grantAuth(uid);
      store.saveUserProfile(uid, { firstName: ctx.from.first_name || '', lastName: ctx.from.last_name || '', username: ctx.from.username || '' });
      pending.delete(uid);
      notifyAdmins(`🔓 *New Login*\n\n${store.getUserDisplayName(uid)} (\`${uid}\`) just logged in.`, {}, uid);
      return ctx.reply('✅ *Access Granted!*', { parse_mode: 'Markdown', ...homeKB(uid) });
    }
    const fails = store.failAuth(uid);
    const left  = 5 - fails;
    return left <= 0
      ? ctx.reply('🔒 Too many failed attempts. Locked for 10 minutes.')
      : ctx.reply(`❌ Wrong password. ${left} attempt(s) remaining.`);
  }

  if (!state) return;

  if (state.type === 'awaitingFollowupDate') {
    const sourceDate = parseDateInput(text);
    if (!sourceDate) return ctx.reply('Enter date\n\nDD/MM/YYYY');
    return showFollowupAccounts(ctx, {
      type: 'followup',
      data: { sourceDate: sourceDate.toISOString(), sourceDateLabel: formatDateLabel(sourceDate) },
    });
  }

  if (state.type === 'awaitingFollowupSchedule') {
    const runAt = parseDateTimeInput(text);
    if (!runAt) return ctx.reply('Enter schedule date and time\n\nDD/MM/YYYY HH:mm\n\nExample: 30/06/2026 21:30');
    if (runAt.getTime() <= Date.now()) return ctx.reply('Please enter a future date and time.');

    const msg = store.getMessage(state.data.messageId);
    const account = store.getUserbots()[state.data.accountIndex];
    if (!msg || !account) {
      pending.delete(uid);
      return ctx.reply('Follow-up setup is no longer valid.');
    }

    const job = followupSchedule.addJob({
      uid: String(uid),
      chatId: String(ctx.chat.id),
      runAt: runAt.toISOString(),
      sourceDate: state.data.sourceDate,
      sourceDateLabel: state.data.sourceDateLabel,
      accountKey: state.data.accountKey,
      accountLabel: account.phone || account.label || state.data.accountKey,
      messageId: state.data.messageId,
      messageName: msg.name,
    });
    armFollowupSchedule(job);
    pending.delete(uid);
    return ctx.reply(
      `✅ Follow-up broadcast scheduled.\n\n` +
      `Run At:\n${formatDateTimeLabel(runAt)}\n\n` +
      `Source Date:\n${state.data.sourceDateLabel}\n\n` +
      `Sending Account:\n${job.accountLabel}\n\n` +
      `Message:\n${msg.name}`,
      Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  if (state.type === 'awaitingStoreResetPassword') {
    if (!text) return;
    if (!isSuperAdmin(uid)) {
      pending.delete(uid);
      return ctx.reply('❌ Admin only.');
    }
    if (!store.checkBotPassword(text)) {
      pending.delete(uid);
      return ctx.reply('❌ Wrong password. Reset cancelled.');
    }
    pending.delete(uid);
    store.resetAllExceptAdmins();
    return ctx.reply(
      '✅ Store reset complete. Only admin and owner IDs were preserved.',
      Markup.inlineKeyboard([[Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  // ── Change password ──
  if (state.type === 'awaitingNewPassword') {
    if (!text) return;
    if (state.data.change && !isSuperAdmin(uid)) {
      pending.delete(uid);
      return ctx.reply('❌ Only the bot owner can change the password.');
    }
    if (!state.data.confirm) { state.data.password = text; state.data.confirm = true; return ctx.reply('Confirm new password:'); }
    if (text !== state.data.password) { pending.delete(uid); return ctx.reply('Passwords do not match. Try again.'); }
    store.setBotPassword(text); pending.delete(uid);
    return ctx.reply('✅ Password changed.');
  }

  // ── Delay setting (admin only) ──
  if (state.type === 'awaitingDelay') {
    if (!text) return;
    const parts = text.split(/\s+/).map(Number);
    if (parts.length < 2 || parts.some(isNaN) || parts[0] < 0.5 || parts[1] < parts[0])
      return ctx.reply('Enter two numbers like "1 3" (min max in seconds, min 0.5).');
    store.setSettings({ delayMin: parts[0] * 1000, delayMax: parts[1] * 1000 });
    pending.delete(uid);
    return ctx.reply(`✅ Delay set: ${parts[0]}s – ${parts[1]}s`,
      Markup.inlineKeyboard([[Markup.button.callback('⚙️ Settings', 'settings'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  // ── Broadcast limit (admin only) ──
  if (state.type === 'awaitingBroadcastLimit') {
    if (!text) return;
    const val = parseInt(text);
    if (isNaN(val) || val < 0) return ctx.reply('Enter a number (0 for unlimited).');
    store.setSettings({ broadcastLimit: val });
    pending.delete(uid);
    return ctx.reply(`✅ Broadcast limit set: ${val > 0 ? val + ' recipients' : 'Unlimited'}`,
      Markup.inlineKeyboard([[Markup.button.callback('⚙️ Settings', 'settings'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  // ── Blacklist UI handlers ──
  if (state.type === 'awaitingBlacklistAdd') {
    if (!text || isNaN(text)) return ctx.reply('Please enter a valid numeric Telegram User ID.');
    store.addBlacklist(text);
    pending.delete(uid);
    return ctx.reply(`✅ User ${text} added to blacklist.`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'blacklist_ui'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  if (state.type === 'awaitingBlacklistRem') {
    if (!text || isNaN(text)) return ctx.reply('Please enter a valid numeric Telegram User ID.');
    const ok = store.removeBlacklist(text);
    pending.delete(uid);
    return ctx.reply(ok ? `✅ User ${text} removed from blacklist.` : `ℹ️ User ${text} was not in the blacklist.`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'blacklist_ui'), Markup.button.callback('🏠 Home', 'home')]])
    );
  }

  // ── Group name ──
  if (state.type === 'awaitingGroupName') {
    if (!text) return ctx.reply('Please enter a group name.');
    const next = { type: 'awaitingGroupSelect', data: { name: text, messageIds: [] } };
    pending.set(uid, next);
    return showGroupPicker(ctx, next);
  }

  // ── Message name ──
  if (state.type === 'awaitingMsgName') {
    if (!text) return ctx.reply('Please enter a name.');
    state.data.name = text; state.type = 'awaitingMsgContent'; pending.set(uid, state);
    const prompt = state.data.kind === 'text'
      ? 'Now send the text message:'
      : state.data.kind === 'media'
      ? 'Now upload the media file (photo, video, document, audio, GIF, or voice):'
      : 'Now send the message content (text, photo, video, GIF, document, audio, or voice):';
    return ctx.reply(`Name: *"${text}"*\n\n${prompt}`, { parse_mode: 'Markdown' });
  }

  // ── Optional media caption ──
  if (state.type === 'awaitingMsgCaption') {
    const msgData = { ...state.data.msgData };
    if (text && text !== '/skip') msgData.caption = ctx.message.text;
    const isEdit = !!state.data.id;
    const id = savePendingMessage(uid, state, msgData);
    if (!isEdit) store.setSelectedMsgId(uid, id);
    pending.delete(uid);
    const live = store.getSelectedLive(uid);
    return ctx.reply(
      `✅ *"${msgData.name}"* ${isEdit ? 'updated' : 'saved and selected'}.\n\n${live ? '🚀 Ready to broadcast!' : '👆 Next: scan for a live stream.'}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(
        live
          ? [[Markup.button.callback('📢 Broadcast Now', `startbroadcast:${id}`)],
             [Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]]
          : [[Markup.button.callback('📡 Scan Lives', 'lives')],
             [Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]]
      )}
    );
  }

  // ── Message content ──
  if (state.type === 'awaitingMsgContent' || state.type === 'awaitingMsgEdit') {
    const isEdit = state.type === 'awaitingMsgEdit';

    const MAX_FILE_SIZE = 20 * 1024 * 1024; // Telegram Bot API getFile limit
    const media = ctx.message.photo?.at(-1) || ctx.message.video || ctx.message.audio || ctx.message.animation || ctx.message.document || ctx.message.voice;
    if (media?.file_size > MAX_FILE_SIZE) {
      return ctx.reply(
        `❌ This file is ${(media.file_size / (1024 * 1024)).toFixed(1)}MB, which is over Telegram's 20MB limit for bots.\n\n` +
        `Please send a smaller file (under 20MB).`
      );
    }

    let msgData;
    if (ctx.message.text) {
      if (state.data.kind === 'media') return ctx.reply('Please upload media, or tap /setmsg to start over.');
      msgData = { type: 'text', text: ctx.message.text, caption: '', name: state.data.name };
    } else {
      if (state.data.kind === 'text') return ctx.reply('Please send text for this message.');
      const mediaData = mediaFromMessage(ctx.message);
      if (!mediaData) return ctx.reply('Unsupported type. Send text, photo, video, GIF, document, audio, or voice.');
      msgData = { ...mediaData, name: state.data.name };
    }

    if (msgData.type !== 'text') {
      state.type = 'awaitingMsgCaption';
      state.data.msgData = msgData;
      pending.set(uid, state);
      const captionNote = msgData.caption ? `\nCurrent caption: "${msgData.caption}"` : '';
      return ctx.reply(`Caption is optional.${captionNote}\n\nSend a caption now, or send /skip to save without changing it.`);
    }

    pending.delete(uid);

    if (isEdit) {
      store.updateMessage(state.data.id, msgData);
      return ctx.reply(`✅ Message updated.`,
        Markup.inlineKeyboard([[Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]])
      );
    }

    const id   = store.addMessage(msgData, uid);
    store.setSelectedMsgId(uid, id);
    const live = store.getSelectedLive(uid);
    return ctx.reply(
      `✅ *"${msgData.name}"* saved and selected.\n\n${live ? '🚀 Ready to broadcast!' : '👆 Next: scan for a live stream.'}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(
        live
          ? [[Markup.button.callback('📢 Broadcast Now', `startbroadcast:${id}`)],
             [Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]]
          : [[Markup.button.callback('📡 Scan Lives', 'lives')],
             [Markup.button.callback('💬 Messages', 'messages'), Markup.button.callback('🏠 Home', 'home')]]
      )}
    );
  }
});

// ── Notifications from userbotManager events ───────────────────────────────
ubMgr.on('account:added', ({ label, ownerId }) => {
  if (ownerId) {
    notifyUser(ownerId,
      `✅ *New Account Added*\n\n${label} has been connected and is ready to use!`,
      Markup.inlineKeyboard([[Markup.button.callback('👤 View Accounts', 'accounts')]])
    );
  }
});

ubMgr.on('account:reconnect_failed', ({ label, ownerId }) => {
  const sad = store.getSuperAdminId();
  const target = ownerId || sad;
  // Warnings disabled per user request
  // if (target) {
  //   notifyUser(target,
  //     `⚠️ *Account Session Expired*\n\n${label} could not reconnect.\n\nPlease re-add this account via the mini app.`,
  //     Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts')]])
  //   );
  // }
  // notifyAdmins(`⚠️ *Session Expired*\n\n${label} could not reconnect and needs to be re-added.`, {}, target);
});

ubMgr.on('account:logged_out', ({ label, ownerId }) => {
  const text = `🚪 *Account Logged Out*\n\n${label} was logged out of Telegram (session revoked).\n\nPlease re-add this account via the mini app.`;
  if (ownerId) {
    notifyUser(ownerId, text, Markup.inlineKeyboard([[Markup.button.callback('👤 Accounts', 'accounts')]]));
  }
  notifyAdmins(text, {}, ownerId);
});

// ── Bot-level error handler ────────────────────────────────────────────────
bot.catch((err, ctx) => {
  const msg = String(err?.response?.description || err?.message || err);
  if (msg.includes('query is too old') || msg.includes('query ID is invalid')) return;
  console.error('Bot error:', msg);
  ctx?.reply?.('An error occurred. Please try again.').catch(() => {});
});
process.on('unhandledRejection', err => {
  const msg = String(err?.response?.description || err?.message || err);
  if (msg.includes('query is too old') || msg.includes('query ID is invalid')) return;
  console.error('Unhandled rejection:', msg);
});
process.on('uncaughtException', err => console.error('Uncaught exception:', err));

// ── Web server ─────────────────────────────────────────────────────────────
const app = express();
app.use(express.static(path.join(__dirname, 'webapp')));
app.use('/api/userbot', createWebApi({ botToken: BOT_TOKEN, ubManager: ubMgr }));
app.use('/dashboard', express.static(path.join(__dirname, 'dashboard')));
app.use('/api/admin', createDashboardApi({ store, ubMgr, bQueue }));

// ── Launch ─────────────────────────────────────────────────────────────────
(async () => {
  console.log('Reconnecting saved accounts...');
  await ubMgr.reconnectAll();
  console.log('Accounts ready');
  for (const job of followupSchedule.getPendingJobs()) armFollowupSchedule(job);
  console.log('Follow-up schedules armed');

  if (store.getSettings().autoLive) {
    liveMonitor.start((live) => {
      notifyAll(
        `🔴 *New Live Detected!*\n\nChannel: ${live.title}\nParticipants: ${live.participantsCount}`,
        Markup.inlineKeyboard([[Markup.button.callback('📡 Scan & Select', 'lives')]])
      );
    });
  }

  app.listen(WEB_PORT, () => console.log(`Web server on port ${WEB_PORT}`));
  bot.launch();
  console.log('Bot running!');
})();

process.once('SIGINT',  () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
