import { Reader } from './speech.js';
import { loadVoices, autoCast } from './voices.js';
import { compileRules, applyRules, speakable, chunk, DEFAULT_RULES } from './text.js';
import * as store from './store.js';
import { Sync, newCode, normalizeCode, deviceName } from './sync.js';
import { PRESET_CAST } from './presets.js';
import { speakerColor } from './speaker-colors.js';
import * as offline from './offline.js';
import { CloudPlayer, cloudAutoCast, cloudRoleDefaults, voiceType, supportsPitch, TYPE_LABEL } from './cloud.js';

const API = (window.API_BASE || '') + '/api';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const UNKNOWN = /^(\?+|voice|someone|unknown)$/i;
export const APP_VERSION = '2026-11-28.2';
const PREF_KEYS = ['rate', 'autoAdvance', 'announceTitle', 'follow', 'sidePlace']; // synced; voices/theme/text size stay per-device
const RATES = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2];

const DEFAULTS = {
  rate: 1, fontSize: 19, theme: 'dark', deviceSpeedTrim: 1, deviceCal2: {}, follow: true, autoAdvance: true, sidePlace: 'arcs', announceTitle: true, wakeLock: true, lockResume: true,
  roles: { narrator: null, dialogue: null, unknown: null }, // {voiceURI, pitch, rate}
  cast: {},                                                // name → {voiceURI, pitch, rate, auto}
  engine: 'device',                                        // 'device' | 'cloud' (per device)
  cloud: { roles: { narrator: null, dialogue: null, unknown: null }, cast: {} }, // synced: {voice, pitch(st), rate}
  cloudAuto: {},                                           // per device: automatic cloud profiles not yet added to the cast
  cloudOpen: {},                                           // per device: which Cloud voices sections are expanded
};

let settings, rules, compiled, toc = null, chapter = null, items = [], voices = [], voiceByURI = new Map();
let elByPos = [];
let progress = null, pendingRemote = null, syncState = {}, joining = false, joinedTo = null;
let cloudVoices = null, cloudUsage = null, quotaHit = false, cloudStatus = null, fallbackFor = null, ownerIdValue = null;
const chapterCache = new Map();

// ---------- data ----------
async function getJSON(url, headers) {
  const r = await fetch(url, headers ? { headers } : undefined);
  const j = await r.json();
  if (!r.ok || j.error) throw Object.assign(new Error(j.error || r.statusText), { info: j, status: r.status });
  return j;
}
// The sync code goes along so machine-translated chapters (owner-only) load; other chapters ignore it.
// The chapter before/after `ch` in the reading order. Side stories either sit after their arcs (the server's order,
// prevId/nextId) or, with Settings → Side stories → "In their own section", come after the whole main story as a
// series of their own: the main story then runs straight through and the side stories lead on from one to the next.
const sideSection = () => settings.sidePlace === 'section';
const readingOrder = () => [...toc.chapters.filter(c => !c.side), ...toc.chapters.filter(c => c.side)];
function neighborId(ch, dir) {
  const id = dir > 0 ? ch?.nextId : ch?.prevId;
  if (!sideSection() || !toc || !ch) return id ?? null;
  const list = readingOrder();
  const at = list.findIndex(c => c.id === ch.id);
  if (at === -1) return id ?? null;
  return list[at + dir]?.id ?? null;
}
const nextIdOf = ch => neighborId(ch, 1), prevIdOf = ch => neighborId(ch, -1);
async function getChapter(id) {
  if (!chapterCache.has(id)) chapterCache.set(id, getJSON(`${API}/chapter/${encodeURIComponent(id)}`, sync.code ? { 'x-sync-code': sync.code } : undefined).catch(e => { chapterCache.delete(id); throw e; }));
  return chapterCache.get(id);
}
// The cloud audio was planned from another version of a chapter than the copy loaded here (the parser changed while
// the app was open): load that version (the ?v= keeps edge-cached copies of the old one out), and if it's the chapter
// on screen, reopen it at the same line and carry on playing.
const staleTried = new Set();
async function onStale(ch, hash) {
  const key = `${ch.id}@${hash}`, current = ch.id === chapter?.id, cur = current ? items[reader.pos] : null;
  if (staleTried.has(key)) { if (current) toast('This chapter changed. Reopen it to keep listening.', { ms: 6000 }); return; }
  staleTried.add(key);
  const p = getJSON(`${API}/chapter/${encodeURIComponent(ch.id)}?v=${hash}`, sync.code ? { 'x-sync-code': sync.code } : undefined);
  chapterCache.set(ch.id, p.catch(e => { chapterCache.delete(ch.id); throw e; }));
  if (!current) return;
  let fresh;
  try { fresh = await p; } catch (e) { return toast(`Couldn't load the updated chapter: ${e.message}`, { ms: 6000 }); }
  if (ch.id === chapter?.id) openChapter(ch.id, samePlace(cur, fresh.segments), { autoplay: true });
}
// The line being read, in a re-parsed copy of its chapter: the same text, or the line it was split into that starts
// it, nearest its old place.
function samePlace(cur, segs) {
  if (!cur || cur.i < 0) return -1;
  const near = list => list.sort((a, b) => Math.abs(a.i - cur.i) - Math.abs(b.i - cur.i))[0]?.i;
  return near(segs.filter(s => s.text === cur.text)) ?? near(segs.filter(s => s.text && cur.text.startsWith(s.text)))
    ?? Math.min(cur.i, segs.length - 1);
}
const saveSettings = () => store.save('settings', settings);
const saveRules = () => { store.save('rules', rules); compiled = compileRules(rules); sync.touch('rules'); cloud.invalidate(); };

// ---------- sync ----------
const sync = new Sync({
  api: API,
  getField: f => f === 'progress' ? progress
    : f === 'rules' ? rules
    : f === 'cloud' ? settings.cloud
    : Object.fromEntries(PREF_KEYS.map(k => [k, settings[k]])),
  applyField: async (f, v) => {
    if (f === 'prefs') { for (const k of PREF_KEYS) if (k in (v ?? {})) settings[k] = v[k]; saveSettings(); applySettings(); if (toc) renderToc(); }
    if (f === 'cloud' && v?.cast) { settings.cloud = { roles: { narrator: null, dialogue: null, unknown: null, ...v.roles }, cast: v.cast }; aliasesChanged(); saveSettings(); cloud.invalidate(); if ($('#dlgVoices').open) renderCloud(); }
    if (f === 'rules' && Array.isArray(v)) { rules = v; store.save('rules', rules); compiled = compileRules(rules); if ($('#dlgVoices').open) renderPron(); }
    if (f === 'progress' && v?.chapterId) {
      store.save('progress', v);
      if (!chapter) { pendingRemote = v; return; }            // still booting: boot picks it up
      if (v.chapterId === chapter.id && v.i === progress?.i) return;
      progress = v;
      const where = v.title ? `${v.arc ? `Arc ${v.arc} · ` : ''}${v.title}` : 'a newer position';
      if (joining) { clearTimeout(saveTimer); await openChapter(v.chapterId, v.i); joinedTo = where; return; }
      if (reader.playing) toast(`${v.device ?? 'Another device'} is at ${where}`, { action: 'Jump there', onAction: () => openChapter(v.chapterId, v.i, { autoplay: true }), ms: 12000 });
      else { await openChapter(v.chapterId, v.i); toast(`Picked up from ${v.device ?? 'your other device'}`); }
    }
  },
  onStatus: st => { syncState = st; if ($('#dlgSettings').open) renderSyncBox(); },
});


// ---------- aliases ----------
// A cast profile can list other names the text uses for the same speaker (cloud cast entry `aliases: []`).
// Those lines use the profile's voice on both engines. Aliases live in the cloud cast so they sync.
let aliasIndex = null;
function aliasesChanged() {
  aliasIndex = null;
  elByPos.forEach((el, p) => { const s = items[p]; if (s?.type === 'dialogue' && s.speaker) el.style.setProperty('--c', speakerColor(canonical(s.speaker))); }); // a character's lines share one colour
}
function canonical(name) {
  if (!aliasIndex) {
    aliasIndex = new Map();
    for (const [n, p] of Object.entries(settings.cloud.cast)) for (const a of p?.aliases ?? []) if (a !== n && !aliasIndex.has(a)) aliasIndex.set(a, n);
  }
  return aliasIndex.get(name) ?? name;
}
const parseAliases = s => s.split(/[,;\n]/).map(a => a.trim()).filter(Boolean);
// Sets a profile's aliases. A name belongs to one profile only, so it is taken from wherever it was;
// a name that had its own profile is merged in (its separate voice is retired, its aliases come along).
// Returns the names whose own profiles were retired.
function setAliases(name, list) {
  const cast = settings.cloud.cast, want = [], retired = [];
  const add = a => { a = a.trim(); if (a && a !== name && !UNKNOWN.test(a) && a !== '(unlabeled)' && !want.includes(a)) want.push(a); };
  list.forEach(add);
  for (let k = 0; k < want.length; k++) {
    const a = want[k];
    if (cast[a]) { (cast[a].aliases ?? []).forEach(add); delete cast[a]; retired.push(a); }
    delete settings.cloudAuto[a];
  }
  for (const [n, p] of Object.entries(cast)) {
    if (n === name || !p.aliases) continue;
    p.aliases = p.aliases.filter(x => x !== name && !want.includes(x));
    if (!p.aliases.length) delete p.aliases;
  }
  if (cast[name]) { if (want.length) cast[name].aliases = want; else delete cast[name].aliases; }
  aliasesChanged();
  return retired;
}
// Lines per profile in this chapter: alias counts are added to their profile's.
function speakerCounts(ch) {
  const out = {};
  for (const [n, k] of Object.entries(ch?.stats?.speakers ?? {})) {
    if (n === '(unlabeled)' || UNKNOWN.test(n)) continue;
    const c = canonical(n); out[c] = (out[c] ?? 0) + k;
  }
  return out;
}
const aliasNote = name => { const a = settings.cloud.cast[name]?.aliases; return a?.length ? `<small>also ${esc(a.join(', '))}</small>` : ''; };

// ---------- voices ----------
function roleDefaults() {
  const v0 = voices[0], v1 = voices.find(v => v !== v0) ?? v0;
  return {
    narrator: { voiceURI: v0?.voiceURI ?? '', pitch: 1, rate: 1 },
    dialogue: { voiceURI: v1?.voiceURI ?? '', pitch: 1.05, rate: 1 },
    unknown: { voiceURI: v1?.voiceURI ?? '', pitch: 0.85, rate: 0.95 },
  };
}
function role(name) { return settings.roles[name] ?? roleDefaults()[name]; }
function castFor(name) {
  name = canonical(name);
  if (!settings.cast[name]) { settings.cast[name] = autoCast(name, voices, settings.cast, role('narrator').voiceURI); saveSettings(); }
  return settings.cast[name];
}
function profileFor(item) {
  let p;
  if (item.type !== 'dialogue') p = role('narrator');
  else if (!item.speaker) p = role('dialogue');
  else if (UNKNOWN.test(item.speaker.trim())) p = role('unknown');
  else p = castFor(item.speaker);
  const voice = voiceByURI.get(p.voiceURI) ?? voiceByURI.get(role('narrator').voiceURI) ?? voices[0] ?? null;
  return { voice, pitch: p.pitch ?? 1, rate: p.rate ?? 1 };
}
const chunksFor = item => {
  if (item.silent) return [];
  const t = applyRules(speakable(item.text), compiled);
  return t ? chunk(t) : [];
};

