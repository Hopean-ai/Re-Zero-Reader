// Preview build only: the preview frame blocks on-device storage, so persist via the dev server.
const API = (window.API_BASE || '') + '/api/state/';
// Each browser gets its own namespace so a phone and a PC behave like separate devices.
const DEVICE = (() => { let h = 2166136261; for (const c of navigator.userAgent) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0).toString(36); })();
const timers = {};
export async function load(key, fallback) {
  try {
    const r = await fetch(API + DEVICE + '.' + encodeURIComponent(key));
    if (!r.ok) return fallback;
    const { value } = await r.json();
    return value ?? fallback;
  } catch { return fallback; }
}
export function save(key, value) {
  clearTimeout(timers[key]);
  timers[key] = setTimeout(() => fetch(API + DEVICE + '.' + encodeURIComponent(key), {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }),
  }).catch(() => {}), 400);
}
