// Minimal MPEG Layer III frame tools (no dependencies, runs in Workers/Node/browser).
// Used to stitch per-line TTS clips into one stream with exact line timings:
//  - strip ID3 tags and Xing/Info/VBRI header frames (they'd make players misreport duration)
//  - sum frame durations for precise start/end times
//  - synthesize silent frames (zeroed side info decodes to silence) for gaps between lines

const BITRATES = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],   // MPEG-1 Layer III
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],       // MPEG-2/2.5 Layer III
};
const SAMPLE_RATES = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

export function parseHeader(b, o) {
  if (b[o] !== 0xff || (b[o + 1] & 0xe0) !== 0xe0) return null;
  const verBits = (b[o + 1] >> 3) & 3;            // 0 = 2.5, 2 = 2, 3 = 1
  const layerBits = (b[o + 1] >> 1) & 3;          // 1 = Layer III
  if (verBits === 1 || layerBits !== 1) return null;
  const version = verBits === 3 ? 1 : verBits === 2 ? 2 : 25;
  const brIdx = b[o + 2] >> 4, srIdx = (b[o + 2] >> 2) & 3;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const bitrate = BITRATES[version === 1 ? 1 : 2][brIdx] * 1000;
  const sampleRate = SAMPLE_RATES[version][srIdx];
  const padding = (b[o + 2] >> 1) & 1;
  const mono = (b[o + 3] >> 6) === 3;
  const samples = version === 1 ? 1152 : 576;
  const length = Math.floor((version === 1 ? 144 : 72) * bitrate / sampleRate) + padding;
  const sideInfo = version === 1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  return { version, bitrate, sampleRate, padding, mono, samples, length, sideInfo, duration: samples / sampleRate };
}

function id3Size(b) {
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    const size = (b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9];
    return 10 + size + ((b[5] & 0x10) ? 10 : 0);
  }
  return 0;
}

const isTag = (b, o, s) => s.split('').every((c, k) => b[o + k] === c.charCodeAt(0));

// Returns only the audio frames of an MP3 buffer plus format info and exact duration.
export function cleanFrames(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  let o = id3Size(b);
  const parts = [];
  let duration = 0, first = null, total = 0;
  while (o + 4 <= b.length) {
    if (isTag(b, o, 'TAG')) break; // ID3v1 at the end
    const h = parseHeader(b, o);
    if (!h || o + h.length > b.length) { o++; continue; } // resync
    const body = o + 4 + h.sideInfo;
    const header = isTag(b, body, 'Xing') || isTag(b, body, 'Info') || isTag(b, o + 36, 'VBRI');
    if (!header) {
      if (!first) first = { ...h, raw: b.slice(o, o + 4) };
      parts.push(b.subarray(o, o + h.length));
      total += h.length;
      duration += h.duration;
    }
    o += h.length;
  }
  const out = new Uint8Array(total);
  let p = 0;
  for (const s of parts) { out.set(s, p); p += s.length; }
  return { bytes: out, duration, format: first };
}

// Silent frames matching a reference format (same version/sample rate/bitrate/channels).
export function silence(format, seconds) {
  if (!format || seconds <= 0) return { bytes: new Uint8Array(0), duration: 0 };
  const hdr = new Uint8Array(format.raw);
  hdr[1] |= 0x01;          // protection bit set = no CRC
  hdr[2] &= ~0x02;         // no padding
  const h = parseHeader(hdr, 0);
  const n = Math.max(1, Math.round(seconds / h.duration));
  const out = new Uint8Array(n * h.length);
  for (let k = 0; k < n; k++) out.set(hdr, k * h.length); // body stays zero → silence
  return { bytes: out, duration: n * h.duration };
}

export const sameFormat = (a, b) => a && b && a.version === b.version && a.sampleRate === b.sampleRate && a.mono === b.mono;

export function concat(chunks) {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

// Default format used by the mock provider (24 kHz mono, 32 kbps MPEG-2 Layer III).
export const MOCK_FORMAT = { ...parseHeader(new Uint8Array([0xff, 0xf3, 0x44, 0xc4]), 0), raw: new Uint8Array([0xff, 0xf3, 0x44, 0xc4]) };