const onState = playing => {
  document.body.classList.toggle('playing', playing);
  $('#btnPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  wake(playing && !cloudOn()); // generated audio keeps playing with the screen locked
  if (!playing) setTimeout(() => sync.flush(), 800); // push position when you stop
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
};
const deviceReader = new Reader({ voiceFor: profileFor, chunksFor, onIndex: p => onIndex(p), onProgress: (p, f) => onLineProgress(p, f), onEnd: () => onChapterEnd(), onState });

// ---------- cloud voices (Phase 5) ----------
async function ensureCloudVoices() {
  if (cloudVoices) return cloudVoices;
  const r = await fetch(`${API}/audio/voices`, { headers: { 'x-sync-code': sync.code ?? '' } });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.error || r.statusText);
  cloudVoices = j.voices; cloudVoices.provider = j.provider;
  return cloudVoices;
}
async function ensureOwnerId() {
  if (ownerIdValue || !sync.code) return ownerIdValue;
  const r = await fetch(`${API}/audio/whoami`, { headers: { 'x-sync-code': sync.code } });
  const j = await r.json().catch(() => ({}));
  ownerIdValue = j.ownerId ?? null; cloud.ownerId = ownerIdValue;
  return ownerIdValue;
}
function cloudRole(name) { return settings.cloud.roles[name] ?? cloudRoleDefaults(cloudVoices ?? [])[name]; }
// A character not in the cast gets an automatic profile kept on this device only (settings.cloudAuto).
// Edits to it stay on this device too; it joins the synced cast only through "Add to cast".
function cloudCastFor(name) {
  name = canonical(name);
  const cast = settings.cloud.cast, auto = settings.cloudAuto;
  if (cast[name]) return cast[name];
  if (!auto[name]) { auto[name] = cloudAutoCast(name, cloudVoices ?? [], { ...auto, ...cast }, cloudRole('narrator').voice); saveSettings(); }
  return auto[name];
}
function addToCloudCast(name) {
  const p = settings.cloudAuto[name];
  if (!p || settings.cloud.cast[name]) return;
  settings.cloud.cast[name] = p; delete settings.cloudAuto[name];
  saveSettings(); sync.touch('cloud');
}
const speakersIn = ch => Object.keys(ch?.stats?.speakers ?? {}).filter(n => n !== '(unlabeled)' && !UNKNOWN.test(n));
async function cloudPlanFor(ch) {
  await ensureCloudVoices(); await ensureOwnerId();
  const pick = p => ({ voice: p.voice, pitch: p.pitch ?? 0, rate: p.rate ?? 1 });
  return {
    narrator: pick(cloudRole('narrator')), dialogue: pick(cloudRole('dialogue')), unknown: pick(cloudRole('unknown')),
    cast: Object.fromEntries(speakersIn(ch).map(n => [n, pick(cloudCastFor(n))])), // keyed by the name in the text; aliases resolve to their profile
  };
}
const cloud = new CloudPlayer({
  api: API,
  code: () => sync.code,
  planFor: cloudPlanFor,
  savedPlan: ch => offline.savedPlan(ch),
  canHold: () => settings.lockResume && cloudOn(),
  rules: () => rules,
  onIndex: p => onIndex(p),
  onProgress: (p, f) => onLineProgress(p, f),
  onEnd: () => onChapterEnd(),
  onState,
  onStale: (ch, hash) => onStale(ch, hash),
  onBuffering: on => { document.body.classList.toggle('buffering', on); if (on) $('#lineInfo').textContent = 'Preparing audio…'; else $('#lineInfo').textContent = `Line ${Math.max(cloud.pos, 0)} of ${items.length - 1}`; },
  onStatus: st => { cloudStatus = st; renderCloudStatus(); },
  onUsage: u => { cloudUsage = u; if ($('#dlgVoices').open) renderMeter(); },
  onNearEnd: () => { if (nextIdOf(chapter)) getChapter(nextIdOf(chapter)).then(ch => { if (!isPending(ch)) cloud.prefetchChapter(ch); }).catch(() => {}); },
  onFallback: e => {
    if (e.info?.error === 'quota') { quotaHit = true; if ($('#dlgVoices').open) renderMeter(); }
    // Device voices can't play (or play silently) while the app is in the background; stay paused instead.
    if (document.hidden) return toast(e.message, { ms: 6000 });
    const p = cloud.pos;
    fallbackFor = chapter?.id;
    toast(`${e.message}. Using device voices for this chapter.`, { ms: 6000 });
    deviceReader.pos = p; deviceReader.play(p);
  },
});
const cloudOn = () => settings.engine === 'cloud' && sync.enabled && fallbackFor !== chapter?.id;
const active = () => cloudOn() ? cloud : deviceReader;
// Facade: the rest of the app talks to whichever engine is active.
const reader = {
  get playing() { return deviceReader.playing || cloud.playing; },
  get pos() { return active().pos; },
  set pos(v) { deviceReader.pos = v; cloud.pos = v; },
  get supported() { return active().supported; },
  set items(v) { deviceReader.items = v; cloud.items = v; },
  set rate(v) { deviceReader.rate = v; cloud.rate = v; },
  load(it, pos) { deviceReader.load(it, pos); cloud.load(it, pos, chapter); },
  // stopAfter: stop once that line has been read and stay on it (Stop at end reads the next chapter's title only).
  play(p, { stopAfter = null } = {}) {
    deviceReader.stopAfter = cloud.stopAfter = stopAfter;
    // A chapter still being machine-translated starts playing once it's ready (instead of ending at once).
    if (isPending(chapter)) { if (mtlWaiting) mtlWaiting.autoplay = true; toast('This chapter is still being translated. It will start when it’s ready.', { ms: 3500 }); return; }
    (cloudOn() ? deviceReader : cloud).stop(); active().play(p);
  },
  pause() { deviceReader.stopAfter = cloud.stopAfter = null; deviceReader.pause(); cloud.pause(); },
  stop() { deviceReader.stopAfter = cloud.stopAfter = null; deviceReader.stop(); cloud.stop(); },
  toggle() { this.playing ? this.pause() : this.play(); },
  seek(p) { active().seek(p); },
  step(d) { active().step(d); },
  rateChanged() { if (deviceReader.playing) deviceReader.play(deviceReader.pos); }, // cloud: playbackRate, no restart
  sample(text, prof) { cloud.stop(); deviceReader.sample(text, prof); },
};

// ---------- rendering ----------
function buildItems(ch) {
  const head = { type: 'heading', text: ch.title, i: -1 };
  return settings.announceTitle ? [head, ...ch.segments] : [{ ...head, silent: true }, ...ch.segments];
}

function render() {
  const root = $('#reader');
  const frag = [];
  items.forEach((s, p) => {
    if (s.type === 'heading') frag.push(`<h1 data-p="${p}">${esc(s.text)}</h1>`);
    else if (s.type === 'break') frag.push(`<div class="brk" data-p="${p}">※ ※ ※</div>`);
    else if (s.type === 'dialogue') frag.push(`<p class="d" data-p="${p}" style="--c:${s.speaker ? speakerColor(canonical(s.speaker)) : 'var(--muted)'}">${s.speaker ? `<span class="who">${esc(s.speaker)}</span>` : ''}${esc(s.text)}</p>`);
    else frag.push(`<p data-p="${p}">${esc(s.text)}</p>`);
  });
  const link = text => `<a href="${esc(chapter.sourceUrl)}" target="_blank" rel="noopener" style="color:var(--accent)">${esc(text)}</a>`;
  frag.push(`${endNav()}
    <p class="note" style="text-align:center">${chapter.kind === 'mtl'
    ? `Machine translation by ${SERVICE_NAMES[chapter.mtl?.model] ? (chapter.mtl.services ?? [chapter.mtl.model]).map(n => SERVICE_NAMES[n] ?? n).join(' and ') : `Claude${chapter.mtl?.model ? ` (${esc(chapter.mtl.model)})` : ''}`} of the Japanese web novel (${link('ncode.syosetu.com')}), with names and terms from the Witch Cult Translations style guide.${labelCredit(chapter.mtl)} <button class="small" id="mtlRedo">Translate again</button>`
    : chapter.host === 'chosozo.com' ? `AI translation of the Japanese web novel by Chosozo (${link('chosozo.com')}).`
    : `Translation: ${link(chapter.host)}`}</p>`);
  root.innerHTML = frag.join('');
  elByPos = [...root.querySelectorAll('[data-p]')];
  renderHeader();
}
// DeepL chapters: whether Claude labelled the speakers (and a way to try again when it couldn't).
function labelCredit(m = {}) {
  if (!SERVICE_NAMES[m.model]) return '';
  const l = m.labels;
  if (l?.status === 'done') return ` Speaker labels by Claude${l.model ? ` (${esc(l.model)})` : ''}.${checkCredit(m.check)}`;
  if (l?.status === 'declined') return ' Claude declined to label the speakers, so dialogue is read with the unnamed voice.';
  return ` No speaker labels${l?.reason ? ` (${esc(l.reason)})` : ''}. <button class="small" id="mtlRelabel">Add speaker labels</button>`;
}
// Translation services a chapter can come from (DeepL first; the others when its allowance is used up).
const SERVICE_NAMES = { deepl: 'DeepL', google: 'Google Translate', azure: 'Microsoft Translator', aws: 'Amazon Translate' };
const checkCredit = c => (c?.status === 'done' ? ` Names and pronouns checked by Claude (${c.fixes} ${c.fixes === 1 ? 'fix' : 'fixes'}).` : '');
const endNav = () => `<div class="endnav">
    <button class="btn" data-go="${esc(prevIdOf(chapter) ?? '')}" ${prevIdOf(chapter) ? '' : 'disabled'}>‹ Previous</button>
    <button class="btn primary" data-go="${esc(nextIdOf(chapter) ?? '')}" ${nextIdOf(chapter) ? '' : 'disabled'}>Next chapter ›</button></div>`;
function renderHeader() {
  $('#hdrArc').textContent = chapter.arc ? `Arc ${chapter.arc}${chapter.kind === 'mtl' ? ' · machine translation' : chapter.side ? ' · side story' : ''}` : 'Re:Zero';
  $('#hdrTitle').textContent = chapter.tocTitle || chapter.title;
  $('#btnPrevCh').disabled = !prevIdOf(chapter);
  $('#btnNextCh').disabled = !nextIdOf(chapter);
  document.title = `${chapter.tocTitle || chapter.title} · Re:Zero Reader`;
  if ('mediaSession' in navigator && window.MediaMetadata) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: chapter.tocTitle || chapter.title, artist: 'Re:Zero Web Novel', album: chapter.arc ? `Arc ${chapter.arc}` : '',
      artwork: [180, 192, 512].map(n => ({ src: new URL(`icons/icon-${n}.png?v=2`, location.href).href, sizes: `${n}x${n}`, type: 'image/png' })) });
  }
}

