// Offline tests for the speaker casting page's logic (public/js/casting-core.js): node --test scripts/casting-test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../public/js/casting-core.js';

const prof = (voice, pitch = 0, extra = {}) => ({ voice, pitch, rate: 1, ...extra });
const ROLES = { narrator: prof('en-US-Wavenet-D') };

test('decodeIndex expands chapter steps', () => {
  const idx = C.decodeIndex({ v: 'abc123', shard: 40, chapters: [['a', 1, 'A'], ['b', 1, 'B'], ['c', 2, 'C'], ['d', 2, 'D']], pending: [], roleLabels: {},
    speakers: [['Kiri', 5, 100, [1, 2, 40, 7, 2, 3, 60, 0]], ['Mod', 1, 10, [0, 1, 10, 3]]] });
  assert.deepEqual(idx.speakers[0].apps, [[1, 2, 40, 7], [3, 3, 60, 0]]);
  assert.equal(idx.byName.get('Mod').id, 1);
  assert.equal(idx.chapterIdx.get('c'), 2);
  assert.deepEqual(C.after(idx.speakers[0], 2), { lines: 3, chars: 60 });
});

test('alias op moves a retired profile’s aliases and keeps one owner per name', () => {
  let v = { roles: ROLES, cast: { Ann: prof('en-US-Wavenet-C'), Bo: prof('en-US-Wavenet-E', 2, { aliases: ['Bobo', 'B'] }) } };
  v = C.applyOp(v, { t: 'alias', name: 'Bo', to: 'Ann' });
  assert.equal(v.cast.Bo, undefined);
  assert.deepEqual(v.cast.Ann.aliases, ['Bo', 'Bobo', 'B']);
  v = C.applyOp(v, { t: 'profile', name: 'Bobo', profile: prof('en-GB-Wavenet-A') });
  assert.deepEqual(v.cast.Ann.aliases, ['Bo', 'B']);
  assert.ok(v.cast.Bobo && !v.cast.Bobo.aliases);
  const own = C.owners(v.cast);
  assert.equal(own.get('B'), 'Ann'); assert.equal(own.get('Bobo'), 'Bobo');
});

test('profile op with another name makes the label its alias', () => {
  let v = { roles: ROLES, cast: { Mask: prof('en-US-Wavenet-I', 0, { aliases: ['Hood'] }) } };
  v = C.applyOp(v, { t: 'profile', name: 'Rook', label: 'Mask', profile: prof('en-GB-Wavenet-B') });
  assert.equal(v.cast.Mask, undefined);
  assert.deepEqual(v.cast.Rook.aliases, ['Mask', 'Hood']);
});

test('alias to a missing generic profile creates it; clear and reset', () => {
  let v = { roles: ROLES, cast: {} };
  v = C.applyOp(v, { t: 'alias', name: 'Guard', to: C.GENERIC.male, create: C.genericCreate(C.GENERIC.male, v.cast, ROLES) });
  assert.deepEqual(v.cast[C.GENERIC.male].aliases, ['Guard']);
  assert.equal(v.cast[C.GENERIC.male].traits.sex, 'm');
  v = C.applyOp(v, { t: 'alias', name: 'Guard', to: 'Nobody' });          // missing target, no create: nothing changes
  assert.deepEqual(v.cast[C.GENERIC.male].aliases, ['Guard']);
  v = C.applyOp(v, { t: 'clear', name: 'Guard' });
  assert.equal(v.cast[C.GENERIC.male].aliases, undefined);
  v = C.applyOp(v, { t: 'reset' });
  assert.deepEqual(v, { roles: ROLES, cast: {} });
  assert.deepEqual(C.applyOps(v, [{ t: 'replace', value: { roles: {}, cast: { X: prof('en-US-Wavenet-A') } } }]).cast.X.voice, 'en-US-Wavenet-A');
});

