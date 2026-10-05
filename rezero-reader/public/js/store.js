// Settings/progress persistence on this device. Phase 4 adds cross-device sync on top of this.
const PREFIX = 'rzr:';
export async function load(key, fallback) {
  try { const v = localStorage.getItem(PREFIX + key); return v == null ? fallback : JSON.parse(v); }
  catch { return fallback; }
}
export function save(key, value) {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* storage full/blocked */ }
}