let lastNow = null, saveTimer = null, userScrolledAt = 0;
// Centers a line in the text area (between the header and the player). Smooth only for short hops while
// the app is on screen; while it's hidden (screen locked, cloud audio still playing) nothing scrolls and
// the current line is snapped into place when the app comes back.
const scroller = $('#scroller');
function scrollToLine(el, smooth = false) {
  const box = scroller.getBoundingClientRect(), r = el.getBoundingClientRect();
  const off = r.height > box.height * 0.8 ? 16 : (box.height - r.height) / 2; // long paragraphs: show their start
  const top = Math.max(0, scroller.scrollTop + r.top - box.top - off);
  smooth = smooth && Math.abs(top - scroller.scrollTop) < box.height * 1.5;
  scroller.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
}
const following = () => settings.follow && Date.now() - userScrolledAt > 4000;
// A line taller than the text area starts at its top (scrollToLine), then scrolls along as it's read: the
// reading point (how far into the line the audio is, as a share of its height) is kept about a third of the
// way down, never past the line's start or end. It moves in steps of a fifth of the screen, so it scrolls a
// few times per paragraph instead of every tick, and short lines (nowTall false) cost nothing.
let nowTall = false, lastFrac = 0;          // lastFrac: how far into lastNow the reading is (0–1)
function onLineProgress(p, f, snap = false) {
  const el = elByPos[p];
  if (el === lastNow) lastFrac = f;
  if (!nowTall || el !== lastNow || !following() || document.visibilityState !== 'visible') return;
  const box = scroller.getBoundingClientRect(), r = el.getBoundingClientRect(), y = scroller.scrollTop;
  const min = y + r.top - box.top - 16, max = y + r.bottom - box.bottom + 16;
  if (max <= min) return;
  const top = Math.min(max, Math.max(min, y + r.top + f * r.height - box.top - box.height / 3));
  if (snap) return scroller.scrollTo({ top, behavior: 'auto' });
  // The last step to the line's end is always taken, however small, so its last words are never left just below.
  if (Math.abs(top - y) > box.height / 5 || (top === max && top - y > 2)) scroller.scrollTo({ top, behavior: 'smooth' });
}
// Rotating the phone reflows the text, so the current line jumps to wherever it lands: once the layout has
// settled, it's brought back into place (a tall line at the point being read). Only a change of width counts:
// iOS also resizes the height as its address bar shows and hides, which shouldn't move the text.
let lastW = innerWidth, rotateTimer = null;
addEventListener('resize', () => {
  nowTall = !!lastNow && lastNow.offsetHeight > scroller.clientHeight * 0.8;
  if (innerWidth === lastW) return;
  lastW = innerWidth;
  clearTimeout(rotateTimer);
  rotateTimer = setTimeout(() => {
    if (!lastNow || !following() || document.visibilityState !== 'visible') return;
    nowTall = lastNow.offsetHeight > scroller.clientHeight * 0.8;
    scrollToLine(lastNow);
    if (nowTall && lastFrac > 0) onLineProgress(elByPos.indexOf(lastNow), lastFrac, true);
  }, 250);
}, { passive: true });
function onIndex(p) {
  const el = elByPos[p];
  lastNow?.classList.remove('now');
  if (el) { el.classList.add('now'); lastNow = el; }
  nowTall = !!el && el.offsetHeight > scroller.clientHeight * 0.8; lastFrac = 0;
  if (el && following() && document.visibilityState === 'visible') scrollToLine(el, true);
  const total = items.length - 1;
  $('#bar').style.width = `${total > 0 ? (p / total) * 100 : 0}%`;
  $('#lineInfo').textContent = `Line ${Math.max(p, 0)} of ${total}`;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    progress = { chapterId: chapter.id, i: items[p]?.i ?? -1, at: Date.now(), device: deviceName(), title: chapter.tocTitle || chapter.title, arc: chapter.arc };
    store.save('progress', progress);
    sync.touch('progress');
  }, 600);
  if (nextIdOf(chapter) && p > items.length * 0.7) prefetchNext();
}

let navSeq = 0;                              // the latest openChapter wins when loads overlap
async function openChapter(id, segI = -1, { autoplay = false, titleOnly = false } = {}) {
  const wasPlaying = reader.playing;
  const nav = ++navSeq;
  reader.stop();
  mtlWaiting = null;
  $('#reader').innerHTML = '<p class="hint">Loading chapter…</p>';
  try {
    const ch = await getChapter(id);
    if (nav !== navSeq) return;
    chapter = ch;
  } catch (e) {
    if (nav !== navSeq) return;
    // A machine-translated chapter that now has a real translation: continue there.
    if (e.info?.replacedBy) { toast(/^chosozo--/.test(e.info.replacedBy) ? 'This chapter now comes from Chosozo’s translation' : 'This chapter now has an English translation by a translator'); return openChapter(e.info.replacedBy, -1, { autoplay: autoplay || wasPlaying }); }
    const noNet = !navigator.onLine || e instanceof TypeError; // fetch's own failure: no connection
    $('#reader').innerHTML = `<p class="hint">${noNet ? 'No connection, and this chapter isn’t downloaded. Chapters → Download keeps chapters for reading offline.' : `Couldn't load this chapter: ${esc(e.message)}`}<br><br><button class="btn" id="retry">Try again</button></p>`;
    $('#retry').onclick = () => openChapter(id, segI, { autoplay });
    return;
  }
  if (isPending(chapter)) return openPending(id, autoplay || wasPlaying);
  items = buildItems(chapter);
  render();
  let pos = items.findIndex(s => s.i === segI);
  if (pos < 0) pos = 0;
  reader.load(items, pos);
  onIndex(pos);
  if (pos === 0) scroller.scrollTop = 0;
  else if (elByPos[pos]) scrollToLine(elByPos[pos]);
  if (titleOnly) { if (!items[pos]?.silent) reader.play(pos, { stopAfter: pos }); }
  else if (autoplay || wasPlaying) reader.play(items[pos]?.silent ? pos + 1 : pos);
  markTocCurrent();
  if (/^mtl--/.test(nextIdOf(chapter) ?? '')) prefetchNext(); // translating takes a while: start it now, not at 70%
  setTimeout(() => sync.flush(), 1500); // chapter changes sync promptly
}

// "Stop at end" (player bar): one-shot, like a sleep timer. When the chapter finishes, playback stops but the
// reader still moves on to the next chapter (opened at its start, position saved) and reads only its title
// (when titles are read aloud), staying on the title line.
let stopAtEnd = false;
function setStopAtEnd(on) { stopAtEnd = on; $('#btnStopEnd').setAttribute('aria-pressed', String(on)); }

function onChapterEnd() {
  if (stopAtEnd) {
    setStopAtEnd(false);
    if (nextIdOf(chapter)) openChapter(nextIdOf(chapter), -1, { titleOnly: true });
    toast('End of chapter. Stopped as asked.', { ms: 3000 });
    return;
  }
  if (settings.autoAdvance && nextIdOf(chapter)) openChapter(nextIdOf(chapter), -1, { autoplay: true });
  else toast('End of chapter');
}

// ---------- machine-translated chapters ----------
// Chapters with no English translation are machine-translated from the Japanese web novel on the
// server, a part at a time. Opening one (or the chapter before it) starts the job, for that chapter and the
// untranslated chapters right after it, up to MTL_GROUP in all, one after another: back to back, each chapter's
// Claude requests read the style guide the previous one left in the prompt cache (it lasts 5 minutes) instead of
// paying to write it again. The reader shows progress and starts playing when it's ready if playback was on.
const MTL_GROUP = 5;
let mtlGroupRunning = false;
const mtlJobs = new Map();                   // id → running translation
const mtlFailed = new Map();                 // id → time of the last failure (no automatic retry for 10 min)
let mtlWaiting = null;                       // {id, autoplay} while the open chapter is still being translated
const isPending = ch => ch?.kind === 'mtl' && !ch.segments?.length;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A chapter Claude declined to translate is left alone: no automatic retries.
const mtlCanStart = (id, ch) => sync.enabled && ch?.mtl?.configured !== false && ch?.mtl?.status !== 'declined' && !mtlJobs.has(id) && Date.now() - (mtlFailed.get(id) ?? 0) > 600_000;

