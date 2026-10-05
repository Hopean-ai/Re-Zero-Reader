// Device voice discovery + automatic character casting.

export function loadVoices(timeout = 2500) {
  return new Promise(resolve => {
    const synth = window.speechSynthesis;
    if (!synth) return resolve([]);
    const done = () => {
      const all = synth.getVoices();
      const en = all.filter(v => /^en(-|_|$)/i.test(v.lang));
      resolve(rank(en.length ? en : all));
    };
    if (synth.getVoices().length) return done();
    const t = setTimeout(done, timeout);
    synth.addEventListener('voiceschanged', () => { clearTimeout(t); done(); }, { once: true });
  });
}

// Prefer higher-quality voices (Apple "Enhanced/Premium", Edge "Natural", Google network voices).
const QUALITY = /(premium|enhanced|natural|neural|online|siri)/i;
const NOVELTY = /(bad news|bahh|bells|boing|bubbles|cellos|deranged|good news|hysterical|jester|organ|superstar|trinoids|whisper|wobble|zarvox|albert|fred|junior|ralph|kathy|grandma|grandpa|eddy|flo|reed|rocko|sandy|shelley)/i;
function rank(voices) {
  return voices
    .filter(v => !NOVELTY.test(v.name))
    .sort((a, b) => (QUALITY.test(b.name) - QUALITY.test(a.name)) || a.name.localeCompare(b.name));
}

const FEMALE_NAMES = /(female|woman|samantha|karen|moira|tessa|fiona|victoria|allison|ava|susan|zoe|serena|kate|veena|nicky|siri.*(voice ?[24])|aria|jenny|michelle|sonia|libby|natasha|clara|emma|ana\b|jane|sara|hazel|zira|heera|catherine|linda|joanna|salli|kimberly|ivy|kendra|amy|olivia|emily|isla|google uk english female|google us english)/i;
const MALE_NAMES = /(male|\bman\b|daniel|alex\b|aaron|arthur|gordon|oliver|tom\b|rishi|lee\b|nathan|evan|guy|davis|ryan|thomas|william|christopher|eric|george|james|mark|david|brian|matthew|justin|joey|russell|liam|brandon|google uk english male)/i;
export function voiceGender(v) {
  if (/female/i.test(v.name)) return 'f';
  if (MALE_NAMES.test(v.name) && !FEMALE_NAMES.test(v.name)) return 'm';
  if (FEMALE_NAMES.test(v.name)) return 'f';
  return '?';
}

// f = female, m = male, c = child (higher pitch). Unknown names fall back to hashing.
export const CHARACTERS = {
  Subaru: 'm', Emilia: 'f', Rem: 'f', Ram: 'f', Beatrice: 'c', Puck: 'c', Petra: 'c', Meili: 'c',
  Otto: 'm', Garfiel: 'm', Roswaal: 'm', Frederica: 'f', Felt: 'f', Reinhard: 'm', Crusch: 'f',
  Felis: 'm', Ferris: 'm', Wilhelm: 'm', Julius: 'm', Anastasia: 'f', Priscilla: 'f', Al: 'm',
  Aldebaran: 'm', Echidna: 'f', Satella: 'f', Elsa: 'f', Petelgeuse: 'm', Regulus: 'm', Capella: 'f',
  Sirius: 'f', Lye: 'm', Roy: 'm', Louis: 'c', Shaula: 'f', Reid: 'm', Vincent: 'm', Abel: 'm',
  Cecilus: 'm', Yorna: 'f', Tanza: 'c', Flop: 'm', Medium: 'f', Mizelda: 'f', Spica: 'c', Todd: 'm',
  Arakiya: 'f', Chisha: 'm', Goz: 'm', Groovy: 'm', Olbart: 'm', Madelyn: 'f', Serena: 'f',
  Zikr: 'm', Eugard: 'm', Mimi: 'c', Hetaro: 'c', TB: 'c', Ricardo: 'm', Halibel: 'm', Kurgan: 'm',
  Annerose: 'c', Clind: 'm', Schult: 'c', Heinkel: 'm', Grassis: 'f', Rom: 'm', Theresia: 'f',
  Volcanica: 'm', Natsuki: 'm', Ryuzu: 'f', Minerva: 'f', Daphne: 'c', Typhon: 'c', Carmilla: 'c', Sekhmet: 'f',
  Hector: 'm', Kenichi: 'm', Naoko: 'f', Lewes: 'f', Fortuna: 'f', Geuse: 'm', Pandora: 'f',
};

export function hash(s) { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619); return h >>> 0; }

// Default voice for a character: least-used voice of the right gender (avoiding the narrator's),
// then a pitch offset not yet taken on that voice, so characters stay distinguishable.
const OFFSETS = [0, 0.12, -0.1, 0.22, -0.18, 0.06, -0.05, 0.3];
export function autoCast(name, voices, existing = {}, narratorURI = '') {
  const key = Object.keys(CHARACTERS).find(k => name === k || name.startsWith(k + ' ') || name.endsWith(' ' + k));
  const g = key ? CHARACTERS[key] : '?';
  const want = g === 'c' ? 'f' : g;
  let pool = voices.filter(v => want === '?' || voiceGender(v) === want);
  if (!pool.length) pool = voices;
  if (pool.length > 1) pool = pool.filter(v => v.voiceURI !== narratorURI);
  const h = hash(name);
  const others = Object.entries(existing).filter(([n]) => n !== name).map(([, p]) => p);
  const use = uri => others.filter(p => p.voiceURI === uri).length;
  const ordered = pool.map((v, k) => ({ v, k: (k + h) % pool.length })).sort((a, b) => use(a.v.voiceURI) - use(b.v.voiceURI) || a.k - b.k);
  const v = ordered[0]?.v;
  const base = g === 'c' ? 1.3 : 1;
  const taken = others.filter(p => p.voiceURI === v?.voiceURI).map(p => p.pitch);
  const off = OFFSETS.find(o => !taken.some(t => Math.abs(t - (base + o)) < 0.04)) ?? 0;
  return { voiceURI: v?.voiceURI ?? '', pitch: +(base + off).toFixed(2), rate: 1, auto: true };
}