test('ops replay on a newer server copy without losing its changes', () => {
  const mine = [{ t: 'alias', name: 'Lad', to: 'Kiri' }];
  const server = { roles: ROLES, cast: { Kiri: prof('en-US-Wavenet-J'), Tess: prof('en-US-Wavenet-H') } };   // Tess added elsewhere
  const v = C.applyOps(server, mine);
  assert.ok(v.cast.Tess);
  assert.deepEqual(v.cast.Kiri.aliases, ['Lad']);
  assert.equal(server.cast.Kiri.aliases, undefined);                     // input not mutated
});

const IDX = C.decodeIndex({ v: 'abc123', shard: 40, chapters: [['a', 1, 'A'], ['b', 1, 'B'], ['c', 2, 'C']], pending: [], roleLabels: {},
  speakers: [
    ['Big', 9, 900, [0, 9, 900, 4]],                 // speaks only in chapter 0
    ['Mid', 5, 500, [0, 1, 50, 9, 2, 4, 450, 2]],    // chapters 0 and 2
    ['Late', 3, 300, [1, 3, 300, 1]],                // chapter 1
    ['Tiny', 1, 10, [2, 1, 10, 1]],                  // chapter 2, line 1
  ] });

test('queue orders: most dialogue, most from a chapter on, appearance from a chapter on', () => {
  const names = q => q.list.map(s => s.name);
  const cast = { Big: prof('en-US-Wavenet-A') };
  assert.deepEqual(names(C.buildQueue(IDX, { mode: 'add', order: 'chars' }, cast)), ['Mid', 'Late', 'Tiny']);
  const after = C.buildQueue(IDX, { mode: 'add', order: 'after', from: 2 }, cast);
  assert.deepEqual(names(after), ['Mid', 'Tiny']); assert.equal(after.before, 1);
  assert.deepEqual(names(C.buildQueue(IDX, { mode: 'blank', order: 'chrono', from: 1 }, {})), ['Late', 'Tiny', 'Mid']);
  assert.deepEqual(names(C.buildQueue(IDX, { mode: 'review', order: 'chars', reviewed: ['Mid'], skipped: ['Tiny'] }, cast)), ['Big', 'Late']);
  assert.deepEqual(C.progress(IDX, { Big: prof('x', 0, { aliases: ['Tiny', 'Nobody'] }) }), { assigned: 2, total: 4 });
});

test('alias suggestions: typos, wildcards, quotes, groups, unnamed', () => {
  const cast = { Garnet: prof('a'), Reynold: prof('b'), Otmar: prof('c', 0, { aliases: ['Ot'] }), Lia: prof('d'), Lio: prof('e') };
  const top = (label, labels = []) => C.suggestAliases(label, cast, labels)[0];
  assert.equal(top('Granet').to, 'Garnet');                 // swapped letters
  assert.equal(top('G?rn?t').to, 'Garnet');                 // garbled letters
  assert.equal(top('Re????d').to, 'Reynold');
  assert.equal(top('Otmar​').score, 100);               // invisible character
  assert.equal(top('Otmar?').to, 'Otmar');
  const q = top('“Otmar”');
  assert.equal(q.to, 'Otmar'); assert.ok(q.score < 75);      // quoted: someone speaking as Otmar, not preselected
  assert.equal(top('Otmar & Garnet').to, C.GENERIC.group);
  assert.equal(top('Soldiers').to, C.GENERIC.group);
  assert.equal(top('Old Man').to, C.GENERIC.male);
  assert.equal(top('Woman').to, C.GENERIC.female);
  assert.equal(top('Lia'), undefined);                      // Lia/Lio: too short to be typos of each other
  assert.equal(top('Boy 1', ['Boy 2']).to, C.GENERIC.male); // numbers never count as typos
  const fresh = top('Captian', ['Captain']);
  assert.equal(fresh.to, 'Captain'); assert.equal(fresh.cast, false);
  assert.equal(C.suggestAliases('Soldier', { Lead: prof('a', 0, { aliases: ['Soldiers'] }) })[0]?.to !== 'Lead', true);  // plural ≠ typo
});

