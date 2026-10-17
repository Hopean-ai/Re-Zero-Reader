// Speaker casting page (casting.html): every speaker label in the series, one at a time, made an alias of a
// cast profile or given its own voice profile, which is described by traits (voice, speech, pitch, importance)
// rather than picked by voice. The logic is in casting-core.js; the data comes from /api/speakers (pre-gathered
// by scripts/speakers.mjs). Decisions go into the synced cloud cast, so the reader uses them on every device.
//
// Built for slow connections: the index and the lines already seen are kept on this device, lines come in
// small batches for the speakers coming up next, and every decision applies at once and is saved in the
// background (retried until it goes through; ops replayed on a newer server copy instead of overwriting it).

import * as core from './casting-core.js';
import { compileRules, applyRules, speakable, DEFAULT_RULES } from './text.js';

const API = (window.API_BASE || '') + '/api';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hue = name => { let h = 0; for (const ch of name) h = (h * 31 + ch.codePointAt(0)) % 360; return h; };
const color = name => `hsl(${hue(name)} 50% var(--spk-l, 62%))`;   // same colours as the reader
const fmt = n => n.toLocaleString('en-US');
const fmtK = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : fmt(n);
const plural = (n, w) => `${fmt(n)} ${w}${n === 1 ? '' : 's'}`;
const load = (k, d) => { try { const v = localStorage.getItem('rzr:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem('rzr:' + k, JSON.stringify(v)); } catch { /* full or blocked: kept in memory */ } };
const EMPTY = { roles: {}, cast: {} };
const BATCH = 14;                          // speakers per lines request
const MODES = { blank: 'Blank slate', add: 'Adding', review: 'Re-examining' };

let code = null, index = null, catalog = load('castingVoices', null)?.list ?? core.WAVENET, genders = load('castingVoices', null)?.genders ?? {}, readingAt = null;
let S = null;                              // the session, kept on this device (see fresh())
let view = 'start', cur = null, sel = null, problem = null, fatal = false;   // fatal: the code itself is refused
const lines = new Map();                   // speaker → [[chapter, line index, text, narration before?], …]
const asking = new Set();                  // speakers whose lines are on the way

// ---------- session ----------
// work: the cloud cast with this page's decisions applied; baseAt: updatedAt of the server copy it was built
// on; pending: decisions not saved yet; st: the synced `casting` field (mode, order, chapter, skipped,
// re-examined, backup of the cast a blank slate replaced); history: speakers shown, for Back.
const fresh = () => ({ code, work: EMPTY, baseAt: 0, pending: [], st: { skipped: [], reviewed: [] }, stAt: 0, stRev: 0, stSaved: 0, history: [], active: false });
const persist = () => store('casting', S);
const touchSt = fn => { fn(S.st); S.stRev++; };
const dirty = () => S.pending.length > 0 || S.stRev !== S.stSaved;

// ---------- server ----------
async function call(path, { method = 'GET', body, keepalive = false } = {}) {
  const r = await fetch(API + path, {
    method, keepalive,
    headers: { 'x-sync-code': code, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok || j.error) throw Object.assign(new Error(j.error || `${r.status}`), { status: r.status });
  return j;
}

function adoptIndex(raw) {
  if (index?.v === raw.v) return;
  index = core.decodeIndex(raw);
  lines.clear();
  store('castingLines', { v: raw.v, lines: {} });
}
async function refreshIndex() {
  try {
    const raw = await call('/speakers/index');
    if (raw.v !== index?.v) { adoptIndex(raw); store('castingIndex', raw); }
    problem = null;
  } catch (e) {
    if (e.status === 403 || e.status === 404) { problem = e.message; fatal = e.status === 403; }
    else if (!index) problem = 'Can’t reach the reader’s server. Open this page again when you’re online.';
  }
}

// The server's cloud cast and casting progress. Decisions not saved yet are replayed on a newer cast.
function mergeFields(f) {
  if (f.progress?.value?.chapterId) readingAt = f.progress.value.chapterId;
  const at = f.cloud?.updatedAt ?? 0;
  if (at !== S.baseAt) { S.work = core.applyOps(f.cloud?.value ?? EMPTY, S.pending); S.baseAt = at; }
  if ((f.casting?.updatedAt ?? 0) > S.stAt && S.stRev === S.stSaved) {
    S.st = { skipped: [], reviewed: [], ...f.casting.value }; S.stAt = f.casting.updatedAt;
    if (!S.active && S.st.mode) S.active = true;          // continuing a pass started on another device
  }
  persist();
}
async function pullSync() {
  try { mergeFields((await call('/sync')).fields ?? {}); }
  catch (e) { if (e.status === 401) { problem = 'This sync code isn’t valid.'; fatal = true; } }
}

let saving = false, saveTimer = null, retry = 4000, saveError = null;
function changed() { persist(); renderSave(); clearTimeout(saveTimer); saveTimer = setTimeout(flush, 1200); }
async function flush(keepalive = false) {
  clearTimeout(saveTimer);
  if (saving || !dirty()) return;
  saving = true; renderSave();
  try {
    // Read first (not on page close): the cast may have been changed in the reader since this page loaded it.
    if (!keepalive) mergeFields((await call('/sync')).fields ?? {});
    const ops = S.pending.length, rev = S.stRev, now = Math.max(Date.now(), S.baseAt + 1, S.stAt + 1);
    const fields = {};
    if (ops) fields.cloud = { value: S.work, updatedAt: now };
    if (rev !== S.stSaved) fields.casting = { value: S.st, updatedAt: now };
    const sent = Object.fromEntries(Object.entries(fields).map(([f, x]) => [f, JSON.stringify(x.value)]));
    const res = await call('/sync', { method: 'PUT', body: { fields }, keepalive });
    // Saved when the server kept what was sent (it caps updatedAt at its own clock + 1 minute, so a device
    // whose clock is fast gets a different timestamp back; that's still this write).
    const kept = f => res.fields?.[f] && JSON.stringify(res.fields[f].value) === sent[f];
    if (ops && kept('cloud')) { S.baseAt = res.fields.cloud.updatedAt; S.pending.splice(0, ops); }
    if (fields.casting && kept('casting')) { S.stAt = res.fields.casting.updatedAt; S.stSaved = rev; }
    if (res.fields) mergeFields(res.fields);              // a newer copy from elsewhere: replay what's left on it
    saveError = null; retry = 4000;
  } catch (e) {
    saveError = e.status === 413 ? 'The cast is too large to save' : 'Not saved yet: will retry';
    clearTimeout(saveTimer); saveTimer = setTimeout(flush, retry); retry = Math.min(retry * 2, 60000);
  } finally {
    saving = false; persist(); renderSave();
    if (!saveError && dirty()) { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 300); }
  }
}

async function refreshVoices() {
  const kept = load('castingVoices', null);
  if (kept && Date.now() - kept.at < 7 * 86400e3) return;
  try {
    const { voices } = await call('/audio/voices');
    catalog = core.wavenetCatalog(voices);
    genders = Object.fromEntries(voices.filter(v => v.type !== 'wavenet' && v.gender).map(v => [v.name, v.gender.toLowerCase()]));
    store('castingVoices', { at: Date.now(), list: catalog, genders });
  } catch { /* the built-in list stays */ }
}

// Lines for the speaker on screen and the next ones in the queue, in one small request.
async function ensureLines(names) {
  const want = names.filter(n => n && !lines.has(n) && !asking.has(n) && index.byName.has(n)).slice(0, BATCH);
  if (!want.length) return;
  want.forEach(n => asking.add(n));
  const v = index.v;
  try {
    const ids = want.map(n => index.byName.get(n).id).sort((a, b) => a - b);
    const res = await call(`/speakers/lines?v=${v}&shard=${index.shard}&ids=${ids.join(',')}`);
    if (index.v !== v) return;
    for (const [id, l] of Object.entries(res.lines)) lines.set(index.speakers[+id].name, l);
    store('castingLines', { v, lines: Object.fromEntries(lines) });
  } catch (e) {
    if (e.status === 409) { await refreshIndex(); render(); }
  } finally {
    want.forEach(n => asking.delete(n));
    if (view === 'card' && want.includes(cur)) renderLines();
  }
}

// ---------- queue ----------
const fromIdx = () => index.chapterIdx.get(S.st.from) ?? 0;
const queue = () => core.buildQueue(index, { ...S.st, from: fromIdx() }, S.work.cast);
function nextCard() {
  const q = queue();
  cur = q.list[0]?.name ?? null;
  sel = null;
  view = cur ? 'card' : 'done';
}
function leave() {
  if (cur && S.history.at(-1) !== cur) S.history.push(cur);
  if (S.history.length > 300) S.history.splice(0, S.history.length - 300);
  nextCard(); render();
  $('#cwScroll').scrollTop = 0;
}
// A decision on the speaker on screen: apply it (op null = keep as is), then the next speaker.
function decide(op) {
  if (op) { S.pending.push(op); S.work = core.applyOp(S.work, op); }
  const name = cur;
  touchSt(st => {
    st.skipped = (st.skipped ?? []).filter(n => n !== name);
    if (st.mode === 'review' && !st.reviewed.includes(name)) st.reviewed.push(name);
  });
  changed(); leave();
}
// Skip leaves a speaker for later. One that's already assigned (reached with Back) just stays as it is,
// except when re-examining, where skipping means "not looked at yet".
function skip() {
  const name = cur;
  if (S.st.mode !== 'review' && core.owners(S.work.cast).has(name)) return leave();
  touchSt(st => { if (!st.skipped.includes(name)) st.skipped.push(name); });
  changed(); leave();
}
// Skipped speakers still waiting (outside re-examining, one assigned since doesn't count).
function skippedCount() {
  const own = S.st.mode === 'review' ? null : core.owners(S.work.cast);
  return (S.st.skipped ?? []).filter(n => index.byName.has(n) && !own?.has(n)).length;
}
function back() {
  const name = S.history.pop();
  if (!name) return;
  cur = name; sel = null; view = 'card'; persist(); render();
  $('#cwScroll').scrollTop = 0;
}

// ---------- rendering ----------
function render() {
  $('#cwHome').hidden = view === 'start' || !index;
  const blocked = problem && (fatal || !index);
  $('#cwProg').hidden = !index || !S || blocked;
  $('#cwActions').hidden = view !== 'card' || blocked;
  if (blocked) return renderProblem();
  if (!index) { $('#cwMain').innerHTML = '<p class="note">Loading the speaker list…</p>'; return; }
  renderProgress();
  if (view === 'card' && cur && index.byName.has(cur)) renderCard();
  else if (view === 'done') renderDone();
  else { view = 'start'; renderStart(); }
  renderSub();
}
function renderProblem() {
  $('#cwSub').textContent = 'Can’t start';
  $('#cwMain').innerHTML = `<h1 class="cw-h1">Cast every speaker</h1><p class="note cw-warn">${esc(problem)}</p>
    <div class="flex"><button class="btn" id="cwRetry">Try again</button>${load('castingCode', null) ? '<button class="btn" id="cwForget">Use another sync code</button>' : ''}</div>`;
}
function renderSub() {
  const order = { chars: 'most dialogue', after: 'most dialogue from', chrono: 'in order from' }[S.st.order];
  const ch = index.chapters[fromIdx()];
  $('#cwSub').textContent = view === 'start' ? 'Choose how to start'
    : `${MODES[S.st.mode] ?? ''} · ${order}${S.st.order !== 'chars' && ch ? ` Arc ${ch[1]}` : ''}`;
}
function renderProgress() {
  const { assigned, total } = core.progress(index, S.work.cast);
  const pct = total ? assigned / total * 100 : 0;
  $('#cwBar i').style.width = pct.toFixed(1) + '%';
  $('#cwBar').setAttribute('aria-valuenow', assigned); $('#cwBar').setAttribute('aria-valuemax', total);
  const skipped = skippedCount();
  const left = view !== 'start' && S.st.mode ? queue().list.length : null;
  $('#cwCount').textContent = `${fmt(assigned)} of ${fmt(total)} assigned${skipped ? ` · ${fmt(skipped)} skipped` : ''}${left != null ? ` · ${fmt(left)} left` : ''}`;
  renderSave();
}
function renderSave() {
  const el = $('#cwSave'); if (!el || !S) return;
  el.textContent = saving ? 'Saving…' : saveError ? saveError : dirty() ? 'Saving soon…' : S.baseAt ? 'Saved' : '';
  el.classList.toggle('cw-warn', !!saveError);
}

const chapterLabel = c => { const ch = index.chapters[c]; return ch ? `Arc ${ch[1]} · ${ch[2]}` : ''; };
function chapterOptions(selected) {
  const arcs = new Map();
  index.chapters.forEach(([id, arc, title], k) => { if (!arcs.has(arc)) arcs.set(arc, []); arcs.get(arc).push(`<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(title)}${index.pending.includes(k) ? ' (not translated yet)' : ''}</option>`); });
  return [...arcs].map(([arc, opts]) => `<optgroup label="Arc ${esc(arc)}">${opts.join('')}</optgroup>`).join('');
}

function renderStart() {
  const cast = S.work.cast, { assigned, total } = core.progress(index, cast);
  const profiles = Object.keys(cast).length, skipped = skippedCount();
  const from = S.st.from ?? readingAt ?? index.chapters[index.speakers[0]?.apps[0]?.[0] ?? 0]?.[0];
  const q = S.active && S.st.mode ? queue() : null;
  const roleLines = Object.values(index.roleLabels ?? {}).reduce((a, b) => a + b, 0);
  const mode = S.st.mode ?? 'add', order = S.st.order ?? 'chars';
  const opt = (name, value, cur, title, sub) => `<label class="cw-opt"><input type="radio" name="${name}" value="${value}" ${value === cur ? 'checked' : ''}><span><b>${title}</b><small>${sub}</small></span></label>`;
  $('#cwMain').innerHTML = `
    <h1 class="cw-h1">Cast every speaker</h1>
    <p class="note">${fmt(total)} speaker labels in the series. Your cloud cast (${plural(profiles, 'profile')}) covers ${fmt(assigned)} of them.</p>
    ${q ? `<div class="cw-resume"><div><b>${MODES[S.st.mode]}</b> · ${q.list.length ? `${plural(q.list.length, 'speaker')} left` : 'nothing left in this pass'}</div>
      <button class="btn primary" id="cwResume">${q.list.length ? 'Continue' : 'See what’s left'}</button></div>` : ''}
    <div class="group-title">Start from</div>
    ${opt('mode', 'blank', mode, 'A blank slate', `Start an empty cast and build it speaker by speaker. It replaces your cloud cast as you go; the current one is kept so you can restore it.`)}
    ${opt('mode', 'add', mode, 'My cast, adding to it', `Only the ${plural(total - assigned, 'speaker')} your cloud cast doesn’t cover yet.`)}
    ${opt('mode', 'review', mode, 'My cast, re-examining it', `Every speaker, showing how each one is cast now: keep it, change it, or unassign it.`)}
    <div class="group-title">Order</div>
    ${opt('order', 'chars', order, 'Most dialogue first', 'Who says the most across the whole series (characters spoken).')}
    ${opt('order', 'after', order, 'Most dialogue from a chapter on', 'Counting only what they say from the chapter below onward.')}
    ${opt('order', 'chrono', order, 'In order of appearance from a chapter on', 'As you’d meet them reading on from the chapter below.')}
    <label class="cw-field" id="cwFromRow" ${order === 'chars' ? 'hidden' : ''}><span>Chapter</span><select id="cwFrom">${chapterOptions(from)}</select></label>
    ${skipped ? `<label class="cw-check"><input type="checkbox" id="cwIncSkipped"> Include the ${plural(skipped, 'speaker')} you skipped</label>` : ''}
    <button class="btn primary cw-start" id="cwStart">${S.active ? 'Start over with these choices' : 'Start'}</button>
    ${S.st.backup ? `<div class="cw-resume"><div>Cast from before the blank slate: ${plural(Object.keys(S.st.backup.value?.cast ?? {}).length, 'profile')}</div><button class="btn" id="cwRestore">Restore it</button></div>` : ''}
    <p class="note">Labels like “???” and “Voice” (${fmt(roleLines)} lines) use the reader’s “???” voice and aren’t listed. Arcs 1–2, most of Arc 3 and five Arc 6 chapters have no speaker labels in their translations; their dialogue uses the “dialogue without a name” voice.
    ${index.pending.length ? `${plural(index.pending.length, 'machine-translated chapter')} ${index.pending.length === 1 ? 'isn’t' : 'aren’t'} translated yet; their speakers appear after the next data refresh.` : ''}
    Speaker list gathered ${esc(new Date(index.generatedAt).toLocaleDateString(undefined, { dateStyle: 'medium' }))}.</p>`;
}

function renderDone() {
  const q = queue(), skipped = skippedCount();
  const { assigned, total } = core.progress(index, S.work.cast);
  $('#cwMain').innerHTML = `
    <h1 class="cw-h1">${assigned === total ? 'Everyone is cast' : 'Nothing left in this pass'}</h1>
    <p class="note">${fmt(assigned)} of ${fmt(total)} speaker labels are assigned${skipped ? `, ${plural(skipped, 'speaker')} skipped` : ''}.
    ${q.before ? `${plural(q.before, 'more speaker')} ${q.before === 1 ? 'speaks' : 'speak'} only before ${esc(chapterLabel(fromIdx()))}.` : ''}</p>
    <div class="cw-stack">
      ${q.before ? '<button class="btn primary" id="cwRest">Go on with them (most dialogue first)</button>' : ''}
      ${skipped ? `<button class="btn" id="cwRevisit">Go through the ${plural(skipped, 'skipped speaker')}</button>` : ''}
      ${S.history.length ? '<button class="btn" id="cwDoneBack">‹ Back to the last speaker</button>' : ''}
      <button class="btn" id="cwToStart">Start screen</button>
      <a class="btn" href="./">Back to the reader</a>
    </div>`;
}

// ---------- the speaker card ----------
function initialSel(sp) {
  const cast = S.work.cast, owner = core.owners(cast).get(sp.name), prof = owner === sp.name ? cast[sp.name] : null;
  const sug = core.suggestAliases(sp.name, cast, index.speakers.slice(0, sp.id).map(s => s.name));
  const g = core.guessTraits(sp.name, { profile: prof, lines: sp.lines, catalog, genders });
  let tab = 'profile', aliasTo = null;
  if (owner && owner !== sp.name) { tab = 'alias'; aliasTo = owner; }
  else if (!owner && sug[0]?.score >= 75 && sug[0].cast) { tab = 'alias'; aliasTo = sug[0].to; }
  return { name: sp.name, owner, tab, traits: g.traits, guessed: new Set(g.guessed), profileName: sp.name, rename: false, aliasTo, search: '', sug, more: false, touched: false };
}

// What Save would do: {keep} | {alias: profile} | {profile: {...}, name}
function plan() {
  const cast = S.work.cast, own = core.owners(cast);
  if (sel.tab === 'alias') {
    if (!sel.aliasTo) return { none: true };
    return sel.aliasTo === sel.owner ? { keep: true, alias: sel.aliasTo } : { alias: sel.aliasTo };
  }
  const name = sel.profileName.trim() || cur;
  if (name !== cur && own.has(name)) return { alias: own.get(name), via: name };
  if (name === cur && sel.owner === cur && !sel.touched) return { keep: true, profile: cast[cur], name };
  return { profile: { ...core.pickVoice(sel.traits, name, cast, S.work.roles, catalog), traits: { ...sel.traits } }, name };
}
const aliasCreate = to => S.work.cast[to] ? undefined : core.genericCreate(to, S.work.cast, S.work.roles, catalog);

function stateLine(sp) {
  const cast = S.work.cast, owner = core.owners(cast).get(sp.name);
  if (owner && owner !== sp.name) return `<span class="cw-state on">Alias of <b style="color:${color(owner)}">${esc(core.visibleLabel(owner))}</b></span>`;
  if (owner) {
    const p = cast[owner], also = p.aliases?.length ? `<div class="cw-meta">Also voices ${esc(p.aliases.map(core.visibleLabel).join(', '))}</div>` : '';
    return `<span class="cw-state on">Own voice · ${esc(core.describeProfile(p))}${p.traits ? ` · ${esc(core.traitText(p.traits))}` : ' · set by hand'}</span>${also}`;
  }
  return `<span class="cw-state">${S.st.skipped?.includes(sp.name) ? 'Skipped earlier' : 'Not cast yet'}</span>`;
}

function renderCard() {
  const sp = index.byName.get(cur);
  if (!sel || sel.name !== cur) sel = initialSel(sp);
  const from = fromIdx(), a = S.st.order !== 'chars' ? core.after(sp, from) : null;
  const first = sp.apps[0]?.[0];
  $('#cwMain').innerHTML = `
    <article class="cw-card" style="--c:${color(sp.name)}">
      <h1 class="cw-name">${esc(core.visibleLabel(sp.name))}</h1>
      <div class="cw-meta">${plural(sp.lines, 'line')} · ${fmtK(sp.chars)} characters · ${plural(sp.apps.length, 'chapter')}</div>
      <div class="cw-meta">First: ${esc(chapterLabel(first))}</div>
      ${a ? `<div class="cw-meta">From ${esc(chapterLabel(from))} on: ${plural(a.lines, 'line')}, ${fmtK(a.chars)} characters</div>` : ''}
      <div class="cw-stateline">${stateLine(sp)}${sel.owner ? ' <button class="linkish" id="cwClear">Unassign</button>' : ''}</div>
      <div class="cw-lines" id="cwLines"></div>
      <div class="tabs cw-tabs" role="tablist">
        <button role="tab" data-tab="profile" aria-selected="${sel.tab === 'profile'}">Voice profile</button>
        <button role="tab" data-tab="alias" aria-selected="${sel.tab === 'alias'}">Alias of…</button>
      </div>
      <section class="cw-panel" id="cwPanel"></section>
    </article>`;
  renderLines(); renderPanel();
  // One request per batch: only when this speaker or one of the next few has no lines yet.
  const q = queue().list, at = q.findIndex(s => s.name === cur);
  const ahead = [cur, ...q.slice(at + 1, at + BATCH).map(s => s.name)];
  if (ahead.slice(0, 5).some(n => !lines.has(n))) ensureLines(ahead);
}

function renderLines() {
  const box = $('#cwLines'); if (!box) return;
  const l = lines.get(cur);
  if (!l) { box.innerHTML = `<p class="note">${asking.has(cur) || navigator.onLine !== false ? 'Loading lines…' : 'Lines load when you’re back online.'}</p>`; return; }
  const shown = sel.more ? l : l.slice(0, 3);
  box.innerHTML = shown.map(([c, , text, ctx]) => `<figure class="cw-line"><figcaption>${esc(chapterLabel(c))}</figcaption>${ctx ? `<p class="ctx">${esc(ctx)}</p>` : ''}<p class="say">${esc(text)}</p></figure>`).join('')
    + (l.length > 3 ? `<button class="linkish" id="cwMore">${sel.more ? 'Fewer lines' : `${l.length - 3} more line${l.length - 3 > 1 ? 's' : ''}`}</button>` : '');
}

function chip(group, value, label, on, guessed) {
  return `<button class="chip" data-g="${group}" data-v="${esc(value)}" aria-pressed="${on}">${esc(label)}${on && guessed ? '<i class="guess">guess</i>' : ''}</button>`;
}
function renderPanel() {
  const box = $('#cwPanel'); if (!box) return;
  document.querySelectorAll('.cw-tabs [role=tab]').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === sel.tab));
  const p = plan();
  if (sel.tab === 'profile') {
    const qs = Object.entries(core.TRAITS).map(([k, d]) => `<div class="cw-q"><span>${d.label}</span><div class="cw-chips">${d.options.map(([v, l]) => chip(k, v, l, sel.traits[k] === v, sel.guessed.has(k))).join('')}</div></div>`).join('');
    const target = p.alias ? `<p class="note">${esc(p.via)} ${p.via === p.alias ? 'already has a voice profile' : `is an alias of ${esc(p.alias)}`}: this label becomes an alias of ${esc(p.alias)}.</p>` : '';
    const will = p.keep ? `Keeps its voice: ${esc(core.describeProfile(p.profile))}${sel.guessed.size ? ' (tap a choice to recast it from these traits)' : ''}`
      : p.profile ? `Will use ${esc(core.describeProfile(p.profile))}` : '';
    box.innerHTML = `${qs}
      <div class="cw-rename">${sel.rename || sel.profileName !== cur
        ? `<label class="cw-field"><span>Profile name</span><input type="text" id="cwName" value="${esc(sel.profileName)}" list="cwNames" autocomplete="off" spellcheck="false"></label>
           <p class="note">Name the character, and “${esc(core.visibleLabel(cur))}” becomes one of its other names (like Abel for Vincent).</p>`
        : '<button class="linkish" id="cwRename">It’s a character with another name…</button>'}</div>
      ${target}
      <div class="cw-will"><span>${will}</span>${p.profile || p.alias ? '<button class="small" id="cwHear">▶ Hear it</button>' : ''}</div>
      <datalist id="cwNames">${Object.keys(S.work.cast).map(n => `<option value="${esc(n)}">`).join('')}</datalist>`;
  } else {
    const cast = S.work.cast;
    const sug = sel.sug.filter(s => !Object.values(core.GENERIC).includes(s.to));
    const gen = Object.values(core.GENERIC);
    const why = Object.fromEntries(sel.sug.map(s => [s.to, s.why]));
    const pick = (to, label, note, isCast) => `<button class="chip ${isCast ? '' : 'new'}" data-alias="${esc(to)}" data-cast="${isCast ? 1 : 0}" aria-pressed="${sel.aliasTo === to}">${esc(core.visibleLabel(label))}${note ? `<small>${esc(note)}</small>` : ''}</button>`;
    const moving = sel.owner === cur && cast[cur]?.aliases?.length && sel.aliasTo ? `<p class="note">Its other names (${esc(cast[cur].aliases.join(', '))}) move to ${esc(sel.aliasTo)} too.</p>` : '';
    box.innerHTML = `
      ${sug.length ? `<div class="cw-sub">Likely</div><div class="cw-chips">${sug.map(s => pick(s.to, s.to, s.cast ? s.why : 'not cast yet', s.cast)).join('')}</div>` : ''}
      <div class="cw-sub">Unnamed and groups</div>
      <div class="cw-chips">${gen.map(g => pick(g, core.GENERIC_SHORT[g], cast[g] ? why[g] ?? '' : 'new', true)).join('')}</div>
      <input type="search" id="cwSearch" placeholder="Search the cast and every speaker…" value="${esc(sel.search)}" autocomplete="off" spellcheck="false">
      <div class="cw-results" id="cwResults"></div>
      ${moving}
      <div class="cw-will"><span>${p.alias ? `${p.keep ? 'Stays' : 'Becomes'} an alias of <b style="color:${color(p.alias)}">${esc(core.visibleLabel(p.alias))}</b>${cast[p.alias] ? ` (${esc(core.describeProfile(cast[p.alias]))})` : ' (new profile)'}` : 'Pick who this is.'}</span>${p.alias ? '<button class="small" id="cwHear">▶ Hear it</button>' : ''}</div>`;
    renderResults();
  }
  renderNext();
}

// Search over the cast's profiles (matching their other names too) and every speaker label.
function renderResults() {
  const box = $('#cwResults'); if (!box) return;
  const q = core.norm(sel.search ?? '');
  if (!q) { box.innerHTML = ''; return; }
  const cast = S.work.cast, own = core.owners(cast), seen = new Set(), out = [];
  for (const n of [...Object.keys(cast), ...Object.values(core.GENERIC)]) {
    if (seen.has(n) || n === cur) continue;
    const hit = [n, ...(cast[n]?.aliases ?? [])].find(x => core.norm(x).includes(q));
    if (hit) { seen.add(n); out.push({ to: n, note: hit !== n ? `also “${hit}”` : cast[n] ? core.describeProfile(cast[n]) : 'new', cast: true }); }
  }
  for (const s of index.speakers) {
    if (out.length >= 30) break;
    if (own.has(s.name) || s.name === cur || seen.has(s.name) || !core.norm(s.name).includes(q)) continue;
    seen.add(s.name); out.push({ to: s.name, note: `not cast yet · ${plural(s.lines, 'line')}`, cast: false });
  }
  box.innerHTML = out.length ? out.slice(0, 30).map(r => `<button class="cw-result" data-alias="${esc(r.to)}" data-cast="${r.cast ? 1 : 0}" aria-pressed="${sel.aliasTo === r.to}"><span style="color:${color(r.to)}">${esc(core.visibleLabel(r.to))}</span><small>${esc(r.note)}</small></button>`).join('')
    : '<p class="note">No one by that name. To give this speaker a new character name, use Voice profile → “It’s a character with another name…”.</p>';
}

function renderNext() {
  const p = plan(), btn = $('#cwNext');
  btn.disabled = !!p.none;
  btn.textContent = p.none ? 'Pick who this is' : p.keep ? 'Keep & next' : p.alias ? 'Alias & next' : 'Save & next';
  $('#cwBack').disabled = !S.history.length;
}

function save() {
  const p = plan();
  if (p.none) return;
  if (p.keep) return decide(null);
  if (p.alias) return decide({ t: 'alias', name: cur, to: p.alias, ...(aliasCreate(p.alias) ? { create: aliasCreate(p.alias) } : {}) });
  decide({ t: 'profile', name: p.name, profile: p.profile, ...(p.name !== cur ? { label: cur } : {}) });
}

// ▶ Hear it: the first line (or the name) in the voice Save would give this speaker. Counts toward the month's
// free characters like the reader's Test button.
let rules = null, audio = null;
async function hear(btn) {
  const p = plan(), cast = S.work.cast;
  const prof = p.profile ?? cast[p.alias] ?? (p.alias ? core.genericCreate(p.alias, cast, S.work.roles, catalog) : null);
  if (!prof) return;
  rules ??= compileRules(load('rules', DEFAULT_RULES));
  const raw = lines.get(cur)?.map(l => l[2]).find(t => speakable(t).length > 12) ?? cur;
  const text = applyRules(speakable(raw), rules).slice(0, 200);
  btn.disabled = true; btn.textContent = '…';
  try {
    const r = await fetch(API + '/audio/sample', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sync-code': code }, body: JSON.stringify({ voice: prof.voice, pitch: prof.pitch ?? 0, rate: prof.rate ?? 1, text }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error === 'quota' ? 'This month’s free characters for that voice are used up' : j.error || r.statusText); }
    audio?.pause();
    audio = new Audio(URL.createObjectURL(await r.blob()));
    await audio.play();
  } catch (e) { toast(e.message || 'Couldn’t play the sample'); }
  finally { btn.disabled = false; btn.textContent = '▶ Hear it'; }
}

function toast(msg, ms = 2400) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------- starting ----------
function start() {
  const val = n => document.querySelector(`input[name=${n}]:checked`)?.value;
  const mode = val('mode'), order = val('order'), from = $('#cwFrom')?.value ?? S.st.from;
  const inc = $('#cwIncSkipped')?.checked;
  let backup = S.st.backup ?? null;
  if (mode === 'blank') {
    const n = Object.keys(S.work.cast).length;
    if (n && !confirm(`Start from a blank slate?\n\nYour cloud cast (${plural(n, 'profile')}) is replaced by an empty one now, on all your devices, and fills up as you cast each speaker. It’s kept as a backup: Start screen → Restore it.`)) return;
    if (n) backup = { at: S.baseAt, value: S.work };
    S.pending.push({ t: 'reset' }); S.work = core.applyOp(S.work, { t: 'reset' });
  }
  touchSt(st => Object.assign(st, { mode, order, from, skipped: inc ? [] : st.skipped ?? [], reviewed: [], startedAt: Date.now(), backup }));
  S.history = []; S.active = true;
  changed(); nextCard(); render();
}
function restore() {
  const b = S.st.backup; if (!b) return;
  if (!confirm(`Put back the cast from before the blank slate (${plural(Object.keys(b.value.cast ?? {}).length, 'profile')})? What you cast since is replaced.`)) return;
  S.pending.push({ t: 'replace', value: b.value }); S.work = core.applyOp(S.work, { t: 'replace', value: b.value });
  touchSt(st => { st.backup = null; });
  changed(); render(); toast('Cast restored');
}
function clearCur() {
  const p = S.work.cast[cur];
  if (p?.aliases?.length && !confirm(`Unassign ${cur}? Its other names (${p.aliases.join(', ')}) are unassigned too.`)) return;
  S.pending.push({ t: 'clear', name: cur }); S.work = core.applyOp(S.work, { t: 'clear', name: cur });
  sel = null; changed(); render();
}

// ---------- events ----------
document.addEventListener('click', e => {
  const t = e.target.closest('button, a'); if (!t) return;
  const id = t.id;
  if (id === 'cwNext') return save();
  if (id === 'cwSkip') return skip();
  if (id === 'cwBack' || id === 'cwDoneBack') return back();
  if (id === 'cwHome' || id === 'cwToStart') { view = 'start'; render(); return; }
  if (id === 'cwStart') return start();
  if (id === 'cwResume') { nextCard(); render(); return; }
  if (id === 'cwRestore') return restore();
  if (id === 'cwRetry') { problem = null; fatal = false; render(); boot(); return; }
  if (id === 'cwForget') { store('castingCode', null); location.reload(); return; }
  if (id === 'cwConnect') return connect();
  if (id === 'cwRest') { touchSt(st => { st.order = 'chars'; }); changed(); nextCard(); render(); return; }
  if (id === 'cwRevisit') { touchSt(st => { st.skipped = []; }); changed(); nextCard(); render(); return; }
  if (id === 'cwClear') return clearCur();
  if (id === 'cwMore') { sel.more = !sel.more; renderLines(); return; }
  if (id === 'cwRename') { sel.rename = true; renderPanel(); $('#cwName')?.focus(); return; }
  if (id === 'cwHear') return hear(t);
  if (t.dataset.tab) { sel.tab = t.dataset.tab; renderPanel(); return; }
  if (t.dataset.g) {
    sel.traits[t.dataset.g] = t.dataset.v; sel.guessed.delete(t.dataset.g); sel.touched = true; renderPanel(); return;
  }
  if (t.dataset.alias != null) {
    const to = t.dataset.alias;
    if (t.dataset.cast === '1') { sel.aliasTo = sel.aliasTo === to && to !== sel.owner ? null : to; renderPanel(); return; }
    // A speaker without a profile: cast it as a new character, with this label as one of its names.
    sel.tab = 'profile'; sel.profileName = to; sel.rename = true; sel.touched = true;
    const g = core.guessTraits(to, { lines: index.byName.get(to)?.lines ?? 0, catalog, genders });
    sel.traits = g.traits; sel.guessed = new Set(g.guessed);
    renderPanel(); return;
  }
});
document.addEventListener('change', e => {
  if (e.target.name === 'order') $('#cwFromRow').hidden = e.target.value === 'chars';
});
document.addEventListener('input', e => {
  if (e.target.id === 'cwSearch') { sel.search = e.target.value; renderResults(); }
  if (e.target.id === 'cwName') {
    sel.profileName = e.target.value; sel.touched = true;
    const p = plan(), el = $('.cw-will span');
    if (el) el.textContent = p.alias ? `Becomes an alias of ${p.alias}` : p.profile ? `Will use ${core.describeProfile(p.profile)}` : '';
    renderNext();
  }
});
document.addEventListener('keydown', e => {
  if (view !== 'card' || e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
  if (e.key === 'Enter' && e.target.id === 'cwSearch') { e.preventDefault(); $('#cwResults .cw-result')?.click(); return; }
  if (e.key === 'Enter' && (!typing || e.target.id === 'cwName')) { e.preventDefault(); save(); return; }
  if (typing) return;
  if (e.key === 's' || e.key === 'S') skip();
  else if (e.key === 'ArrowLeft' || e.key === 'Backspace') { e.preventDefault(); back(); }
});
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flush(true);
  else if (S && code) pullSync().then(() => { if (view !== 'card') render(); else { renderProgress(); renderSave(); } });
});
addEventListener('pagehide', () => S && flush(true));
addEventListener('online', () => { retry = 4000; flush(); if (view === 'card' && !lines.has(cur)) renderCard(); });

// ---------- boot ----------
function renderConnect() {
  $('#cwSub').textContent = 'Connect';
  $('#cwMain').innerHTML = `<h1 class="cw-h1">Cast every speaker</h1>
    <p class="note">This page edits your synced cloud voice cast, so it needs your sync code. Turn on sync in the reader (Settings → Sync between devices), or enter the code here.</p>
    <label class="cw-field"><span>Sync code</span><input type="text" id="cwCode" placeholder="XXXX-XXXX-XXXX-XXXX" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
    <div class="flex"><button class="btn primary" id="cwConnect">Connect</button><a class="btn" href="./">Back to the reader</a></div>`;
}
function connect() {
  const c = ($('#cwCode')?.value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-');
  if (!/^[A-Z0-9-]{12,64}$/.test(c)) return toast('That doesn’t look like a sync code');
  store('castingCode', c); boot();
}

async function boot() {
  code = load('syncCode', null) || load('castingCode', null);
  if (!code) return renderConnect();
  S = load('casting', null);
  if (S?.code !== code) S = fresh();
  const kept = load('castingIndex', null);
  if (kept?.v && !index) {
    adoptIndex(kept);
    const l = load('castingLines', null);
    if (l?.v === kept.v) for (const [n, x] of Object.entries(l.lines ?? {})) lines.set(n, x);
  }
  if (index) { view = S.active && S.st.mode && cur ? 'card' : view; render(); }
  await Promise.all([refreshIndex(), pullSync()]);
  refreshVoices();
  if (dirty()) flush();
  render();
}

boot();
if (!window.API_BASE && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
window.__casting = { get S() { return S; }, get index() { return index; }, get cur() { return cur; }, flush }; // tests
