// Side stories (the author's free web side stories: IF routes, School Re:Zero, Twitter shorts) with an English
// translation. Hand-curated like extra-chapters.js: only links and titles live here, text is fetched from the
// translator's page at read time. Each goes at the end of the arc it's meant to be read after (`arc`), behind any
// machine-translated chapters, in the order listed here, and carries `side: true` so the reader can skip them
// (Settings → Side stories can also gather them in their own section).
// `startAt`: text the story's first paragraph contains, for pages that open with translator's notes or credits.
//
// Placement follows Re:ZeroDB's "read after arc" (rezerodb.com/side_stories), or the translator's notes where it
// has none. Left out: light-novel short stories and Ex volumes (paid books, sold in English by Yen Press), and
// side stories with no English translation online (Mimagau II, School Re:Zero 2-4, Iris and the Thorn King, One Day I,
// the One Day II specials, Apocrypha 1-2; the Re:IF light novel is left out too).

export const SIDE_STORIES = [
  // Martyr's Death: from Re:Zero Apocrypha (syosetu n9525ii), the author's "after Arc 3" wandoro story.
  { id: 'side--martyrs-death', arc: 3, startAt: 'Nagatsuki-sensei’s note', title: 'Martyr’s Death', url: 'https://remonwater.wordpress.com/2016/12/09/death-of-the-martyr/' },
  { id: 'side--lust-if', arc: 3, title: 'IF: The Butterfly Dream (Lust)', url: 'https://www.eminenttranslations.com/reader/rezero-side-content/if-stories/lust-if-the-butterfly-dream' },
  { id: 'side--pride-if', arc: 3, title: 'IF: Erring Life in Another World from Zero (Pride)', url: 'https://pandemoniumtranslations.com/reader/rezero-starting-life-in-another-world/ex/rezero-ex-erring-life-in-another-world-from-zero' },
  { id: 'side--mimagau-if', arc: 3, title: 'IF: Mistaking Life in Another World from Zero (Mimagau)', url: 'https://www.eminenttranslations.com/reader/rezero-side-content/if-stories/re-mistaking-life-in-another-world-from-zero-i' },
  // Re:Zero Apocrypha (syosetu n9525ii; Martyr's Death, its first story, is at the top of the list): the Natsuki family
  // stories that follow the Rem IF. Parts 1-2 of those ("Oni and Happiness", "Fortune Roll Rhapsody") have no English translation online
  // any more (their Google Docs were deleted).
  { id: 'side--rem-if-ex-natsuki-rigel', arc: 3, startAt: 'Rem’s birthday and Setsubun', title: 'Rem IF Ex: Natsuki Rigel', url: 'https://docs.google.com/document/d/10U5KepVcrrnOMJDhPyo7aUpIZD0oDO2qrsVammswFUg/mobilebasic' },
  { id: 'side--rem-if-ex-fish-head-tree', arc: 3, title: 'Rem IF Ex: Fortune Fish-Head Tree', url: 'https://remonwater.wordpress.com/2017/02/05/rem-if-ex-fortune-fish-head-tree/' },
  { id: 'side--rem-if-ex-setsubun-hollow', arc: 3, startAt: 'Let’s get right into it', title: 'Rem IF Ex: Fortune Setsubun Hollow', url: 'https://remonwater.wordpress.com/2018/04/23/rezero-ex-fortune-setsubun-hollow/' },
  { id: 'side--greed-if', arc: 4, title: 'IF: Repeating Life in Another World from Zero (Greed)', url: 'https://witchculttranslation.com/2019/02/11/kasaneru-if-re-repeating-life-in-another-world-from-zero/' },
  { id: 'side--school-1', arc: 4, title: 'Re:Zero School! First Period', url: 'https://www.eminenttranslations.com/reader/rezero-side-content/if-stories/rezero-academy-first-period' },
  { id: 'side--wrath-if', arc: 5, title: 'IF: Drowning Life in Another World from Zero (Wrath)', url: 'https://pandemoniumtranslations.com/reader/rezero-starting-life-in-another-world/ex/re-zero-ex-drowning-life-in-another-world-from-zero' },
  { id: 'side--gluttony-if', arc: 6, title: 'IF: Patching Together a Life in Another World from Zero (Gluttony)', url: 'https://witchculttranslation.com/2019/04/05/tsugihagu-if-re-patching-together-a-life-in-another-world-from-zero/' },
  { id: 'side--azamuku-if', arc: 8, title: 'IF: Deceiving Life in Another World from Zero (Vollachia)', url: 'https://witchculttranslation.com/2026/08/13/azamuku-if-re-deceiving-life-in-another-world-from-zero/' },
  { id: 'side--sasageru-if', arc: 9, title: 'IF: Sacrificing Life in Another World from Zero (Sasageru)', url: 'https://pandemoniumtranslations.com/reader/rezero-starting-life-in-another-world/ex/rezero-ex-sacrificing-life-in-another-world-from-zero' },
  { id: 'side--twitter-otto-2026', arc: 10, title: 'Twitter Side Story: Otto Suwen (July 2026)', url: 'https://witchculttranslation.com/2026/07/24/otto-suwen-twitter-sidestory-7-3-2026/' },
  { id: 'side--twitter-julius-2026', arc: 10, title: 'Twitter Side Story: Julius’s Birthday (July 2026)', url: 'https://witchculttranslation.com/2026/07/10/julius-birthday-twitter-short-story-2026/' },
];

// Put the side stories at the end of their arcs (after everything else in the arc) and re-number `order`.
export function mergeSideStories(chapters, stories = SIDE_STORIES) {
  const list = chapters.filter(c => !c.side);
  const have = new Set(list.map(c => c.url));
  for (const s of stories) {
    if (have.has(s.url)) continue; // the TOC started listing it as a regular entry
    const host = new URL(s.url).hostname.replace(/^www\./, '');
    const entry = { phase: null, host, kind: host === 'witchculttranslation.com' ? 'wp-wct' : 'html', side: true, ...s };
    const last = list.findLastIndex(c => c.arc <= s.arc);
    list.splice(last + 1, 0, entry);
  }
  list.forEach((c, i) => { c.order = i; });
  return list;
}