function mtlTranslate(id, { restart = false, relabel = false } = {}) {
  if (mtlJobs.has(id)) return mtlJobs.get(id);
  const job = (async () => {
    let fails = 0, serverFails = 0;
    for (;;) {
      let r, j;
      try {
        r = await fetch(`${API}/mtl/translate`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-code': sync.code ?? '' }, body: JSON.stringify({ id, restart, relabel }) });
        j = await r.json();
      } catch (e) {                          // network dropped (app sent to the background, etc.)
        if (++fails > 3) throw e;
        await sleep(4000 * fails); continue;
      }
      fails = 0;
      if (j.status === 'busy') { mtlShow(id, j); await sleep((j.retryAfter ?? 15) * 1000); continue; }
      restart = false;
      if (j.status === 'done') { chapterCache.delete(id); mtlShow(id, j); return j; }
      // Server-side hiccups (a failed fetch of the Japanese page, an unusable model reply) get two more tries.
      if (r.status >= 500 && r.status !== 501 && ++serverFails <= 2) { mtlShow(id, { ...j, status: 'running', error: null }); await sleep(8000 * serverFails); continue; }
      if (!r.ok) throw Object.assign(new Error(j.error === 'quota' ? `This month's translation budget is used up ($${j.usedUsd} of $${j.capUsd}).` : j.error || r.statusText), { info: j });
      serverFails = 0;
      mtlShow(id, j);
    }
  })();
  mtlJobs.set(id, job);
  job.then(() => mtlFailed.delete(id), e => { mtlFailed.set(id, Date.now()); mtlShow(id, { status: e.info?.status === 'declined' ? 'declined' : 'error', error: e.message }); })
    .finally(() => mtlJobs.delete(id));
  return job;
}
// Progress for the chapter on screen; a finished translation opens (and plays, if asked to).
function mtlShow(id, j) {
  if (chapter?.id !== id || !isPending(chapter)) return;
  chapter.mtl = { ...chapter.mtl, ...j };
  if (j.status === 'done') { const autoplay = mtlWaiting?.autoplay; openChapter(id, -1, { autoplay }); }
  else renderPending();
}
function openPending(id, autoplay) {
  mtlWaiting = { id, autoplay };
  items = buildItems(chapter);
  reader.load(items, 0);
  elByPos = [];
  renderPending();
  onIndex(0);
  markTocCurrent();
  mtlTranslateGroup(id, chapter);
}
// Translates id and the untranslated chapters after it in reading order, one at a time, stopping at the first
// chapter that is already translated (or has an English translation), declined or failed, or after MTL_GROUP.
// While a group runs, a chapter opened inside it is only waited for, so groups don't overlap.
async function mtlTranslateGroup(id, ch) {
  if (mtlGroupRunning) { if (mtlCanStart(id, ch)) mtlTranslate(id).catch(() => {}); return; }
  mtlGroupRunning = true;
  try {
    for (let k = 0; k < MTL_GROUP && id && isPending(ch); k++) {
      if (mtlCanStart(id, ch)) await mtlTranslate(id);
      else if (mtlJobs.has(id)) await mtlJobs.get(id);
      else break;
      id = nextIdOf(ch);
      ch = id ? await getChapter(id) : null;
    }
  } catch { /* a failed chapter ends the group; it shows its own error when opened */ }
  finally { mtlGroupRunning = false; }
}
function renderPending() {
  const m = chapter.mtl ?? {}, total = m.total ?? 0, done = Math.min(m.done ?? 0, total);
  let msg, retry = false;
  if (!sync.enabled) msg = 'Machine-translated chapters need sync turned on: Settings → Sync between devices.';
  else if (m.configured === false) msg = 'Machine translation isn’t set up on the server yet (it needs a DEEPL_API_KEY secret).';
  else if (m.status === 'declined') msg = m.error ?? 'Claude declined to translate this chapter.';
  else if (m.status === 'error' || m.status === 'quota') { msg = `The translation stopped: ${m.error ?? 'unknown error'}`; retry = true; }
  else if (m.status === 'busy') msg = `Another device is translating this chapter${total ? ` (part ${Math.min(done + 1, total)} of ${total})` : ''}…`;
  else if (m.stage === 'labels') msg = 'Claude is reading the chapter: who says each line, and each character’s pronouns…';
  else if (m.stage === 'check') msg = 'Claude is checking the names and pronouns against the Japanese…';
  else if (m.partsTotal) msg = `Translating part ${Math.min((m.partsDone ?? 0) + 1, m.partsTotal)} of ${m.partsTotal}…`;
  else msg = total ? `Translating part ${Math.min(done + 1, total)} of ${total}…` : 'Starting the translation…';
  $('#reader').innerHTML = `<h1>${esc(chapter.tocTitle || chapter.title)}</h1>
    <div class="mtl-wait">
      <p>No English translation of this chapter exists yet, so it is being machine-translated from the Japanese web novel${m.engine === 'deepl' ? ' by DeepL' : m.engine === 'claude' ? ' by Claude' : ''}, with names and terms from the Witch Cult Translations style guide${m.engine === 'deepl' && m.labels ? '; Claude first reads the Japanese to work out who says each line' : ''}. It's kept once done.</p>
      <div class="meter-bar"><i style="width:${total ? Math.round(done / total * 100) : 0}%"></i></div>
      <p class="note">${esc(msg)}</p>
      ${retry ? '<div class="flex"><button class="btn" id="mtlRetry">Try again</button></div>' : ''}
    </div>${endNav()}`;
  renderHeader();
}
function prefetchNext() {
  const id = nextIdOf(chapter); if (!id) return;
  getChapter(id).then(ch => { if (isPending(ch) && mtlCanStart(id, ch)) mtlTranslateGroup(id, ch); }).catch(() => {});
}
$('#reader').addEventListener('click', e => {
  if (e.target.id === 'mtlRetry') { mtlFailed.delete(chapter.id); chapter.mtl = { ...chapter.mtl, status: 'running', error: null }; renderPending(); mtlTranslate(chapter.id).catch(() => {}); }
  if (e.target.id === 'mtlRelabel') {
    const id = chapter.id, btn = e.target;
    btn.disabled = true;
    toast('Adding speaker labels… you can keep reading', { ms: 3000 });
    mtlFailed.delete(id);
    mtlTranslate(id, { relabel: true })
      .then(j => {
        if (chapter?.id !== id) return;
        if (j.labels?.status === 'done') toast('Speaker labels added', { action: 'Show them', onAction: () => openChapter(id, progress?.chapterId === id ? progress.i : -1), ms: 15000 });
        else { toast(j.error || (j.labels?.reason ? `No speaker labels: ${j.labels.reason}` : 'No speaker labels were added'), { ms: 6000 }); btn.disabled = false; }
      })
      .catch(err => { toast(err.message, { ms: 6000 }); btn.disabled = false; });
  }
  if (e.target.id === 'mtlRedo') {
    if (!confirm('Translate this chapter again? It takes a few minutes and counts against this month’s translation budget; the current translation stays until the new one is done.')) return;
    const id = chapter.id;
    toast('Translating again… you can keep reading', { ms: 3000 });
    mtlTranslate(id, { restart: true })
      .then(() => { if (chapter?.id === id) toast('The new translation is ready', { action: 'Open it', onAction: () => openChapter(id), ms: 15000 }); })
      .catch(err => toast(err.message, { ms: 5000 }));
  }
});

// ---------- chapters sheet ----------
function renderToc() {
  if (!toc) return;
  const arcs = {};
  for (const c of toc.chapters) (arcs[c.side && sideSection() ? 'side' : c.arc] ??= []).push(c);
  const groups = Object.entries(arcs).filter(([a]) => a !== 'side');
  if (arcs.side) groups.push(['side', arcs.side]);
  $('#tocList').innerHTML = groups.map(([a, list]) => `
    <details data-arc="${a}"><summary>${a === 'side' ? 'Side stories' : `Arc ${a}`}<span>${list.length}</span></summary>
    ${list.map(c => { const s = sourceLabel(c); return `<a href="#" data-id="${esc(c.id)}">${esc(c.title)}${c.side ? (sideSection() ? `<small class="src src-side" title="Read after Arc ${c.arc}">After Arc ${c.arc}</small>` : '<small class="src src-side" title="Side story: not part of the main story">Side story</small>') : ''}${s ? `<small class="src src-${s.tone}" title="${esc(s.title)}">${esc(s.label)}</small>` : ''}${offline.has(c.id) ? '<small class="dl" title="Downloaded: works offline">✓ offline</small>' : ''}</a>`; }).join('')}
    </details>`).join('');
  markTocCurrent();
}
// Where a chapter's text comes from, for its badge in the chapter list.
const SOURCES = {
  'docs.google.com': ['Google Docs', 'Fan translation published as a Google Doc (linked from Eminent Translations)'],
  'sites.google.com': ['Moonblue', 'Moonblue Translations (Google Sites)'],
  'eminenttranslations.com': ['Eminent', 'Eminent Translations'],
  'kagurojp.wordpress.com': ['Kaguro', 'Kaguro’s translation (WordPress)'],
  'remonwater.wordpress.com': ['Remonwater', 'Remonwater’s translation (WordPress)'],
  'pandemoniumtranslations.com': ['Pandemonium', 'Pandemonium Translations'],
  'translationchicken.com': ['Translation Chicken', 'Translation Chicken'],
  'chosozo.com': ['Chosozo', 'Chosozo: AI translation of the Japanese web novel'],
};
function sourceLabel(c) {
  if (c.kind === 'mtl') return { label: 'Machine translation', title: 'Machine-translated from the Japanese web novel: no English translation yet', tone: 'mtl' };
  if (c.kind === 'pdf') return { label: 'Witch Cult PDF', title: 'Witch Cult Translations, from their PDF release', tone: 'pdf' };
  if (c.host === 'witchculttranslation.com') return { label: 'Witch Cult', title: 'Witch Cult Translations', tone: 'wct' };
  const [label, title] = SOURCES[c.host] ?? [c.host.replace(/^www\./, '').split('.')[0], c.host];
  return { label, title, tone: 'other' };
}
function markTocCurrent() {
  if (!chapter) return;
  document.querySelectorAll('#tocList a.cur').forEach(a => a.classList.remove('cur'));
  const a = document.querySelector(`#tocList a[data-id="${CSS.escape(chapter.id)}"]`);
  if (a) { a.classList.add('cur'); a.closest('details').open = true; }
}
$('#tocList').addEventListener('click', e => {
  const a = e.target.closest('a[data-id]'); if (!a) return;
  e.preventDefault(); $('#dlgChapters').close(); openChapter(a.dataset.id);
});
$('#tocFilter').addEventListener('input', e => {
  const q = e.target.value.trim().toLowerCase();
  document.querySelectorAll('#tocList details').forEach(d => {
    let any = false;
    d.querySelectorAll('a').forEach(a => { const m = !q || a.textContent.toLowerCase().includes(q); a.hidden = !m; any ||= m; });
    d.hidden = !any; if (q) d.open = any;
  });
});

// ---------- offline downloads ----------
// Chapters → Download: this chapter and the ones after it in reading order, text and (with cloud voices on this
// device) their audio, for reading and listening with no connection. Chapters not translated yet are skipped, so a
// download never starts a machine translation.
let dlRun = null;                            // {cancel, state} while downloading
const fmtMB = b => b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`;
function dlTargets(how) {
  const list = sideSection() ? readingOrder() : toc.chapters;
  const at = Math.max(0, list.findIndex(c => c.id === chapter?.id));
  const rest = list.slice(at);
  // "Rest of these side stories": in their own section that's every side story after this one; after their arcs,
  // the ones placed after this arc.
  if (how === 'arc') return rest.filter(c => list[at].side ? c.side && (sideSection() || c.arc === list[at].arc) : !c.side && c.arc === list[at].arc).map(c => c.id);
  return rest.slice(0, +how).map(c => c.id);
}
async function renderDl() {
  const box = $('#dlBox'); if (!box || !toc) return;
  const audio = cloudOn();
  if (dlRun) {
    const st = dlRun.state ?? {}, c = toc.chapters.find(x => x.id === st.id);
    box.innerHTML = `<div class="dl-row"><span class="dl-msg">Downloading ${Math.min((st.n ?? 0) + 1, st.total ?? 1)} of ${st.total ?? '…'}${c ? `: ${esc(c.title)}` : ''}${st.stage === 'audio' ? ` · audio ${st.k} of ${st.parts}` : ''}</span><button class="small" id="dlStop">Stop</button></div>
      <p class="note">Keep the app open until it finishes.</p>`;
    return;
  }
  const sum = await offline.summary();
  const arc = chapter?.side ? 'Rest of these side stories' : `Rest of Arc ${chapter?.arc ?? ''}`;
  box.innerHTML = `<div class="dl-row">
      <select id="dlHow" aria-label="Chapters to download">${[['5', 'This and next 4 chapters'], ['10', 'This and next 9'], ['20', 'This and next 19'], ['arc', arc]].map(([v, l]) => `<option value="${v}" ${v === (settings.dlHow ?? '5') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <button class="small" id="dlGo">Download</button>
    </div>
    <p class="note">${sum.count ? `${sum.count} chapter${sum.count === 1 ? '' : 's'} downloaded (${fmtMB(sum.bytes)}${sum.audio ? `, ${sum.audio} with cloud voice audio` : ''}). <button class="small" id="dlClear">Remove downloads</button>` : `For reading and listening offline${audio ? ', with the cloud voice audio' : ' with device voices'}. Chapters not translated yet are skipped.`}</p>${window.rzrDesktop ? `<p class="note">Saved as files in ${esc(window.rzrDesktop.folder)}. <button class="small" id="dlFolder">Open folder</button></p>` : ''}`;
}
// A chapter's download finished: its "✓ offline" badge appears in the list right away (rest of the list untouched).
function markTocOffline(id) {
  const a = [...document.querySelectorAll('#tocList a[data-id]')].find(x => x.dataset.id === id);
  if (a && !a.querySelector('.dl')) a.insertAdjacentHTML('beforeend', '<small class="dl" title="Downloaded: works offline">✓ offline</small>');
}
async function startDownload() {
  const how = $('#dlHow').value; settings.dlHow = how; saveSettings();
  const ids = dlTargets(how), withAudio = cloudOn();
  let stop = false;
  dlRun = { cancel: () => { stop = true; }, state: { n: 0, total: ids.length } };
  renderDl();
  let r;
  try {
    if (withAudio) await ensureOwnerId();
    r = await offline.download(ids, {
      api: API, withAudio, cloud, cancelled: () => stop,
      headers: () => (sync.code ? { 'x-sync-code': sync.code } : {}),
      onProgress: st => { dlRun.state = st; if (st.stage === 'saved') markTocOffline(st.id); else renderDl(); },
    });
  } catch (e) { r = { error: e.message }; }
  dlRun = null;
  renderToc(); renderDl();
  if (r.error) return toast(`Download stopped: ${r.error}`, { ms: 6000 });
  const parts = [`${r.done} chapter${r.done === 1 ? '' : 's'} downloaded`];
  if (r.skipped.length) parts.push(`${r.skipped.length} not translated yet, skipped (open ${r.skipped.length === 1 ? 'it' : 'them'} to translate)`);
  if (r.failed.length) parts.push(`${r.failed.length} couldn’t be loaded`);
  if (r.audioError) parts.push(`audio stopped: ${r.audioError}`);
  toast(parts.join('. '), { ms: r.skipped.length || r.failed.length || r.audioError ? 8000 : 3000 });
}
$('#dlgChapters').addEventListener('click', async e => {
  if (e.target.id === 'dlGo' && !dlRun) startDownload();
  if (e.target.id === 'dlFolder') window.rzrDesktop?.openFolder();
  if (e.target.id === 'dlStop') { dlRun?.cancel(); e.target.disabled = true; e.target.textContent = 'Stopping…'; }
  if (e.target.id === 'dlClear' && confirm('Remove all downloaded chapters from this device?')) { await offline.removeAll(); renderToc(); renderDl(); }
});

// ---------- voices sheet ----------
function voiceOptions(sel) {
  return voices.map(v => `<option value="${esc(v.voiceURI)}" ${v.voiceURI === sel ? 'selected' : ''}>${esc(v.name)} · ${esc(v.lang)}</option>`).join('');
}
function castRow(key, label, prof, count, color) {
  return `<div class="row" data-key="${esc(key)}">
    <div class="name" style="color:${color ?? 'inherit'}">${esc(label)}${count ? `<small>${count} lines</small>` : ''}${prof.auto ? '<small>auto</small>' : ''}${key.startsWith('role:') ? '' : aliasNote(key)}</div>
    <button class="small" data-act="test">Test</button>
    <div class="sub">
      <select data-f="voiceURI">${voiceOptions(prof.voiceURI)}</select>
      <label class="mini">Pitch <input type="range" min="0.5" max="2" step="0.05" value="${prof.pitch ?? 1}" data-f="pitch"></label>
      <label class="mini">Speed <input type="range" min="0.6" max="1.6" step="0.05" value="${prof.rate ?? 1}" data-f="rate"></label>
    </div></div>`;
}
function renderCast() {
  const counts = speakerCounts(chapter);
  const here = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  here.forEach(([n]) => castFor(n));
  const others = Object.keys(settings.cast).filter(n => !(n in counts) && canonical(n) === n).sort();
  $('#castPanel').innerHTML = !voices.length
    ? '<p class="note">This browser has no speech voices available.</p>'
    : `<p class="note">${voices.length} English voices found on this device. Characters start with an automatic voice; any change you make sticks.</p>
    <div class="group-title">Roles</div>
    ${castRow('role:narrator', 'Narrator', role('narrator'))}
    ${castRow('role:dialogue', 'Dialogue without a name', role('dialogue'))}
    ${castRow('role:unknown', '“???” and unnamed voices', role('unknown'))}
    <div class="group-title">In this chapter</div>
    ${here.length ? here.map(([n, k]) => castRow(n, n, settings.cast[n], k, speakerColor(n))).join('') : '<p class="note">No named speakers in this chapter (Arcs 1–3 aren\'t speaker-labeled).</p>'}
    ${others.length ? `<details><summary class="group-title" style="cursor:pointer">Other characters (${others.length})</summary>${otherList(others, n => castRow(n, n, settings.cast[n], 0, speakerColor(n)))}</details>` : ''}
    <div class="flex"><button class="small" id="resetCast">Reset all to automatic</button></div>
    <p class="note">Names listed as "also" are other names the text uses for that character; they share its voice. Set them under Cloud voices (they sync).</p>
    <p class="note">On iPhone, better voices are free: Settings → Accessibility → Spoken Content → Voices → English, then download "Enhanced" or "Premium" voices. Restart the app afterward.</p>`;
}
// "Other characters" lists get a search box: matches a name or any of its aliases. The text is kept across re-renders.
let otherQuery = '';
const otherMatch = (n, q) => [n, ...(settings.cloud.cast[n]?.aliases ?? [])].some(a => a.toLowerCase().includes(q));
function otherList(names, row) {
  const q = otherQuery.trim().toLowerCase();
  return `<input type="search" class="other-search" placeholder="Search characters…" value="${esc(otherQuery)}" autocomplete="off" spellcheck="false">
    <div class="others">${names.map(n => otherMatch(n, q) ? row(n) : row(n).replace('<div class="row"', '<div hidden class="row"')).join('')}</div>`;
}
document.addEventListener('input', e => {
  if (!e.target.classList?.contains('other-search')) return;
  otherQuery = e.target.value;
  const q = otherQuery.trim().toLowerCase();
  e.target.nextElementSibling.querySelectorAll(':scope > .row').forEach(r => { r.hidden = !otherMatch(r.dataset.key, q); });
});
function profRef(key) {
  if (key.startsWith('role:')) { const r = key.slice(5); settings.roles[r] ??= { ...role(r) }; return settings.roles[r]; }
  return settings.cast[key];
}
$('#castPanel').addEventListener('input', e => {
  const f = e.target.dataset.f; if (!f) return;
  const row = e.target.closest('.row'); const prof = profRef(row.dataset.key);
  prof[f] = f === 'voiceURI' ? e.target.value : +e.target.value;
  delete prof.auto; saveSettings();
});
$('#castPanel').addEventListener('change', e => { if (e.target.dataset.f) sampleRow(e.target.closest('.row')); });
$('#castPanel').addEventListener('click', e => {
  if (e.target.id === 'resetCast') { settings.cast = {}; settings.roles = { narrator: null, dialogue: null, unknown: null }; saveSettings(); renderCast(); toast('Voices reset'); return; }
  if (e.target.dataset.act === 'test') sampleRow(e.target.closest('.row'));
});
function sampleRow(row) {
  const key = row.dataset.key;
  let item;
  if (key === 'role:narrator') item = items.find(s => s.type === 'narration') ?? { type: 'narration', text: 'The narrator will read this.' };
  else if (key === 'role:dialogue') item = items.find(s => s.type === 'dialogue' && !s.speaker) ?? { type: 'dialogue', speaker: null, text: 'This voice reads unnamed dialogue.' };
  else if (key === 'role:unknown') item = items.find(s => s.type === 'dialogue' && s.speaker && UNKNOWN.test(s.speaker)) ?? { type: 'dialogue', speaker: '???', text: 'Who could I be, I wonder?' };
  else item = items.find(s => s.speaker && canonical(s.speaker) === key) ?? { type: 'dialogue', speaker: key, text: `My name is ${key}.` };
  const text = chunksFor(item)[0] ?? 'Testing.';
  reader.sample(text.slice(0, 200), profileFor(item));
}


// ---------- cloud voices tab ----------
const fmtK = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
function renderMeter() {
  const box = $('#cloudMeter'); if (!box) return;
  if (!cloudUsage) { box.innerHTML = '<p class="note">Usage loads when you open this tab with sync on.</p>'; return; }
  const types = ['wavenet', 'neural2', 'chirp3hd'];
  // The override button only appears once a limit is actually hit (meter full, or the server refused).
  const hit = quotaHit || types.some(t => (cloudUsage.caps?.[t] ?? 0) > 0 && (cloudUsage.used?.[t] ?? 0) >= cloudUsage.caps[t]);
  const override = cloudUsage.override
    ? `<p class="note" style="color:#d77">Limits overridden for ${esc(cloudUsage.month)}: generation continues past the free allowance and Google bills the extra characters. <button class="small" id="cloudOverrideOff">Restore limits</button></p>`
    : hit ? `<p class="note">A free limit has been reached. <button class="small" id="cloudOverrideOn">Override limits</button></p>` : '';
  box.innerHTML = types.map(t => {
    const used = cloudUsage.used?.[t] ?? 0, cap = cloudUsage.caps?.[t] ?? 0, pct = cap ? Math.min(100, used / cap * 100) : 0;
    return `<div class="meter"><span>${TYPE_LABEL[t]}</span><div class="meter-bar"><i style="width:${pct.toFixed(1)}%;${pct > 85 ? 'background:#d77' : ''}"></i></div><span>${fmtK(used)} / ${fmtK(cap)}</span></div>`;
  }).join('') + `<p class="note">Free characters used in ${esc(cloudUsage.month)} (Google's billing month, Pacific time). Generation stops at the limit shown, about 90% of the free tier, and the reader switches to device voices, so this can't create a bill. Roughly 55k characters is one hour of listening. WaveNet and Neural2 voices with the same letter sound identical, so once WaveNet's allowance is used the server switches to the matching Neural2 voice, which roughly doubles the free hours.</p>` + override;
}
function renderCloudStatus() {
  const el = $('#cloudStatus'); if (!el) return;
  if (!cloudStatus) { el.textContent = 'Audio for this chapter is generated when you press play.'; return; }
  const c = cloudStatus.chars ?? {};
  el.textContent = `This chapter: ${cloudStatus.ready} of ${cloudStatus.parts} parts generated · ${Object.entries(c).map(([t, n]) => `${TYPE_LABEL[t] ?? t} ${fmtK(n)}`).join(', ')} characters in total`;
}
function cloudVoiceOptions(sel) {
  const groups = ['wavenet', 'neural2', 'chirp3hd'].map(t => {
    const vs = (cloudVoices ?? []).filter(v => v.type === t);
    return vs.length ? `<optgroup label="${TYPE_LABEL[t]}">${vs.map(v => `<option value="${esc(v.name)}" ${v.name === sel ? 'selected' : ''}>${esc(v.name.replace(/^en-/, ''))} · ${esc(v.gender || '?')}</option>`).join('')}</optgroup>` : '';
  });
  return groups.join('');
}
function cloudRow(key, label, prof, count, color) {
  const type = voiceType(prof.voice), pitchOk = supportsPitch(type);
  const uncast = !key.startsWith('role:') && !settings.cloud.cast[key];
  return `<div class="row" data-key="${esc(key)}">
    <div class="name" style="color:${color ?? 'inherit'}">${esc(label)}${count ? `<small>${count} lines</small>` : ''}<small class="badge t-${type}">${TYPE_LABEL[type] ?? type}</small>${prof.auto ? '<small>auto</small>' : ''}</div>
    <span class="acts">${uncast ? '<button class="small" data-act="cadd">Add to cast</button>' : ''}<button class="small" data-act="ctest">Test</button></span>
    <div class="sub">
      <select data-c="voice">${cloudVoiceOptions(prof.voice)}</select>
      <label class="mini" ${pitchOk ? '' : 'title="Chirp 3: HD voices have no pitch control"'}>Pitch <input type="range" min="-10" max="10" step="1" value="${pitchOk ? prof.pitch ?? 0 : 0}" data-c="pitch" ${pitchOk ? '' : 'disabled'}></label>
      <label class="mini">Speed <input type="range" min="0.7" max="1.4" step="0.05" value="${prof.rate ?? 1}" data-c="rate"></label>
      ${key.startsWith('role:') ? '' : uncast ? '<span class="mini note" style="margin:0">Add to the cast to set other names for this character.</span>' : `<label class="mini aliases">Also called <input type="text" data-alias value="${esc((prof.aliases ?? []).join(', '))}" placeholder="other names in the text, comma-separated" list="speakerNames" autocomplete="off" spellcheck="false"></label>`}
    </div></div>`;
}
const CLOUD_OPEN = { month: true, roles: true, here: true, auto: true, others: false };
const cloudSection = (id, title, body) =>
  `<details data-sec="${id}" ${settings.cloudOpen[id] ?? CLOUD_OPEN[id] ? 'open' : ''}><summary class="group-title" style="cursor:pointer">${title}</summary>${body}</details>`;
async function renderCloud() {
  const panel = $('#cloudPanel');
  if (!sync.enabled) {
    panel.innerHTML = `<p class="note">Cloud voices generate natural-sounding audio once per chapter. It keeps playing with your iPhone locked and is shared between your devices. Generation is tied to your sync code, so turn on sync first: Settings → Sync between devices.</p>`;
    return;
  }
  panel.innerHTML = '<p class="note">Loading cloud voices…</p>';
  try { await ensureOwnerId(); await ensureCloudVoices(); }
  catch (e) {
    panel.innerHTML = `<p class="note" style="color:#d77">${esc(e.message)}</p>${ownerIdValue ? `<p class="note">Owner id for this sync code (copy this into OWNER_NS): <code style="user-select:all">${esc(ownerIdValue)}</code></p>` : ''}`;
    return;
  }
  fetch(`${API}/audio/usage`, { headers: { 'x-sync-code': sync.code } }).then(r => r.json()).then(u => { if (!u.error) { cloudUsage = u; renderMeter(); } }).catch(() => {});
  const counts = speakerCounts(chapter);
  const here = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  here.forEach(([n]) => cloudCastFor(n));
  const inCast = here.filter(([n]) => settings.cloud.cast[n]), autoHere = here.filter(([n]) => !settings.cloud.cast[n]);
  const others = Object.keys(settings.cloud.cast).filter(n => !(n in counts) && canonical(n) === n).sort();
  const names = [...new Set([...speakersIn(chapter), ...Object.keys(settings.cloud.cast)])].sort();
  panel.innerHTML = `
    <div class="field">Read with <span class="seg">
      <label><input type="radio" name="engine" value="device" ${settings.engine !== 'cloud' ? 'checked' : ''}> Device voices</label>
      <label><input type="radio" name="engine" value="cloud" ${settings.engine === 'cloud' ? 'checked' : ''}> Cloud voices</label></span></div>
    ${cloudVoices.provider === 'mock' ? '<p class="note" style="color:#d9a441">Test mode: no Google key is set on the server, so generated audio is silent but correctly timed.</p>' : ''}
    <p class="note" id="cloudStatus"></p>
    ${cloudSection('month', 'This month', '<div id="cloudMeter"></div>')}
    ${cloudSection('roles', 'Roles', cloudRow('role:narrator', 'Narrator', cloudRole('narrator'))
      + cloudRow('role:dialogue', 'Dialogue without a name', cloudRole('dialogue'))
      + cloudRow('role:unknown', '“???” and unnamed voices', cloudRole('unknown')))}
    ${cloudSection('here', `In this chapter (${inCast.length})`, inCast.length ? inCast.map(([n, k]) => cloudRow(n, n, settings.cloud.cast[n], k, speakerColor(n))).join('')
      : `<p class="note">${here.length ? 'No one in this chapter is in the cast yet.' : 'No named speakers in this chapter.'}</p>`)}
    ${autoHere.length ? cloudSection('auto', `Auto-cast in this chapter (${autoHere.length})`, `<p class="note">Not in the cast yet: these voices were picked automatically and are kept on this device only. Changes you make here stay on this device too; add a character to the cast to sync it to your other devices.</p>`
      + autoHere.map(([n, k]) => cloudRow(n, n, settings.cloudAuto[n], k, speakerColor(n))).join('')) : ''}
    ${others.length ? cloudSection('others', `Other characters (${others.length})`, otherList(others, n => cloudRow(n, n, settings.cloud.cast[n], 0, speakerColor(n)))) : ''}
    <datalist id="speakerNames">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
    <p class="note">"Also called" lists other names the text uses for a character (Abel for Vincent, Felis for Ferris). Their lines use this character's voice, so there's one profile to tune. Adding a name that has its own voice merges it here.</p>
    <div class="flex"><a class="small" href="casting.html" style="text-decoration:none;color:inherit">Cast every speaker…</a></div>
    <p class="note" style="margin-top:0">Goes through every speaker label in the series, one at a time: make it another name for a character, or give it a voice by describing it (male or female, accent, pitch, how important).</p>
    <div class="flex"><button class="small" id="cloudPreset">Apply preset cast</button><button class="small" id="cloudReset">Reset cloud cast to automatic</button><button class="small" id="cloudSelftest">Run setup test</button></div>
    <div id="selftestOut"></div>
    <p class="note">The preset cast covers about 140 recurring characters and crowd labels from Arcs 4–10: narrator and most of the cast on WaveNet, a few main characters on Neural2 (pitch keeps them distinct), nobles in British voices, Kararagi speakers in Australian voices, and Subaru, Emilia, Rem, Beatrice and Miles on Chirp 3: HD. Applying it replaces those characters' voices and keeps anyone else you've set. Changing a voice only regenerates chapters where that character speaks. The cloud cast syncs to your other devices.</p>
    <p class="note">Owner id for this sync code: <code style="user-select:all">${esc(ownerIdValue ?? '…')}</code></p>
    <div class="flex"><button class="small" id="cloudRemoveOpen" ${removing ? 'hidden' : ''}>Remove characters from cast…</button></div>
    <div id="cloudRemove"></div>`;
  renderMeter(); renderCloudStatus(); renderRemove();
}
// ---------- removing characters from the cloud cast: pick from a checklist, then confirm ----------
let removing = null;                         // null, or { picked: Set of names, confirm: bool, filter: '' }
function renderRemove() {
  const box = $('#cloudRemove'); if (!box) return;
  if (!removing) { box.innerHTML = ''; return; }
  const cast = settings.cloud.cast, picked = [...removing.picked].filter(n => cast[n]).sort();
  if (removing.confirm) {
    box.innerHTML = `<div class="remove-box">
      <p class="note" style="margin-top:0">Remove ${picked.length} character${picked.length > 1 ? 's' : ''} from the cloud cast? This also removes them on your other devices and can't be undone. Their aliases are freed, and if they speak again they get an automatic voice.</p>
      <p class="note"><b>${esc(picked.join(', '))}</b></p>
      <div class="flex"><button class="small danger" id="cloudRemoveYes">Remove ${picked.length}</button><button class="small" id="cloudRemoveBack">Back</button><button class="small" id="cloudRemoveCancel">Cancel</button></div></div>`;
    return;
  }
  const counts = speakerCounts(chapter), q = removing.filter.trim().toLowerCase();
  const names = Object.keys(cast).sort((a, b) => a.localeCompare(b));
  box.innerHTML = `<div class="remove-box">
    <div class="group-title" style="margin-top:0">Remove characters from cast</div>
    <div class="flex"><input type="text" id="cloudRemoveFilter" placeholder="Filter names…" value="${esc(removing.filter)}" autocomplete="off" spellcheck="false" style="flex:1"><button class="small" id="cloudRemoveNone">Clear selection</button></div>
    <div class="remove-list">${names.map(n => `<label ${q && !n.toLowerCase().includes(q) && !(cast[n].aliases ?? []).some(a => a.toLowerCase().includes(q)) ? 'hidden' : ''}><input type="checkbox" data-remove="${esc(n)}" ${removing.picked.has(n) ? 'checked' : ''}> <span style="color:${speakerColor(n)}">${esc(n)}</span>${counts[n] ? `<small>${counts[n]} lines here</small>` : ''}${cast[n].aliases?.length ? `<small>also ${esc(cast[n].aliases.join(', '))}</small>` : ''}</label>`).join('') || '<p class="note">The cloud cast is empty.</p>'}</div>
    <div class="flex"><button class="small" id="cloudRemoveNext" ${picked.length ? '' : 'disabled'}>Remove selected (${picked.length})…</button><button class="small" id="cloudRemoveCancel">Cancel</button></div></div>`;
}
function removeFromCloudCast(names) {
  const before = speakersIn(chapter).map(n => JSON.stringify(cloudCastFor(n))).join('\n');
  for (const n of names) { delete settings.cloud.cast[n]; delete settings.cloudAuto[n]; }
  aliasesChanged(); saveSettings(); sync.touch('cloud'); cloud.invalidate(); cloudStatus = null;
  const affected = speakersIn(chapter).map(n => JSON.stringify(cloudCastFor(n))).join('\n') !== before;
  if (affected && cloud.playing) cloud.play(cloud.pos);
  if (affected && deviceReader.playing) deviceReader.play(deviceReader.pos);
}
function cloudRef(key) {
  if (key.startsWith('role:')) { const r = key.slice(5); settings.cloud.roles[r] ??= { ...cloudRole(r) }; return settings.cloud.roles[r]; }
  return settings.cloud.cast[key] ?? settings.cloudAuto[key];
}
let cloudEditTimer;
// Edits to an auto-cast character (not in the cast) stay on this device: they regenerate audio but don't sync.
const cloudEdited = synced => { saveSettings(); clearTimeout(cloudEditTimer); cloudEditTimer = setTimeout(() => { if (synced) sync.touch('cloud'); cloud.invalidate(); cloudStatus = null; renderCloudStatus(); }, 600); };
// Alias edits apply right away (no debounce): synced at once, both cast lists redrawn, and if this
// chapter's speakers now map to different profiles, playback restarts at the current line with them.
$('#cloudPanel').addEventListener('change', e => {
  const n = e.target.dataset.remove; if (n == null || !removing) return;
  if (e.target.checked) removing.picked.add(n); else removing.picked.delete(n);
  const next = $('#cloudRemoveNext'); next.disabled = !removing.picked.size; next.textContent = `Remove selected (${removing.picked.size})…`;
});
$('#cloudPanel').addEventListener('input', e => {
  if (e.target.id !== 'cloudRemoveFilter') return;
  removing.filter = e.target.value; const q = removing.filter.trim().toLowerCase();
  document.querySelectorAll('#cloudRemove .remove-list label').forEach(l => { l.hidden = q && !l.textContent.toLowerCase().includes(q); });
});
$('#cloudPanel').addEventListener('toggle', e => {
  const id = e.target.dataset?.sec;
  if (!id || settings.cloudOpen[id] === e.target.open) return;
  settings.cloudOpen[id] = e.target.open; saveSettings();
}, true);                                    // toggle doesn't bubble
$('#cloudPanel').addEventListener('change', e => {
  if (!('alias' in e.target.dataset)) return;
  const key = e.target.closest('.row').dataset.key;
  const before = speakersIn(chapter).map(canonical).join('\n');
  const retired = setAliases(key, parseAliases(e.target.value));
  const affected = speakersIn(chapter).map(canonical).join('\n') !== before;
  clearTimeout(cloudEditTimer); saveSettings(); sync.touch('cloud'); cloud.invalidate(); cloudStatus = null;
  if (affected && deviceReader.playing) deviceReader.play(deviceReader.pos);
  if (affected && cloud.playing) cloud.play(cloud.pos);
  renderCloud(); renderCast();
  if (retired.length) toast(`${retired.join(', ')} now ${retired.length > 1 ? 'use' : 'uses'} ${key}'s voice`);
});
$('#cloudPanel').addEventListener('input', e => {
  const f = e.target.dataset.c; if (!f) return;
  const row = e.target.closest('.row'), prof = cloudRef(row.dataset.key);
  prof[f] = f === 'voice' ? e.target.value : +e.target.value;
  if (f === 'voice' && !supportsPitch(voiceType(prof.voice))) prof.pitch = 0;
  delete prof.auto; cloudEdited(row.dataset.key.startsWith('role:') || !!settings.cloud.cast[row.dataset.key]);
  if (f === 'voice') { const label = row.querySelector('.name').firstChild.textContent; row.outerHTML = cloudRow(row.dataset.key, label, prof, 0, row.querySelector('.name').style.color); cloudTest(row.dataset.key); }
});
// Sliders: test when released. (A voice change rebuilds its row, so it is tested from the input handler.)
$('#cloudPanel').addEventListener('change', e => { const f = e.target.dataset.c; if (f && f !== 'voice') cloudTest(e.target.closest('.row').dataset.key); });
let lastTest = { key: null, at: 0 };
async function cloudTest(key) {
  if (lastTest.key === key && Date.now() - lastTest.at < 300) return;
  lastTest = { key, at: Date.now() };
  const prof = cloudRef(key);
  let item;
  if (key === 'role:narrator') item = items.find(s => s.type === 'narration');
  else if (key === 'role:dialogue') item = items.find(s => s.type === 'dialogue' && !s.speaker);
  else if (key === 'role:unknown') item = items.find(s => s.type === 'dialogue' && s.speaker && UNKNOWN.test(s.speaker));
  else item = items.find(s => s.speaker && canonical(s.speaker) === key);
  const text = (item && chunksFor(item)[0]) || (key.startsWith('role:') ? 'The narrator will read this.' : `My name is ${key}.`);
  deviceReader.pause();                      // pauses device playback and any device test
  try { await cloud.sample(text.slice(0, 200), { voice: prof.voice, pitch: prof.pitch ?? 0, rate: prof.rate ?? 1 }); } // pauses cloud playback and any earlier test
  catch (err) { if (err.info?.error === 'quota') { quotaHit = true; renderMeter(); } toast(err.message, { ms: 4000 }); }
}
$('#cloudPanel').addEventListener('change', async e => {
  if (e.target.name === 'engine') {
    const p = reader.pos; reader.stop();
    settings.engine = e.target.value; fallbackFor = null; saveSettings();
    reader.pos = p;
    toast(settings.engine === 'cloud' ? 'Cloud voices on. Press play to generate this chapter.' : 'Using device voices');
  }
});
$('#cloudPanel').addEventListener('click', async e => {
  if (e.target.id === 'cloudPreset') {
    if (!confirm('Apply the preset cast? This replaces the narrator, dialogue and ??? voices and about 140 characters. Characters not in the preset keep their current voices.')) return;
    const mine = settings.cloud.cast, preset = structuredClone(PRESET_CAST.cast);
    settings.cloud = { roles: structuredClone(PRESET_CAST.roles), cast: { ...mine, ...preset } };
    for (const n of Object.keys(preset)) delete settings.cloudAuto[n];
    for (const [n, p] of Object.entries(preset)) if (p.aliases || mine[n]?.aliases) setAliases(n, [...(p.aliases ?? []), ...(mine[n]?.aliases ?? [])]);
    aliasesChanged(); saveSettings(); sync.touch('cloud'); cloud.invalidate(); renderCloud(); toast('Preset cast applied'); return;
  }
  if (e.target.id === 'cloudOverrideOn' || e.target.id === 'cloudOverrideOff') {
    const on = e.target.id === 'cloudOverrideOn';
    if (on && !confirm(`Override the free limits for the rest of ${cloudUsage?.month ?? 'this month'}? Cloud voices keep generating past the free allowance, and Google bills the extra characters at its normal rates. The limits come back on their own next month.`)) return;
    try {
      const r = await fetch(`${API}/audio/override`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-code': sync.code }, body: JSON.stringify({ on }) }).then(r => r.json());
      if (r.error) throw new Error(r.error);
      cloudUsage = r; if (on) { quotaHit = false; fallbackFor = null; }
      renderMeter(); toast(on ? 'Free limits overridden for this month' : 'Free limits restored');
    } catch (err) { toast(err.message, { ms: 4000 }); }
    return;
  }
  if (e.target.id === 'cloudReset') { removing = null; settings.cloud = structuredClone(DEFAULTS.cloud); settings.cloudAuto = {}; aliasesChanged(); saveSettings(); sync.touch('cloud'); cloud.invalidate(); renderCloud(); toast('Cloud cast reset'); return; }
  if (e.target.id === 'cloudSelftest') {
    const out = $('#selftestOut'); out.innerHTML = '<p class="note">Running… (uses about 300 characters)</p>';
    try {
      const r = await fetch(`${API}/audio/selftest`, { method: 'POST', headers: { 'x-sync-code': sync.code } }).then(r => r.json());
      if (r.error) throw new Error(r.error);
      out.innerHTML = r.results.map(x => `<div class="row"><div class="name">${esc(x.label)}<small>${esc(x.voice ?? '')}</small></div><span class="note" style="margin:0">${x.ok ? `${x.duration}s · ${x.format ? `${x.format.sampleRate / 1000} kHz ${x.format.bitrate / 1000} kbps ${x.format.mono ? 'mono' : 'stereo'}` : ''}` : `<span style="color:#d77">${esc(x.error)}</span>`}</span>${x.ok ? `<div class="sub"><audio controls preload="none" src="data:audio/mpeg;base64,${x.audio}" style="width:100%"></audio></div>` : ''}</div>`).join('')
        + '<p class="note">Listen to the two Neural2 clips: a lower and a higher voice means pitch works. If the Chirp clip with pitch requested sounds the same as the one without (or shows an error), Chirp ignores pitch, as expected.</p>';
    } catch (err) { out.innerHTML = `<p class="note" style="color:#d77">${esc(err.message)}</p>`; }
    return;
  }
  if (e.target.dataset.act === 'ctest') cloudTest(e.target.closest('.row').dataset.key);
  if (e.target.id === 'cloudRemoveOpen') { removing = { picked: new Set(), confirm: false, filter: '' }; e.target.hidden = true; renderRemove(); $('#cloudRemove').scrollIntoView({ block: 'nearest' }); return; }
  if (e.target.id === 'cloudRemoveCancel') { removing = null; $('#cloudRemoveOpen').hidden = false; renderRemove(); return; }
  if (e.target.id === 'cloudRemoveNone') { removing.picked.clear(); renderRemove(); return; }
  if (e.target.id === 'cloudRemoveNext') { removing.confirm = true; renderRemove(); return; }
  if (e.target.id === 'cloudRemoveBack') { removing.confirm = false; renderRemove(); return; }
  if (e.target.id === 'cloudRemoveYes') {
    const names = [...removing.picked].filter(n => settings.cloud.cast[n]);
    removing = null; removeFromCloudCast(names); renderCloud(); renderCast();
    toast(`Removed ${names.length} character${names.length > 1 ? 's' : ''} from the cast`); return;
  }
  if (e.target.dataset.act === 'cadd') { const key = e.target.closest('.row').dataset.key; addToCloudCast(key); renderCloud(); toast(`${key} added to the cast`); }
});

// ---------- pronunciation tab ----------
function renderPron() {
  $('#pronPanel').innerHTML = `
    <p class="note">Words are swapped before they're spoken; the text on screen doesn't change. Spell the replacement the way it should sound. Rules ending in a suffix (like “-sama”) also apply inside names.</p>
    <div class="flex"><input type="text" id="pronTry" placeholder="Try a sentence…" style="flex:1" value="Natsuki Subaru bowed to Emilia-sama and Roswaal."><button class="small" id="pronTryBtn">Speak</button></div>
    <div class="pron-row" style="font-size:12px;color:var(--muted);border:0"><span>Written</span><span>Say it like</span><span></span><span></span><span></span></div>
    ${rules.map((r, k) => `<div class="pron-row ${r.enabled === false ? 'off' : ''}" data-k="${k}">
      <input type="text" data-f="from" value="${esc(r.from)}" aria-label="Written">
      <input type="text" data-f="to" value="${esc(r.to)}" aria-label="Say it like">
      <input type="checkbox" data-f="enabled" ${r.enabled === false ? '' : 'checked'} title="Enabled">
      <button class="small" data-act="say" title="Hear it">▶</button>
      <button class="small" data-act="del" title="Delete">✕</button></div>`).join('')}
    <div class="flex"><button class="small" id="pronAdd">Add word</button><button class="small" id="pronReset">Restore defaults</button></div>`;
}
$('#pronPanel').addEventListener('input', e => {
  const row = e.target.closest('.pron-row[data-k]'); if (!row) return;
  const r = rules[+row.dataset.k], f = e.target.dataset.f;
  r[f] = f === 'enabled' ? e.target.checked : e.target.value;
  row.classList.toggle('off', r.enabled === false);
  saveRules();
});
$('#pronPanel').addEventListener('click', e => {
  const act = e.target.dataset.act, row = e.target.closest('.pron-row[data-k]');
  const narr = profileFor({ type: 'narration' });
  if (act === 'say') reader.sample(applyRules(speakable(rules[+row.dataset.k].from), compiled), narr);
  if (act === 'del') { rules.splice(+row.dataset.k, 1); saveRules(); renderPron(); }
  if (e.target.id === 'pronAdd') { rules.push({ from: '', to: '' }); saveRules(); renderPron(); $('#pronPanel .pron-row:last-of-type input')?.focus(); }
  if (e.target.id === 'pronReset' && confirm('Replace your pronunciation list with the defaults?')) { rules = structuredClone(DEFAULT_RULES); saveRules(); renderPron(); }
  if (e.target.id === 'pronTryBtn') reader.sample(applyRules(speakable($('#pronTry').value), compiled), narr);
});

// ---------- settings sheet ----------
function renderSettings() {
  const s = settings;
  $('#settingsPanel').innerHTML = `
    <div class="field">Reading speed <span><input type="range" min="0.6" max="2.2" step="0.05" value="${s.rate}" data-s="rate"> <b id="rateVal">${s.rate.toFixed(2)}×</b></span></div>
    <div class="field">Device voice speed match <span><input type="range" min="0.7" max="1.3" step="0.05" value="${s.deviceSpeedTrim ?? 1}" data-s="deviceSpeedTrim"> <b id="trimVal">${(s.deviceSpeedTrim ?? 1).toFixed(2)}×</b></span></div>
    <p class="note">Device voices are timed as they read and slowed or sped up to match the cloud voices at the same speed. It settles after a few sentences; use this slider to fine-tune.</p>
    <div class="field">App version <span>${APP_VERSION}</span></div>
    <div class="field">Text size <input type="range" min="15" max="28" step="1" value="${s.fontSize}" data-s="fontSize"></div>
    <div class="field">Theme <select data-s="theme">${['dark', 'sepia', 'light'].map(t => `<option ${s.theme === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <div class="field">Follow along (auto-scroll) <input type="checkbox" data-s="follow" ${s.follow ? 'checked' : ''}></div>
    <div class="field">Continue to next chapter automatically <input type="checkbox" data-s="autoAdvance" ${s.autoAdvance ? 'checked' : ''}></div>
    <div class="field">Side stories <select data-s="sidePlace">${[['arcs', 'After their arcs'], ['section', 'In their own section']].map(([v, l]) => `<option value="${v}" ${s.sidePlace === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    <p class="note">Side stories (IF routes and short stories) either sit after the arc they follow, where Next plays them in turn, or all together in a “Side stories” section at the end of the chapter list, where Next goes straight on through the main story.</p>
    <div class="field">Read chapter titles aloud <input type="checkbox" data-s="announceTitle" ${s.announceTitle ? 'checked' : ''}></div>
    <div class="field">Keep screen awake while reading <input type="checkbox" data-s="wakeLock" ${s.wakeLock ? 'checked' : ''}></div>
    <p class="note">On iPhone, device voices stop when the screen locks. Keeping the screen awake avoids that, or switch to cloud voices (Voices → Cloud voices), which keep playing with the screen locked.</p>
    <div class="field">Keep lock-screen Play working after a pause <input type="checkbox" data-s="lockResume" ${s.lockResume ? 'checked' : ''}></div>
    <p class="note">iPhone Home Screen app with cloud voices: iOS freezes the app shortly after you pause with the phone locked, and Play on the lock screen then does nothing. With this on, silence keeps playing while paused (up to 30 minutes) so Play works; it resumes from the start of the line. Uses a little battery.</p>
    <p class="note">Tap any paragraph to jump there. Keyboard: Space play/pause, ← → line, Shift+← → chapter.</p>
    <div class="group-title">Sync between devices</div>
    <div id="syncBox"></div>
    <div class="group-title">Machine translation</div>
    <div id="mtlBox"></div>`;
  renderSyncBox(); renderMtlBox();
}
async function renderMtlBox() {
  const box = $('#mtlBox'); if (!box) return;
  box.innerHTML = `<p class="note">Chapters marked “Machine translation” in the chapter list have no English translation yet. When you reach one, it's machine-translated from the Japanese web novel (DeepL, with names and terms from the Witch Cult Translations style guide and speaker labels by Claude) and kept for your own devices only: like cloud voices, it needs cloud voice access (the owner's sync code). When a translator publishes the chapter, the reader switches to their translation.${sync.enabled ? '' : ' Turn on sync to use it.'}</p><p class="note" id="mtlUse"></p>`;
  if (!sync.enabled) return;
  try {
    const j = await getJSON(`${API}/mtl/status`, { 'x-sync-code': sync.code });
    const n = j.chapters.filter(c => c.status === 'done').length;
    $('#mtlUse').textContent = j.configured
      ? `This month: $${j.usage.usd.toFixed(2)} of the $${j.capUsd} budget. ${n} chapter${n === 1 ? '' : 's'} translated so far (${j.engine === 'deepl' ? `DeepL${j.labels ? `, speaker labels by ${j.labelModel}` : ', without speaker labels'}` : j.model}).${j.deepl?.limit ? ` DeepL: ${j.deepl.used.toLocaleString()} of ${j.deepl.limit.toLocaleString()} characters this month.` : ''}`
      : 'Not set up on the server yet: it needs a DEEPL_API_KEY secret.';
  } catch (e) { $('#mtlUse').textContent = e.message; }
}
const ago = t => { if (!t) return 'never'; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString(); };
function renderSyncBox() {
  const box = $('#syncBox'); if (!box) return;
  if (!sync.enabled) {
    box.innerHTML = `
      <p class="note">Keeps your place, pronunciation list, and reading preferences the same on your iPhone and PC. Device voices stay per-device; the cloud voice cast syncs.</p>
      <div class="flex"><button class="btn primary" id="syncCreate">Create a sync code</button></div>
      <p class="note">Already set up on another device? Enter its code:</p>
      <div class="flex"><input type="text" id="syncJoinCode" placeholder="XXXX-XXXX-XXXX-XXXX" autocapitalize="characters" autocomplete="off" spellcheck="false" style="flex:1;font-family:ui-monospace,monospace;letter-spacing:.05em"><button class="btn" id="syncJoin">Connect</button></div>`;
    return;
  }
  box.innerHTML = `
    <div class="field">Your sync code <code style="font-size:15px;letter-spacing:.06em;user-select:all">${esc(sync.code)}</code></div>
    <div class="field">Last synced <span>${syncState.error ? `<span style="color:#d77">${esc(syncState.error)}</span>` : ago(sync.lastSync)}</span></div>
    <div class="flex"><button class="btn" id="syncCopy">Copy code</button><button class="btn" id="syncNow">Sync now</button><button class="btn" id="syncOff">Turn off on this device</button></div>
    <p class="note">Enter this same code on your other device. Treat it like a password: anyone with it can see and change your reading position.</p>`;
}
$('#settingsPanel').addEventListener('click', async e => {
  const id = e.target.id;
  if (id === 'syncCreate') { await sync.enable(newCode()); progress && sync.touch('progress'); sync.touch('rules'); sync.touch('prefs'); await sync.flush(); renderSyncBox(); toast('Sync is on'); }
  if (id === 'syncJoin') {
    const c = normalizeCode($('#syncJoinCode').value);
    if (c.replace(/-/g, '').length < 12) return toast('That code looks too short');
    joining = true; joinedTo = null; clearTimeout(saveTimer);
    try { await sync.enable(c, { adopt: true }); } finally { joining = false; }
    renderSyncBox();
    if (sync.error) return toast('Couldn\'t connect: ' + sync.error);
    $('#dlgSettings').close();
    toast(joinedTo ? `Connected. Picked up at ${joinedTo}` : 'Connected');
  }
  if (id === 'syncCopy') { try { await navigator.clipboard.writeText(sync.code); toast('Code copied'); } catch { toast(sync.code); } }
  if (id === 'syncNow') { await sync.flush(); await sync.pull(); renderSyncBox(); toast(sync.error ? sync.error : 'Synced'); }
  if (id === 'syncOff' && confirm('Stop syncing on this device? Your progress here is kept.')) { sync.disable(); renderSyncBox(); }
});
$('#settingsPanel').addEventListener('input', e => {
  const k = e.target.dataset.s; if (!k) return;
  const v = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'range' ? +e.target.value : e.target.value;
  settings[k] = v; saveSettings(); applySettings();
  if (PREF_KEYS.includes(k)) sync.touch('prefs');
  if (k === 'rate') { $('#rateVal').textContent = v.toFixed(2) + '×'; reader.rateChanged(); }
  if (k === 'deviceSpeedTrim') { $('#trimVal').textContent = v.toFixed(2) + '×'; reader.rateChanged(); }
  if (k === 'sidePlace') { renderToc(); if (chapter && !isPending(chapter)) { $('#reader .endnav')?.replaceWith(Object.assign(document.createElement('div'), { innerHTML: endNav() }).firstElementChild); renderHeader(); } }
  if (k === 'announceTitle' && chapter) { const p = reader.pos; items = buildItems(chapter); reader.items = items; reader.pos = p; }
});
function applySettings() {
  document.documentElement.dataset.theme = settings.theme;
  document.documentElement.style.setProperty('--fs', settings.fontSize + 'px');
  document.documentElement.style.setProperty('--spk-l', settings.theme === 'dark' ? '66%' : '38%');
  reader.rate = settings.rate;
  deviceReader.cal = settings.deviceCal2 ??= {};
  deviceReader.trim = settings.deviceSpeedTrim ?? 1;
  deviceReader.onCalib = cal => { settings.deviceCal2 = cal; saveSettings(); };
  $('#btnRate').textContent = settings.rate.toFixed(settings.rate % 0.1 ? 2 : 1) + '×';

  // "Stop at end" only matters when chapters run on into the next one: hidden (and turned off) when they don't.
  $('#btnStopEnd').hidden = !settings.autoAdvance;
  if (!settings.autoAdvance && stopAtEnd) setStopAtEnd(false);
}

// ---------- wake lock ----------
let wakeLock = null;
async function wake(on) {
  try {
    if (on && settings.wakeLock && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not allowed in this context */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (lastNow && following()) scrollToLine(lastNow);
  if (deviceReader.playing) { wake(true); if (!speechSynthesis.speaking) deviceReader.play(deviceReader.pos); }
});

// ---------- controls ----------
function toast(msg, { action, onAction, ms = 1800 } = {}) {
  const t = $('#toast');
  t.innerHTML = esc(msg) + (action ? ` <button class="toast-act">${esc(action)}</button>` : '');
  t.classList.toggle('actionable', !!action);
  if (action) t.querySelector('button').onclick = () => { t.classList.remove('show'); onAction(); };
  t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
$('#btnPlay').onclick = () => {
  if (!reader.supported) return toast('Read-aloud isn\'t supported in this browser');
  if (reader.playing) reader.pause();
  else reader.play(items[reader.pos]?.silent ? reader.pos + 1 : reader.pos);
};
$('#btnBack').onclick = () => reader.step(-1);
$('#btnFwd').onclick = () => reader.step(1);
$('#btnPrevCh').onclick = () => prevIdOf(chapter) && openChapter(prevIdOf(chapter));
$('#btnNextCh').onclick = () => nextIdOf(chapter) && openChapter(nextIdOf(chapter));
$('#btnStopEnd').onclick = () => { setStopAtEnd(!stopAtEnd); toast(stopAtEnd ? 'Will stop at the end of this chapter' : 'Will keep playing'); };
$('#btnRate').onclick = () => {
  const i = RATES.findIndex(r => r >= settings.rate - 0.001);
  settings.rate = RATES[(i + 1) % RATES.length]; saveSettings(); applySettings(); sync.touch('prefs');
  reader.rateChanged();
  toast(`Speed ${settings.rate}×`);
};
$('#reader').addEventListener('click', e => {
  const go = e.target.closest('[data-go]'); if (go) { if (go.dataset.go) openChapter(go.dataset.go, -1, { autoplay: reader.playing }); return; }
  if (e.target.closest('a')) return;
  const el = e.target.closest('[data-p]'); if (!el) return;
  reader.seek(+el.dataset.p);
});
['wheel', 'touchmove'].forEach(ev => addEventListener(ev, () => { userScrolledAt = Date.now(); }, { passive: true }));
addEventListener('keydown', e => {
  if (e.target.closest('input, select, textarea, dialog[open]')) return;
  if (e.code === 'Space') { e.preventDefault(); $('#btnPlay').click(); }
  else if (e.key === 'ArrowRight') e.shiftKey ? $('#btnNextCh').click() : reader.step(1);
  else if (e.key === 'ArrowLeft') e.shiftKey ? $('#btnPrevCh').click() : reader.step(-1);
});
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
  // While paused in the background with the hold on, silence keeps playing (cloud.js hold), so the lock
  // screen may offer Pause; that button then means "resume". Otherwise Pause only ever pauses.
  h('play', () => reader.play()); h('pause', () => cloud.held && !reader.playing ? reader.play() : reader.pause());
  h('nexttrack', () => $('#btnNextCh').click()); h('previoustrack', () => $('#btnPrevCh').click());
  h('seekforward', () => reader.step(1)); h('seekbackward', () => reader.step(-1));
}

// sheets
const openSheet = (id, before) => { before?.(); $(id).showModal(); };
document.querySelectorAll('dialog.sheet').forEach(d => {
  d.querySelector('.close').onclick = () => d.close();
  d.addEventListener('click', e => { if (e.target === d) d.close(); }); // tap backdrop
});
$('#btnChapters').onclick = () => openSheet('#dlgChapters', () => { renderDl(); markTocCurrent(); setTimeout(() => document.querySelector('#tocList a.cur')?.scrollIntoView({ block: 'center' }), 50); });
$('#btnVoices').onclick = () => openSheet('#dlgVoices', () => { renderCast(); renderPron(); renderCloud(); });
$('#btnSettings').onclick = () => openSheet('#dlgSettings', renderSettings);
document.querySelectorAll('.tabs [data-tab]').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tabs [data-tab]').forEach(x => x.setAttribute('aria-selected', x === b));
  document.querySelectorAll('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== b.dataset.tab; });
});

// ---------- ?play: open and start playback (used by the iOS Shortcut) ----------
// Browsers (iOS always) only let audio start from a tap, so start straight away when allowed,
// otherwise cover the page with one big button: a single tap starts playback.
function autoStart() {
  history.replaceState(null, '', location.pathname + location.hash); // a reload shouldn't start again
  let allowed = false;
  try { const ac = new (window.AudioContext || window.webkitAudioContext)(); allowed = ac.state === 'running'; ac.close(); } catch {}
  if (allowed) return reader.play();
  const b = document.createElement('button');
  b.className = 'tap-to-play';
  b.textContent = '▶ Tap to start reading';
  b.style.cssText = 'position:fixed;inset:0;z-index:1000;border:0;font:600 1.4rem system-ui;color:#fff;background:rgba(0,0,0,.6);';
  b.onclick = () => { b.remove(); reader.play(); };
  document.body.append(b);
}

// ---------- boot ----------
(async function boot() {
  settings = { ...structuredClone(DEFAULTS), ...(await store.load('settings', {})) };
  settings.roles = { ...DEFAULTS.roles, ...settings.roles };
  rules = await store.load('rules', null) ?? structuredClone(DEFAULT_RULES);
  compiled = compileRules(rules);
  applySettings();
  // The chapter list saved on this device is used straight away; the server's list replaces it (and is saved) as soon
  // as it arrives, so a new chapter shows up within seconds and a missing connection never leaves the list empty.
  const savedToc = await store.load('toc', null);
  const freshToc = getJSON(`${API}/toc`).then(x => { if (x?.chapters?.length) store.save('toc', x); return x; });
  const [v, t, localProgress] = await Promise.all([
    loadVoices(),
    savedToc?.chapters?.length ? savedToc : freshToc.catch(e => { $('#reader').innerHTML = `<p class="hint">Couldn't load the table of contents: ${esc(e.message)}</p>`; return null; }),
    store.load('progress', null),
  ]);
  if (t === savedToc) freshToc.then(x => {
    if (!x?.chapters?.length || JSON.stringify(x.chapters) === JSON.stringify(toc?.chapters)) return;
    toc = x; renderToc(); if (chapter && !isPending(chapter)) renderHeader();
  }).catch(() => {});
  voices = v; voiceByURI = new Map(voices.map(x => [x.voiceURI, x]));
  toc = t; if (!toc) return;
  await offline.init();
  renderToc();
  progress = localProgress;
  await sync.init(); // may deliver a newer position from another device into pendingRemote
  const fromOther = pendingRemote && (!progress || (pendingRemote.at ?? 0) > (progress.at ?? 0));
  if (fromOther) progress = pendingRemote;
  // An MTL (or Chosozo) chapter missing from the list has been replaced by another translation; openChapter follows it there.
  const startId = progress?.chapterId && (toc.chapters.some(c => c.id === progress.chapterId) || /^(mtl|chosozo)--/.test(progress.chapterId)) ? progress.chapterId : toc.chapters[0].id;
  await openChapter(startId, progress?.i ?? -1);
  if (fromOther && pendingRemote.device && pendingRemote.device !== deviceName()) toast(`Picked up from your ${pendingRemote.device}`);
  else if (progress) toast('Picked up where you left off');
  if (!reader.supported) toast('This browser has no read-aloud support');
  if (new URLSearchParams(location.search).has('play')) autoStart();
  // The desktop program serves the app and downloads itself (desktop/main.js), so no service worker there.
  if (window.rzrDesktop) navigator.serviceWorker?.getRegistrations().then(rs => rs.forEach(r => r.unregister())).catch(() => {});
  else if (!window.API_BASE && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
window.__rzr = { cloud, deviceReader }; // debugging/tests
