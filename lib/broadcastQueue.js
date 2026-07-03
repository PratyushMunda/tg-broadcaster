'use strict';
const store  = require('./store');
const ubMgr  = require('./userbotManager');
const contactHistory = require('./contactHistory');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function randDelay(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

function classifyReachabilityFailure(msg) {
  if (msg.includes('Could not find the input entity') || msg.includes('ENTITY_NOT_FOUND')) return 'ENTITY_NOT_FOUND';
  if (msg.includes('USER_BLOCKED_ACCOUNT') || msg.includes('USER_IS_BLOCKED') || msg.includes('USER_BLOCKED')) return 'USER_BLOCKED_ACCOUNT';
  if (msg.includes('USER_PRIVACY_RESTRICTED') || msg.includes('PRIVACY_RESTRICTED')) return 'PRIVACY_RESTRICTED';
  if (msg.includes('INPUT_USER_DEACTIVATED') || msg.includes('USER_DELETED') || msg.includes('USER_DEACTIVATED')) return 'USER_DELETED';
  if (msg.includes('PEER_ID_INVALID') || msg.includes('INVALID_PEER')) return 'INVALID_PEER';
  if (msg.includes('ACCESS_HASH_INVALID')) return 'ACCESS_HASH_INVALID';
  return null;
}

// Round-robin broadcaster — cycles through a pool of accounts, sending one
// message per account per turn. Each account gets a natural rest period
// (delay × pool size) between its own sends, which greatly reduces PEER_FLOOD.
class RoundRobinBroadcast {
  constructor(accountIndices) {
    this.accountIndices  = [...accountIndices]; // mutable — accounts are dropped on PEER_FLOOD
    this.abortFlag       = false;
    this.stopReason      = null; // 'peerflood' | 'media' | 'loggedout' | 'aborted' | null
    this.lastDropReason  = null; // tracks why the last account was dropped
  }

  abort() { this.abortFlag = true; }

  async start({ ctx, participants, initialSkipped = 0, successLimit = 0, msgObj, msgSequence = null, botToken, uid, liveChatId, broadcastMode = 'round_robin', binarySearchMode = false, collectorAccountIdx = null, onProgress, onAccountFlood, onFloodWait, onDone }) {
    const { delayMin, delayMax } = store.getSettings();
    const messagesToSend = Array.isArray(msgSequence) && msgSequence.length ? msgSequence : [msgObj];

    const blacklist = store.getBlacklist();

    const valid = [], skipped = [];
    for (const p of participants) {
      if (p.isBot || p.deleted || p.restricted || blacklist.includes(String(p.id)))
        skipped.push(p);
      else
        valid.push(p);
    }

    if (valid.length === 0) { await ctx.reply('No reachable participants after filtering.'); return; }

    const total     = valid.length;
    const skippedCount = (Number(initialSkipped) || 0) + skipped.length;
    const startedAt = Date.now();
    let sent = 0, failed = 0, alreadyContacted = 0, cachedReachabilitySkipped = 0;
    const failReasons = {}; // { privacy: N, deactivated: N, error: N }
    const reachabilityReasons = {};
    const perAccount  = new Map(); // accountIdx -> { sent, failed }
    for (const idx of this.accountIndices) perAccount.set(idx, { sent: 0, failed: 0 });

    const mediaCache = new Map(); // `${accountIdx}:${message}` -> media object | false (unusable)
    const hashCache  = new Map(); // accountIdx -> Map<userId, accessHash> | false (not a member of chat)
    const reachabilityLookupCache = new Map(); // userId -> cached unreachable record | null
    let lastLoggedSender = null;

    // Access hashes are per-session — a hash obtained while scanning with one
    // account is invalid for another account. Resolve each account's own view
    // of the chat's member list the first time it's used. If this fails (e.g.
    // the account can't list participants), fall back to the scan's original
    // accessHash — that's still valid for whichever account did the scan.
    const ensureAccessHashMap = async (accountIdx) => {
      if (hashCache.has(accountIdx)) return hashCache.get(accountIdx);
      try {
        const map = await ubMgr.getAccessHashMap(liveChatId, accountIdx);
        hashCache.set(accountIdx, map);
        return map;
      } catch (err) {
        console.error(`[broadcast-rr] access-hash resolve failed on account #${accountIdx + 1}: ${err.message}`);
        hashCache.set(accountIdx, false);
        return false;
      }
    };

    const mediaKey = (msg, accountIdx) => `${accountIdx}:${msg.id || msg.fileId || msg.type}`;

    const ensureMedia = async (msg, accountIdx) => {
      if (msg.type === 'text' || !msg.fileId) return null;
      const key = mediaKey(msg, accountIdx);
      if (mediaCache.has(key)) return mediaCache.get(key);
      try {
        const media = await ubMgr.uploadMediaForBroadcast(msg, accountIdx, botToken);
        mediaCache.set(key, media);
        return media;
      } catch (err) {
        console.error(`[broadcast-rr] media upload failed on account #${accountIdx + 1}: ${err.message}`);
        mediaCache.set(key, false);
        return false;
      }
    };

    const reportProgress = () => {
      onProgress?.(sent, failed, skippedCount, total, alreadyContacted, { cachedReachabilitySkipped, reachabilityReasons });
    };

    const attemptParticipant = async (p, position) => {
      while (true) {
        if (this.abortFlag) { this.stopReason = 'aborted'; return { stopped: true }; }
        if (this.accountIndices.length === 0) {
          this.stopReason = this.lastDropReason || 'peerflood';
          return { stopped: true };
        }

        if (store.hasContacted(uid, p.id)) {
          alreadyContacted++;
          return { processed: true, delivered: false, attempted: false };
        }

        const userIdKey = String(p.id);
        if (!reachabilityLookupCache.has(userIdKey)) {
          reachabilityLookupCache.set(userIdKey, store.getReachability(p.id));
        }
        const cachedReachability = reachabilityLookupCache.get(userIdKey);
        if (cachedReachability) {
          cachedReachabilitySkipped++;
          reachabilityReasons[cachedReachability.reason] = (reachabilityReasons[cachedReachability.reason] || 0) + 1;
          console.log(`[reachability] skipped user=${p.id} reason=${cachedReachability.reason}`);
          return { processed: true, delivered: false, attempted: false };
        }

        const accountIdx = this.accountIndices[position % this.accountIndices.length];
        if (broadcastMode === 'round_robin' && lastLoggedSender !== accountIdx) {
          const collectorPart = collectorAccountIdx == null ? '' : ` collector=#${collectorAccountIdx + 1}`;
          console.log(`[broadcast] mode=round_robin${collectorPart} sender=#${accountIdx + 1}`);
          lastLoggedSender = accountIdx;
        }

        const hashMap     = await ensureAccessHashMap(accountIdx);
        const accessHash  = (hashMap && hashMap.has(String(p.id))) ? hashMap.get(String(p.id)) : p.accessHash;

        let ok = false, failReason = null, retry = false;
        try {
          const mediaForMessages = [];
          for (const msg of messagesToSend) {
            const media = await ensureMedia(msg, accountIdx);
            if (media === false) {
              this.accountIndices = this.accountIndices.filter(x => x !== accountIdx);
              this.lastDropReason = 'media';
              onAccountFlood?.(accountIdx, 'media');
              retry = true;
              break;
            }
            mediaForMessages.push(media);
          }
          if (retry) continue;
          for (let mi = 0; mi < messagesToSend.length; mi++) {
            if (this.abortFlag) { this.stopReason = 'aborted'; retry = true; break; }
            await ubMgr.sendToUser(p.id, accessHash, messagesToSend[mi], accountIdx, mediaForMessages[mi]);
            if (mi < messagesToSend.length - 1) {
              await sleep(randDelay(delayMin, delayMax));
            }
          }
          if (retry) continue;
          ok = true;
        } catch (err) {
          const msg = String(err.errorMessage || err.message || '');
          console.error(`[broadcast-rr] account=#${accountIdx + 1} userId=${p.id} error: ${msg}`);

          if (msg.includes('AUTH_KEY_UNREGISTERED') || msg.includes('SESSION_REVOKED') || msg.includes('AUTH_KEY_INVALID') || msg.includes('USER_DEACTIVATED_BAN')) {
            this.accountIndices = this.accountIndices.filter(x => x !== accountIdx);
            this.lastDropReason = 'loggedout';
            onAccountFlood?.(accountIdx, 'loggedout');
            retry = true;
          } else if (msg.includes('PEER_FLOOD')) {
            this.accountIndices = this.accountIndices.filter(x => x !== accountIdx);
            this.lastDropReason = 'peerflood';
            onAccountFlood?.(accountIdx, 'peerflood');
            retry = true;
          } else if (msg.includes('FLOOD_WAIT')) {
            const sec = parseInt(msg.match(/FLOOD_WAIT_(\d+)/)?.[1] || '60') + 5;
            onFloodWait?.(accountIdx, sec);
            await sleep(sec * 1000);
            retry = true;
          } else {
            failReason = classifyReachabilityFailure(msg);
            if (!failReason && msg.includes('USER_BOT')) failReason = 'bot';
            if (!failReason) failReason = 'error';
            if (failReason !== 'bot' && failReason !== 'error') {
              store.markUserNotReachable(p.id, failReason);
              reachabilityLookupCache.set(userIdKey, { reachable: false, reason: failReason, lastChecked: Date.now() });
              reachabilityReasons[failReason] = (reachabilityReasons[failReason] || 0) + 1;
            }
          }
        }

        if (retry) continue; // pool/account state changed — retry same participant

        if (ok) {
          sent++;
          perAccount.get(accountIdx).sent++;
          store.markRecipientAsContacted(uid, p.id);
          const account = store.getUserbots()[accountIdx] || {};
          const accountKey = account.phone || account.label || String(accountIdx);
          contactHistory.recordContact({
            adminId: uid,
            accountKey,
            account: { phone: account.phone || account.label || accountKey, sessionKey: account.session || String(accountIdx) },
            recipientId: p.id,
          });
        } else {
          failed++;
          perAccount.get(accountIdx).failed++;
          if (failReason) failReasons[failReason] = (failReasons[failReason] || 0) + 1;
        }

        return { processed: true, delivered: ok, attempted: true };
      }
    };

    let startIndex = 0;
    const deliveredProbeIndexes = new Set();
    if (binarySearchMode) {
      let left = 0;
      let right = valid.length - 1;
      let candidate = -1;

      console.log(`[broadcast] binary_search=on targets=${valid.length}`);
      while (left <= right) {
        if (this.abortFlag) { this.stopReason = 'aborted'; break; }
        if (this.accountIndices.length === 0) { this.stopReason = this.lastDropReason || 'peerflood'; break; }

        const mid = Math.floor((left + right) / 2);
        const result = await attemptParticipant(valid[mid], mid);
        if (result.stopped) break;

        reportProgress();

        if (result.delivered) {
          deliveredProbeIndexes.add(mid);
          candidate = mid;
          right = mid - 1;
        } else {
          left = mid + 1;
        }

        if (successLimit > 0 && sent >= successLimit) {
          this.stopReason = 'target_reached';
          break;
        }

        if (left <= right && result.attempted && !this.abortFlag && this.accountIndices.length > 0) {
          await sleep(randDelay(delayMin, delayMax));
        }
      }

      if (!this.stopReason && candidate === -1) {
        this.stopReason = 'no_success';
      } else if (!this.stopReason) {
        startIndex = candidate + 1;
        console.log(`[broadcast] binary_search first_success_index=${candidate}`);
      }
    }

    let i = startIndex;
    while (!this.stopReason && i < valid.length) {
      if (deliveredProbeIndexes.has(i)) {
        i++;
        continue;
      }
      const result = await attemptParticipant(valid[i], i);
      if (result.stopped) break;

      i++;
      reportProgress();

      if (successLimit > 0 && sent >= successLimit) {
        this.stopReason = 'target_reached';
        break;
      }

      if (i < valid.length && result.attempted && !this.abortFlag && this.accountIndices.length > 0) {
        await sleep(randDelay(delayMin, delayMax));
      }
    }

    if (this.abortFlag && !this.stopReason) this.stopReason = 'aborted';
    const elapsed    = Math.round((Date.now() - startedAt) / 1000);
    const stopReason = this.stopReason;

    const live = uid ? store.getSelectedLive(uid) : null;
    let historyRows = 0;
    for (const [idx, stats] of perAccount.entries()) {
      if (stats.sent === 0 && stats.failed === 0) continue;
      const account = store.getUserbots()[idx];
      store.addHistory({
        account:      account?.label || account?.phone || 'Unknown',
        accountPhone: account?.phone || '',
        ownerUid:     account?.ownerId || (uid ? String(uid) : null),
        live:         live?.title || 'Unknown',
        found:        participants.length,
        sent:         stats.sent,
        failed:       stats.failed,
        skipped:      skippedCount,
        alreadyContacted,
        cachedReachabilitySkipped,
        reachabilityReasons,
        elapsed,
        stopReason,
      });
      historyRows++;
    }

    if (historyRows === 0 && (alreadyContacted > 0 || cachedReachabilitySkipped > 0)) {
      store.addHistory({
        account:      'No account used',
        accountPhone: '',
        ownerUid:     uid ? String(uid) : null,
        live:         live?.title || 'Unknown',
        found:        participants.length,
        sent:         0,
        failed:       0,
        skipped:      skippedCount,
        alreadyContacted,
        cachedReachabilitySkipped,
        reachabilityReasons,
        elapsed,
        stopReason,
      });
    }

    onDone?.(sent, failed, skippedCount, total, elapsed, stopReason, failReasons, perAccount, alreadyContacted, { cachedReachabilitySkipped, reachabilityReasons });
  }
}

// Manager — tracks the active round-robin broadcast per user and which
// accounts are currently reserved by it.
class BroadcastQueueManager {
  constructor() {
    this._reserved = new Set();  // account indices currently busy with a round-robin broadcast
    this._activeRR = new Map();  // uid -> RoundRobinBroadcast
  }

  isRunningOn(accountIdx) {
    return this._reserved.has(accountIdx);
  }

  isAnyRunning() {
    return this._activeRR.size > 0;
  }

  // Reserve accounts and create a round-robin broadcaster for this user
  startRoundRobin(uid, accountIndices) {
    const rr = new RoundRobinBroadcast(accountIndices);
    this._activeRR.set(String(uid), rr);
    for (const i of accountIndices) this._reserved.add(i);
    return rr;
  }

  // Release reserved accounts once the broadcast finishes
  finishRoundRobin(uid, accountIndices) {
    this._activeRR.delete(String(uid));
    for (const i of accountIndices) this._reserved.delete(i);
  }

  abortForUser(uid) {
    const rr = this._activeRR.get(String(uid));
    if (!rr) return 0;
    rr.abort();
    return 1;
  }

  abortAll() {
    for (const rr of this._activeRR.values()) rr.abort();
  }
}

module.exports = new BroadcastQueueManager();
