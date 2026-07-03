'use strict';
const store = require('./store');
const ubMgr = require('./userbotManager');

const CHECK_INTERVAL = 60 * 1000; // check every 60 seconds

class LiveMonitor {
  constructor() {
    this._timer    = null;
    this._notify   = null; // callback: (live) => void
    this._knownIds = new Set();
  }

  start(notifyFn) {
    if (this._timer) return;
    this._notify = notifyFn;
    this._timer  = setInterval(() => this._check(), CHECK_INTERVAL);
    console.log('Live monitor started.');
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    console.log('Live monitor stopped.');
  }

  isRunning() { return !!this._timer; }

  async _check() {
    if (!store.getSettings().autoLive) return;
    const idx = store.getActiveIdx();
    if (idx == null) return;

    try {
      const lives = await ubMgr.getActiveLives(idx);
      for (const live of lives) {
        if (!this._knownIds.has(live.chatId)) {
          this._knownIds.add(live.chatId);
          this._notify?.(live);
        }
      }
      // Prune gone lives from known set
      const currentIds = new Set(lives.map(l => l.chatId));
      for (const id of [...this._knownIds]) {
        if (!currentIds.has(id)) this._knownIds.delete(id);
      }
    } catch { /* silent — account might be disconnected */ }
  }
}

module.exports = new LiveMonitor();
