'use strict';
const { TelegramClient } = require('telegram');
const { StringSession }  = require('telegram/sessions');
const { Api }            = require('telegram');
const crypto             = require('crypto');
const EventEmitter       = require('events');
const store              = require('./store');

const WEB_SESSION_TTL = 10 * 60 * 1000;

function deferred() {
  let resolve, reject, settled = false;
  const promise = new Promise((res, rej) => {
    resolve = (v) => { settled = true; res(v); };
    reject  = (e) => { settled = true; rej(e); };
  });
  return { promise, resolve, reject, get settled() { return settled; } };
}

class UserBotManager extends EventEmitter {
  constructor() {
    super();
    this.clients     = [];
    this.webSessions = new Map();
  }

  // ── Client helpers ─────────────────────────────────────────────────────────
  getClient(index) {
    return (index != null && this.clients[index]) ? this.clients[index] : null;
  }

  getConnectedClients() {
    return this.clients.filter(Boolean);
  }

  getConnectedClientIndices() {
    return this.clients.map((c, i) => c ? i : -1).filter(i => i !== -1);
  }

  // ── Add from session string ────────────────────────────────────────────────
  async addFromSession({ apiId, apiHash, session, label, ownerId = null }) {
    const client = new TelegramClient(new StringSession(session), apiId, apiHash, { connectionRetries: 5 });
    await client.connect();
    const me    = await client.getMe();
    const phone = me.phone ? `+${me.phone}` : me.username || 'Unknown';
    const index = store.addUserbot({ apiId, apiHash, session, phone, label: label || phone, connected: true }, ownerId);
    this.clients[index] = client;
    this.emit('account:added', { index, label: label || phone, phone, ownerId });
    return { index, phone };
  }

  // ── Reconnect all saved accounts on startup ────────────────────────────────
  async reconnectAll() {
    const bots = store.getUserbots();
    for (let i = 0; i < bots.length; i++) {
      try {
        const b      = bots[i];
        const client = new TelegramClient(new StringSession(b.session || ''), b.apiId, b.apiHash, { connectionRetries: 3 });
        await client.connect();
        this.clients[i] = client;
        store.updateUserbot(i, { connected: true });
        console.log(`Reconnected: ${b.label || b.phone}`);
      } catch (err) {
        console.error(`Failed to reconnect bot #${i + 1}: ${err.message}`);
        store.updateUserbot(i, { connected: false });
        this.clients[i] = null;
        this.emit('account:reconnect_failed', { index: i, label: bots[i].label || bots[i].phone, ownerId: bots[i].ownerId });
      }
    }
  }

  // ── Disconnect one account ─────────────────────────────────────────────────
  async disconnect(index) {
    const c = this.clients[index];
    if (c) { try { await c.disconnect(); } catch {} this.clients[index] = null; }
    store.updateUserbot(index, { connected: false });
  }

