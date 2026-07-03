'use strict';
const contactHistory = require('./contactHistory');

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function formatElapsed(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
}

class FollowupBroadcast {
  constructor({ store, ubMgr, botToken }) {
    this.store = store;
    this.ubMgr = ubMgr;
    this.botToken = botToken;
    this.active = new Map();
  }

  isRunning(uid) {
    return this.active.has(String(uid));
  }

  cancel(uid) {
    const job = this.active.get(String(uid));
    if (!job) return false;
    job.cancelled = true;
    return true;
  }

  async sendSavedMessage(client, entity, msgObj) {
    if (msgObj.type === 'text') {
      await client.sendMessage(entity, { message: msgObj.text || '' });
      return;
    }

    if (!msgObj.fileId) throw new Error('Saved media is missing fileId.');
    const infoRes = await fetch(`https://api.telegram.org/bot${this.botToken}/getFile?file_id=${msgObj.fileId}`);
    const info = await infoRes.json();
    if (!info.ok) throw new Error(`Could not fetch file info: ${info.description || 'unknown error'}`);
    const fileUrl = `https://api.telegram.org/file/bot${this.botToken}/${info.result.file_path}`;
    const buf = Buffer.from(await (await fetch(fileUrl)).arrayBuffer());
    await client.sendFile(entity, {
      file: buf,
      caption: msgObj.caption || '',
      forceDocument: msgObj.type === 'document',
    });
  }

  async start({ uid, accountIndex, accountKey, sourceDate, recipients, message, onProgress }) {
    const uidKey = String(uid);
    if (this.active.has(uidKey)) throw new Error('A follow-up broadcast is already running.');

    const account = this.store.getUserbots()[accountIndex];
    const client = this.ubMgr.getClient(accountIndex);
    if (!account || !client) throw new Error('Selected account is not connected.');

    const job = { cancelled: false };
    this.active.set(uidKey, job);
    const startedAt = Date.now();
    let sent = 0;
    let failed = 0;

    try {
      const dialogs = await client.getDialogs();
      const dialogMap = new Map();
      for (const dialog of dialogs || []) {
        const entity = dialog.entity;
        const id = entity?.id ?? dialog.id;
        if (id != null && entity) dialogMap.set(String(id), entity);
      }

      const total = recipients.length;
      onProgress?.({ sent, failed, remaining: total, total, account, cancelled: false });

      for (const recipient of recipients) {
        if (job.cancelled) break;
        const entity = dialogMap.get(String(recipient.recipientId));
        if (!entity) {
          failed++;
          onProgress?.({ sent, failed, remaining: Math.max(0, total - sent - failed), total, account, cancelled: job.cancelled });
          continue;
        }

        try {
          await this.sendSavedMessage(client, entity, message);
          sent++;
          contactHistory.recordContact({
            adminId: uid,
            accountKey,
            account: { phone: account.phone || account.label || accountKey, sessionKey: account.session || String(accountIndex) },
            recipientId: recipient.recipientId,
          });
        } catch (err) {
          failed++;
          console.error(`[followup] account=#${accountIndex + 1} userId=${recipient.recipientId} error: ${err.message}`);
        }

        onProgress?.({ sent, failed, remaining: Math.max(0, total - sent - failed), total, account, cancelled: job.cancelled });
        await sleep(200);
      }

      return {
        sent,
        failed,
        total: recipients.length,
        elapsed: formatElapsed(Date.now() - startedAt),
        cancelled: job.cancelled,
        account,
        sourceDate,
      };
    } finally {
      this.active.delete(uidKey);
    }
  }
}

module.exports = FollowupBroadcast;