test('trait guesses', () => {
  assert.deepEqual(C.guessTraits('Old Man', { lines: 4 }).traits, { sex: 'm', speech: '?', pitch: 'low', role: 'side' });
  assert.equal(C.guessTraits('Little Girl', { lines: 40 }).traits.pitch, 'high');
  const fromVoice = C.guessTraits('X', { profile: prof('en-GB-Wavenet-B', -3), lines: 500 });
  assert.deepEqual(fromVoice.traits, { sex: 'm', speech: 'noble', pitch: 'low', role: 'main' });
  const stored = C.guessTraits('X', { profile: prof('en-GB-Wavenet-B', 0, { traits: { sex: 'f', speech: 'country', pitch: '?', role: 'side' } }) });
  assert.deepEqual(stored.guessed, []);
  assert.equal(stored.traits.speech, 'country');
});

test('pickVoice follows the traits and keeps important characters apart', () => {
  const t = (sex, speech, pitch, role) => ({ sex, speech, pitch, role });
  const noble = C.pickVoice(t('f', 'noble', 'high', 'main'), 'A', {}, ROLES);
  assert.match(noble.voice, /^en-GB-Wavenet-[ACFN]$/); assert.ok(noble.pitch >= 2);
  const country = C.pickVoice(t('m', 'country', 'low', 'side'), 'B', {}, ROLES);
  assert.match(country.voice, /^en-AU-Wavenet-[BD]$/); assert.ok(country.pitch <= -2);
  // never the narrator's voice (or its Neural2 twin)
  for (let k = 0; k < 30; k++) assert.notEqual(C.pickVoice(t('m', 'normal', '?', 'side'), 'n' + k, {}, { narrator: prof('en-US-Neural2-D') }).voice, 'en-US-Wavenet-D');
  // important characters: no two within 2 semitones on the same voice while the pool allows
  const cast = {};
  for (let k = 0; k < 12; k++) cast['M' + k] = { ...C.pickVoice(t('f', 'normal', 'high', 'main'), 'M' + k, cast, ROLES), traits: t('f', 'normal', 'high', 'main') };
  const list = Object.values(cast);
  for (const a of list) for (const b of list) if (a !== b && a.voice === b.voice) assert.ok(Math.abs(a.pitch - b.pitch) >= 2, `${a.voice} ${a.pitch}/${b.pitch}`);
  // a side character stays clear of important ones
  const side = C.pickVoice(t('f', 'normal', 'high', 'side'), 'S', cast, ROLES);
  assert.ok(!list.some(p => p.voice === side.voice && Math.abs(p.pitch - side.pitch) < 2) || list.length >= 5 * 6);
  // unknown sex draws from both genders
  const g = new Set(Array.from({ length: 40 }, (_, k) => C.WAVENET.find(v => v.name === C.pickVoice(t('?', 'normal', '?', 'side'), 'u' + k, {}, ROLES).voice).gender));
  assert.equal(g.size, 2);
});

test('voice catalog falls back to the built-in list unless every accent is covered', () => {
  assert.equal(C.wavenetCatalog([{ name: 'en-US-Wavenet-A', type: 'wavenet', lang: 'en-US', gender: 'MALE' }]), C.WAVENET);
  const full = C.WAVENET.flatMap(v => [{ ...v, type: 'wavenet' }, { name: v.name.replace('Wavenet', 'Neural2'), type: 'neural2', lang: v.lang, gender: v.gender }]);
  assert.equal(C.wavenetCatalog(full).length, C.WAVENET.length);
});

test('labels with invisible characters are shown', () => {
  assert.equal(C.visibleLabel('Kiri​'), 'Kiri⟨zero-width space⟩');
});

test('traits from Neural2 and Chirp voices', () => {
  assert.equal(C.guessTraits('X', { profile: prof('en-GB-Neural2-A', 0) }).traits.sex, 'f');
  assert.equal(C.guessTraits('X', { profile: prof('en-GB-Neural2-A', 0) }).traits.speech, 'noble');
  assert.equal(C.guessTraits('X', { profile: prof('en-US-Chirp3-HD-Puck', 0) }).traits.sex, 'm');
  assert.equal(C.guessTraits('X', { profile: prof('en-US-Chirp3-HD-Zed', 0), genders: { 'en-US-Chirp3-HD-Zed': 'female' } }).traits.sex, 'f');
});