  // ── Account health check ───────────────────────────────────────────────────
  async getAccountHealth(index) {
    const client = this.clients[index];
    if (!client) return { ok: false, reason: 'Not connected' };
    try {
      await client.getMe();
      return { ok: true };
    } catch (err) {
      const msg = String(err.errorMessage || err.message || '');
      if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_INVALID|USER_DEACTIVATED_BAN/.test(msg)) {
        const bot = store.getUserbots()[index];
        this.clients[index] = null;
        store.updateUserbot(index, { connected: false });
        this.emit('account:logged_out', { index, label: bot?.label || bot?.phone, ownerId: bot?.ownerId });
      }
      return { ok: false, reason: msg };
    }
  }

  // ── Scan active live VCs ───────────────────────────────────────────────────
  async getActiveLives(accountIndex) {
    const client = this.getClient(accountIndex);
    if (!client) throw new Error('Account not connected.');

    const dialogs = await client.getDialogs({ limit: 200 });
    const lives = [];

    for (const dialog of dialogs) {
      const entity = dialog.entity;
      if (!entity) continue;

      if (entity.callActive || entity.callNotEmpty) {
        let participantCount = entity.participantsCount || 0;
        let verified = false;
        try {
          const full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
          const call = full.fullChat?.call;
          if (call) {
            // call object exists → live is actually active
            verified = true;
            const vcRes = await client.invoke(new Api.phone.GetGroupParticipants({
              call: new Api.InputGroupCall({ id: call.id, accessHash: call.accessHash }),
              ids: [], sources: [], offset: '', limit: 1,
            }));
            participantCount = vcRes.count || participantCount;
          }
        } catch { /* fallback */ }

        // Only include if we confirmed an active call object exists
        if (verified) {
          lives.push({
            chatId: dialog.id.toString(),
            title:  entity.title || entity.username || 'Unknown',
            participantsCount: participantCount,
            isLive: !!entity.callNotEmpty,
          });
        }
      }
    }

    return lives;
  }

  // ── Fetch VC participants with proper pagination ───────────────────────────
  async getVcParticipants(chatId, accountIndex) {
    const client = this.getClient(accountIndex);
    if (!client) throw new Error('Account not connected.');

    const entity = await resolvePeer(client, chatId);

    let full;
    if (entity.className === 'Channel') {
      full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
    } else if (entity.className === 'Chat') {
      full = await client.invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
    } else {
      throw new Error('Chat is not a group or channel.');
    }

    const groupCall = full.fullChat?.call;
    if (!groupCall) throw new Error('No active voice call in this chat.');

    // Paginate through all VC participants (Telegram returns limited results per page)
    let nextOffset = '';
    const allParticipants = [];
    const allUsers        = {};
    let   totalCount      = 0;

    while (true) {
      const result = await client.invoke(new Api.phone.GetGroupParticipants({
        call: new Api.InputGroupCall({ id: groupCall.id, accessHash: groupCall.accessHash }),
        ids: [], sources: [], offset: nextOffset, limit: 100,
      }));

      totalCount = result.count || totalCount;
      allParticipants.push(...result.participants);
      for (const u of result.users) allUsers[u.id.toString()] = u;

      if (!result.nextOffset || result.nextOffset === nextOffset || result.participants.length === 0) break;
      nextOffset = result.nextOffset;
      if (totalCount > 0 && allParticipants.length >= totalCount) break;
    }

    const vcIds = new Set(allParticipants.map(p => p.peer?.userId?.toString()).filter(Boolean));

    // Fetch full (non-min) user objects for proper access hashes
    try {
      if (entity.className === 'Channel') {
        let offset = 0;
        while (true) {
          const members = await client.invoke(new Api.channels.GetParticipants({
            channel: entity,
            filter:  new Api.ChannelParticipantsRecent(),
            offset, limit: 200, hash: BigInt(0),
          }));
          for (const u of members.users) {
            if (vcIds.has(u.id.toString())) allUsers[u.id.toString()] = u;
          }
          if (members.participants.length < 200) break;
          offset += 200;
          if (offset > 10000) break; // safety cap
        }
      } else {
        const chatFull = await client.invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
        for (const u of chatFull.users || []) {
          if (vcIds.has(u.id.toString())) allUsers[u.id.toString()] = u;
        }
      }
    } catch { /* fall through to min users */ }

    const participants = allParticipants.map(p => {
      const u = allUsers[p.peer?.userId?.toString()];
      if (!u) return null;
      return {
        id:          u.id,
        firstName:   u.firstName   || '',
        lastName:    u.lastName    || '',
        username:    u.username    || '',
        accessHash:  u.accessHash,
        isBot:       !!u.bot,
        deleted:     !!u.deleted,
        restricted:  !!u.restricted,
        premium:     !!u.premium,
      };
    }).filter(Boolean);

    // If everyone joined anonymously (as a channel), fall back to channel member list
    if (participants.length === 0 && entity.className === 'Channel') {
      const fallback = [];
      let offset = 0;
      try {
        while (true) {
          const r = await client.invoke(new Api.channels.GetParticipants({
            channel: entity,
            filter:  new Api.ChannelParticipantsRecent(),
            offset, limit: 200, hash: BigInt(0),
          }));
          for (const u of r.users) {
            if (!u.bot && !u.deleted) {
              fallback.push({
                id:         u.id,
                firstName:  u.firstName  || '',
                lastName:   u.lastName   || '',
                username:   u.username   || '',
                accessHash: u.accessHash,
                isBot:      false,
                deleted:    false,
                restricted: !!u.restricted,
                premium:    !!u.premium,
              });
            }
          }
          if (r.participants.length < 200) break;
          offset += 200;
          if (offset > 5000) break;
        }
      } catch { /* best effort */ }
      return { participants: fallback, count: totalCount || fallback.length, source: 'channel_members' };
    }

    return { participants, count: totalCount || participants.length, source: 'vc_participants' };
  }

  // ── Build userId -> accessHash map valid for THIS account ──────────────────
  // Access hashes are per-session: a hash obtained by one account's client
  // cannot be used by another account. To send via a different account, we
  // need that account's own view of the chat members. phone.GetGroupParticipants
  // (the same call used to scan VC participants) gives every member of the
  // call a usable accessHash without requiring admin rights. We also try
  // channels.GetParticipants/GetFullChat as a best-effort overlay for accounts
  // that do have admin/full access.
  async getAccessHashMap(chatId, accountIndex) {
    const client = this.getClient(accountIndex);
    if (!client) throw new Error('Account not connected.');

    const entity = await resolvePeer(client, chatId);
    const map = new Map();

    let full;
    if (entity.className === 'Channel') {
      full = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
    } else if (entity.className === 'Chat') {
      full = await client.invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
    } else {
      throw new Error('Chat is not a group or channel.');
    }

    const groupCall = full.fullChat?.call;
    if (groupCall) {
      let nextOffset = '';
      let totalCount = 0;
      while (true) {
        const result = await client.invoke(new Api.phone.GetGroupParticipants({
          call: new Api.InputGroupCall({ id: groupCall.id, accessHash: groupCall.accessHash }),
          ids: [], sources: [], offset: nextOffset, limit: 100,
        }));
        totalCount = result.count || totalCount;
        for (const u of result.users) map.set(u.id.toString(), u.accessHash);
        if (!result.nextOffset || result.nextOffset === nextOffset || result.participants.length === 0) break;
        nextOffset = result.nextOffset;
        if (totalCount > 0 && map.size >= totalCount) break;
      }
    }

    // Best-effort overlay with full (non-min) user objects, for accounts with
    // admin/member access to the member list.
    try {
      if (entity.className === 'Channel') {
        let offset = 0;
        while (true) {
          const members = await client.invoke(new Api.channels.GetParticipants({
            channel: entity,
            filter:  new Api.ChannelParticipantsRecent(),
            offset, limit: 200, hash: BigInt(0),
          }));
          for (const u of members.users) map.set(u.id.toString(), u.accessHash);
          if (members.participants.length < 200) break;
          offset += 200;
          if (offset > 10000) break; // safety cap
        }
      } else {
        for (const u of full.users || []) map.set(u.id.toString(), u.accessHash);
      }
    } catch { /* not admin — fall back to group-call user objects */ }

    // Overlay with message-history senders. Users who have posted a message
    // in the chat get a full (non-min) access hash that Telegram allows for
    // private messaging — unlike the "min" hashes from participant lists,
    // which are scoped to that chat and rejected (PEER_ID_INVALID) by
    // messages.SendMessage.
    try {
      let offsetId = 0;
      for (let page = 0; page < 5; page++) {
        const hist = await client.invoke(new Api.messages.GetHistory({
          peer: entity, offsetId, addOffset: 0, limit: 100, maxId: 0, minId: 0, hash: BigInt(0),
        }));
        for (const u of hist.users || []) map.set(u.id.toString(), u.accessHash);
        const msgs = hist.messages || [];
        if (msgs.length < 100) break;
        offsetId = msgs[msgs.length - 1].id;
      }
    } catch { /* best effort */ }

    if (map.size === 0) throw new Error('No resolvable members found for this account.');
    return map;
  }

  // ── Send a message to a user ───────────────────────────────────────────────
  async sendToUser(userId, accessHash, msgObj, accountIndex, cachedMedia = null) {
    const client = this.getClient(accountIndex);
    if (!client) throw new Error(`Account #${accountIndex + 1} not connected.`);

    const randomId = () => BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

    const getPeer = async () => {
      try {
        return new Api.InputPeerUser({ userId: BigInt(userId), accessHash: BigInt(accessHash || 0) });
      } catch {
        return await client.getInputEntity(BigInt(userId));
      }
    };

    const invokeSend = async (peer) => {
      if (msgObj.type === 'text') {
        await client.invoke(new Api.messages.SendMessage({ peer, message: msgObj.text, randomId: randomId() }));
      } else if (cachedMedia) {
        await client.invoke(new Api.messages.SendMedia({
          peer,
          media:    cachedMedia,
          message:  msgObj.caption || '',
          randomId: randomId(),
        }));
      }
    };

    try {
      let peer = await getPeer();
      try {
        await invokeSend(peer);
      } catch (err) {
        if (String(err.errorMessage || err.message).includes('PEER_ID_INVALID')) {
          peer = await client.getInputEntity(BigInt(userId));
          await invokeSend(peer);
        } else {
          throw err;
        }
      }
    } catch (err) {
      const msg = String(err.errorMessage || err.message || '');
      if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_INVALID|USER_DEACTIVATED_BAN/.test(msg)) {
        const bot = store.getUserbots()[accountIndex];
        this.clients[accountIndex] = null;
        store.updateUserbot(accountIndex, { connected: false });
        this.emit('account:logged_out', { index: accountIndex, label: bot?.label || bot?.phone, ownerId: bot?.ownerId });
      }
      throw err;
    }
  }

  // ── Upload media once, return InputMedia* for use with messages.SendMedia ──
  async uploadMediaForBroadcast(msgObj, accountIndex, botToken) {
    if (msgObj.type === 'text' || !msgObj.fileId) return null;

    const client = this.getClient(accountIndex);
    if (!client) throw new Error('Account not connected.');

    const infoRes = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${msgObj.fileId}`);
    const info    = await infoRes.json();
    if (!info.ok) throw new Error(`Could not fetch file info: ${info.description || 'unknown error'}`);

    const fileUrl = `https://api.telegram.org/file/bot${botToken}/${info.result.file_path}`;
    const buf     = Buffer.from(await (await fetch(fileUrl)).arrayBuffer());

    const sent = await client.sendFile('me', {
      file:          buf,
      caption:       '',
      forceDocument: msgObj.type === 'document',
    });

    if (!sent?.media) throw new Error('Upload returned no media reference.');

    const m = sent.media;

    // Convert MessageMedia* → InputMedia* (required type for messages.SendMedia)
    if (m.className === 'MessageMediaDocument' && m.document) {
      const doc = m.document;
      return new Api.InputMediaDocument({
        id: new Api.InputDocument({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference }),
      });
    }

    if (m.className === 'MessageMediaPhoto' && m.photo) {
      const photo = m.photo;
      return new Api.InputMediaPhoto({
        id: new Api.InputPhoto({ id: photo.id, accessHash: photo.accessHash, fileReference: photo.fileReference }),
      });
    }

    throw new Error(`Unsupported media type from upload: ${m.className}`);
  }

  // ── Mini App (web) phone auth ──────────────────────────────────────────────
  async startWebPhoneAuth({ apiId, apiHash, phone, ownerId = null }) {
    const sessionId    = crypto.randomUUID();
    const client       = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 5 });
    await client.connect();

    const codeSent     = deferred();
    const codeOutcome  = deferred();
    const finalOutcome = deferred();

    const session = { sessionId, apiId, apiHash, phone, ownerId, client, status: 'awaiting_code', codeOutcome, finalOutcome, submitCode: null, submitPassword: null };
    this.webSessions.set(sessionId, session);
    setTimeout(() => this.webSessions.delete(sessionId), WEB_SESSION_TTL).unref?.();

    client.start({
      phoneNumber: phone,
      phoneCode:   () => new Promise(res => { session.submitCode = res; codeSent.resolve(); }),
      password:    () => new Promise(res => { session.status = 'awaiting_2fa'; session.submitPassword = res; codeOutcome.resolve({ status: 'need_2fa' }); }),
      onError:     () => {},
    }).then(async () => {
      const saved  = client.session.save();
      const me     = await client.getMe();
      const label  = me.phone ? `+${me.phone}` : (me.username || phone);
      const index  = store.addUserbot({ apiId, apiHash, session: saved, phone: label, label, connected: true }, session.ownerId);
      this.clients[index] = client;
      session.status = 'connected';
      this.emit('account:added', { index, label, phone: label, ownerId: session.ownerId });
      const result = { status: 'connected', label };
      if (!codeOutcome.settled) codeOutcome.resolve(result);
      else finalOutcome.resolve(result);
    }).catch(err => {
      session.status = 'error';
      if (!codeSent.settled)    codeSent.reject(err);
      if (!codeOutcome.settled) codeOutcome.reject(err);
      if (!finalOutcome.settled) finalOutcome.reject(err);
      client.disconnect().catch(() => {});
    }).finally(() => {
      setTimeout(() => this.webSessions.delete(sessionId), WEB_SESSION_TTL).unref?.();
    });

    await codeSent.promise;
    return { sessionId };
  }

  async submitWebCode(sessionId, code) {
    const s = this._getWebSession(sessionId);
    if (s.status !== 'awaiting_code' || !s.submitCode) throw new Error('Not waiting for a login code.');
    s.status = 'verifying';
    const submit = s.submitCode; s.submitCode = null; submit(code);
    return await s.codeOutcome.promise;
  }

  async submitWebPassword(sessionId, password) {
    const s = this._getWebSession(sessionId);
    if (s.status !== 'awaiting_2fa' || !s.submitPassword) throw new Error('Not waiting for 2FA password.');
    s.status = 'verifying';
    const submit = s.submitPassword; s.submitPassword = null; submit(password);
    return await s.finalOutcome.promise;
  }

  async resendWebCode(sessionId) {
    const old = this._getWebSession(sessionId);
    if (old.status !== 'awaiting_code') throw new Error('Cannot resend now.');
    this.webSessions.delete(sessionId);
    try { await old.client.disconnect(); } catch {}
    const fresh = await this.startWebPhoneAuth({ apiId: old.apiId, apiHash: old.apiHash, phone: old.phone, ownerId: old.ownerId });
    const newSession = this.webSessions.get(fresh.sessionId);
    this.webSessions.delete(fresh.sessionId);
    newSession.sessionId = sessionId;
    this.webSessions.set(sessionId, newSession);
    return { sessionId };
  }

  _getWebSession(sessionId) {
    const s = this.webSessions.get(sessionId);
    if (!s) throw new Error('Session not found or expired — please start again.');
    return s;
  }
}

async function resolvePeer(client, chatId) {
  return await client.getEntity(isNaN(chatId) ? chatId : parseInt(chatId));
}

module.exports = new UserBotManager();
