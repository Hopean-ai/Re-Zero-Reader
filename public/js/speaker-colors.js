// Speaker colours, shared by the reader and the casting page. Main characters have fixed ones
// ([hue, saturation %], keyed by cast name, so aliases match too); everyone else gets a hue hashed
// from their name. Lightness comes from --spk-l, so both themes stay readable.
export const SPEAKER_COLORS = {
  Subaru: [30, 85],     // orange tracksuit
  Emilia: [275, 55],    // violet eyes, lavender dress
  Rem: [212, 80],       // blue hair
  Ram: [335, 75],       // pink hair
  Beatrice: [48, 70],   // cream-gold drills
  Puck: [190, 45],      // pale blue-grey cat
  Roswaal: [305, 50],   // clown magenta
  Otto: [115, 40],      // merchant green
  Garfiel: [62, 90],    // tiger yellow
  Frederica: [85, 55],  // blonde with green eyes
  Petra: [12, 65],      // red-orange hair
  Julius: [255, 50],    // indigo hair
  Reinhard: [0, 75],    // red hair
  Crusch: [155, 55],    // green hair
  Echidna: [220, 10],   // white hair, near-silver
};

const hue = name => { let h = 0; for (const ch of name) h = (h * 31 + ch.codePointAt(0)) % 360; return h; };
export const speakerColor = name => {
  const [h, s] = SPEAKER_COLORS[name] ?? [hue(name), 50];
  return `hsl(${h} ${s}% var(--spk-l, 62%))`;
};
