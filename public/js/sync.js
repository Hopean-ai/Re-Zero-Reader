// Cross-device sync: reading position, pronunciation list, reading preferences, and the cloud
// voice cast (Phase 5). Device voices are NOT synced: each device has different voices installed.
//
// Free-tier friendly: progress pushes are throttled (every 20 s while reading + on pause,
// chapter change, and when the app goes to the background). A long session is a few hundred writes.

import * as store from './store.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
export function newCode() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  const s = [...b].map(x => ALPHABET[x % ALPHABET.length]).join('');
  return s.match(/.{4}/g).join('-'); // e.g. K7QF-2M9X-PR4T-HD6W (80 bits)
}
export const normalizeCode = c => c.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-');

const THROTTLE = { progress: 20_000, rules: 3_000, prefs: 3_000, cloud: 3_000 };

export class Sync {
  constructor({ api, getField, applyField, onStatus }) {
    Object.assign(this, { api, getField, applyField, onStatus });
    this.code = null;
    this.meta = {};       // field → updatedAt of the local copy
    this.dirty = new Set();
    this.timers = {};
    this.lastSync = null;
    this.error = null;
  }

  async init() {
    this.code = await store.load('syncCode', null);
    this.meta = await store.load('syncMeta', {});
    this.lastSync = await store.load('syncLast', null);
    addEventListener('visibilitychange', () => {
      if (!this.code) return;
      if (document.visibilityState === 'hidden') this.flush(true);
      else this.pull();
    });
    addEventListener('pagehide', () => this.flush(true));
    addEventListener('online', () => this.code && this.flush());
    setInterval(() => { if (this.code && document.visibilityState === 'visible') this.pull(); }, 60_000);
    if (this.code) await this.pull();
  }

  get enabled() { return !!this.code; }

  status(extra) { this.onStatus?.({ enabled: this.enabled, code: this.code, lastSync: this.lastSync, error: this.error, ...extra }); }

  // Called by the app whenever a synced field changes locally.
  touch(field) {
    this.meta[field] = Date.now();
    store.save('syncMeta', this.meta);
    if (!this.code) return;
    this.dirty.add(field);
    if (!this.timers[field]) this.timers[field] = setTimeout(() => { this.timers[field] = null; this.flush(); }, THROTTLE[field] ?? 5000);
  }

  async request(method, body, keepalive = false) {
    const r = await fetch(this.api + '/sync', {
      method, keepalive,
      headers: { 'x-sync-code': this.code, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `sync failed (${r.status})`);
    return j;
  }

  // Push dirty fields now (keepalive lets it finish while the page is closing).
  async flush(keepalive = false) {
    if (!this.code) return;
    if (!keepalive) {
      // Fold in anything the throttle timers were holding back.
      Object.keys(this.timers).forEach(f => { clearTimeout(this.timers[f]); this.timers[f] = null; });
    }
    if (!this.dirty.size) return;
    const fields = {};
    for (const f of this.dirty) fields[f] = { value: this.getField(f), updatedAt: this.meta[f] ?? Date.now() };
    const sent = new Set(this.dirty);
    this.dirty.clear();
    try {
      const res = await this.request('PUT', { fields }, keepalive);
      this.ok();
      this.merge(res.fields);
    } catch (e) {
      sent.forEach(f => this.dirty.add(f)); // retry on next flush
      this.fail(e);
    }
  }

  async pull() {
    if (!this.code) return;
    try {
      const res = await this.request('GET');
      this.ok();
      await this.merge(res.fields);
      // Anything local that is newer than the server (or missing there) goes up.
      for (const f of ['progress', 'rules', 'prefs', 'cloud']) {
        const remote = res.fields?.[f];
        if (remote ? (this.meta[f] ?? 0) > remote.updatedAt : this.getField(f) != null) {
          if (!remote) { this.meta[f] ??= Date.now(); store.save('syncMeta', this.meta); }
          this.dirty.add(f);
        }
      }
      if (this.dirty.size) await this.flush();
    } catch (e) { this.fail(e); }
  }

  async merge(fields = {}) {
    for (const [f, x] of Object.entries(fields)) {
      if (x.updatedAt > (this.meta[f] ?? 0)) {
        this.meta[f] = x.updatedAt;
        await this.applyField(f, x.value);
      }
    }
    store.save('syncMeta', this.meta);
  }

  ok() { this.error = null; this.lastSync = Date.now(); store.save('syncLast', this.lastSync); this.status(); }
  fail(e) { this.error = e.message; this.status(); }

  // adopt=true (joining with an existing code): the server's copy wins for every field it has, so a new
  // device picks up the recorded reading position instead of pushing its own "Chapter 1" over it.
  // Fields the server doesn't have yet are still uploaded from this device.
  async enable(code, { adopt = false } = {}) {
    this.code = normalizeCode(code);
    store.save('syncCode', this.code);
    if (adopt) { this.meta = {}; this.dirty.clear(); store.save('syncMeta', this.meta); }
    // Otherwise everything local counts as a candidate; the server keeps whichever copy is newest per field.
    await this.pull();
  }

  disable() {
    this.code = null; this.dirty.clear();
    store.save('syncCode', null);
    this.status();
  }
}

export function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Macintosh/.test(ua)) return 'Mac';
  return 'another device';
}
