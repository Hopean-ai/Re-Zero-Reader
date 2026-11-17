// Side stories (the author's free web side stories: IF routes, School Re:Zero, Twitter shorts) with an English
// translation. Hand-curated like extra-chapters.js: only links and titles live here, text is fetched from the
// translator's page at read time. Each goes at the end of the arc it's meant to be read after (`arc`), behind any
// machine-translated chapters, in the order listed here, and carries `side: true` so the reader can skip them
// (Settings → Side stories can also gather them in their own section).
// `startAt`: text the story's first paragraph contains, for pages that open with translator's notes or credits.
//
// Placement follows Re:ZeroDB's "read after arc" (rezerodb.com/side_stories), or the translator's notes where it
// has none. Left out: light-novel short stories and Ex volumes (paid books, sold in English by Yen Press), and the
// Re:IF light novel.

// Side stories with no English translation online are machine-translated from the Japanese like the main story's
// missing chapters (shared/mtl.js): kind 'mtl', an `mtl--a<arc>-side-…` id, and the episode's exact Japanese title,
// which the translation checks the page against.
const jp = (slug, arc, title, ncode, episode, jpTitle) => ({
  id: `mtl--a${arc}-side-${slug}`, arc, title, url: `https://ncode.syosetu.com/${ncode}/${episode}/`, kind: 'mtl',
  host: 'ncode.syosetu.com', jp: { episode, title: jpTitle, piece: 'side', ...(ncode === 'n2267be' ? {} : { ncode }) },
});

export const SIDE_STORIES = [
  // One Day I (番外編１, between Arcs 2 and 3; its third story, "King", is in the main list as Arc 3's extra).
  jp('one-day-1', 2, 'One Day: Withdrawal Symptoms', 'n2267be', 75, '番外編１上　『中毒症状』'),
  jp('one-day-2', 2, 'One Day: The First Mayonnaise Disturbance', 'n2267be', 76, '番外編１下　『第一次マヨネーズ騒動』'),
  // Martyr's Death: from Re:Zero Apocrypha (syosetu n9525ii), the author's "after Arc 3" wandoro story.
  { id: 'side--martyrs-death', arc: 3, startAt: 'Nagatsuki-sensei’s note', title: 'Martyr’s Death', url: 'https://remonwater.wordpress.com/2016/12/09/death-of-the-martyr/' },
  { id: 'side--lust-if', arc: 3, title: 'IF: The Butterfly Dream (Lust)', url: 'https://www.eminenttranslations.com/reader/rezero-side-content/if-stories/lust-if-the-butterfly-dream' },
  { id: 'side--pride-if', arc: 3, title: 'IF: Erring Life in Another World from Zero (Pride)', url: 'https://pandemoniumtranslations.com/reader/rezero-starting-life-in-another-world/ex/rezero-ex-erring-life-in-another-world-from-zero' },
  { id: 'side--mimagau-if', arc: 3, title: 'IF: Mistaking Life in Another World from Zero (Mimagau)', url: 'https://www.eminenttranslations.com/reader/rezero-side-content/if-stories/re-mistaking-life-in-another-world-from-zero-i' },
  jp('mimagau-2', 3, 'IF: Mistaking Life in Another World from Zero II (Mimagau)', 'n2267be', 616, 'リゼロＥＸ　『ゼロカラミマガウイセカイセイカツⅡ』'),
  // Re:Zero Apocrypha (syosetu n9525ii; Martyr's Death, its first story, is at the top of the list): the Natsuki family
  // stories that follow the Rem IF. Parts 1-2 of those have no English translation online any more (their Google Docs
  // were deleted), so they're machine-translated.
  jp('rem-if-ex-oni', 3, 'Rem IF Ex: Oni and Happiness', 'n9525ii', 2, 'リゼロＥＸ　『鬼も幸福も』'),
  jp('rem-if-ex-fortune-roll', 3, 'Rem IF Ex: Fortune Roll Rhapsody', 'n9525ii', 3, 'リゼロＥＸ　『フォーチュンロール・ラプソディ』'),
  { id: 'side--rem-if-ex-natsuki-rigel', arc: 3, startAt: 'Rem’s birthday and Setsubun', title: 'Rem IF Ex: Natsuki Rigel', url: 'https://docs.google.com/document/d/10U5KepVcrrnOMJDhPyo7aUpIZD0oDO2qrsVammswFUg/mobilebasic' },
  { id: 'side--rem-if-ex-fish-head-tree', arc: 3, title: 'Rem IF Ex: Fortune Fish-Head Tree', url: 'https://remonwater.wordpress.com/2017/02/05/rem-if-ex-fortune-fish-head-tree/' },
  { id: 'side--rem-if-ex-setsubun-hollow', arc: 3, startAt: 'Let’s get right into it', title: 'Rem IF Ex: Fortune Setsubun Hollow', url: 'https://remonwater.wordpress.com/2018/04/23/rezero-ex-fortune-setsubun-hollow/' },
  // One Day II's two specials (特別編, after its chapters at the end of Arc 4).
  jp('one-day-2-special-1', 4, 'One Day II Special: Intersecting Hopes', 'n2267be', 315, '特別編　上　『交錯する宿願』'),
  jp('one-day-2-special-2', 4, 'One Day II Special: The Day Before the Election', 'n2267be', 316, '特別編　下　『王選前日譚』'),
  { id: 'side--greed-if', arc: 4, title: 'IF: Repeating Life in Another World from Zero (Greed)', url: 'https://witchculttranslation.com/2019/02/11/kasaneru-if-re-repeating-life-in-another-world-from-zero/' },
  { id: 'side--school-1', arc: 4, title: 'Re:Zero School! First Period', url: 'https://www.eminenttranslations.com/reader/rezero-side-content/if-stories/rezero-academy-first-period' },
  jp('school-2', 4, 'Re:Zero School! Second Period', 'n2267be', 398, 'リゼロＥＸ　『学園リゼロ！　2時間目！』'),
  jp('school-3', 4, 'Re:Zero School! Third Period', 'n2267be', 486, 'リゼロＥＸ　『学園リゼロ！　３時間目！』'),
  jp('school-4', 4, 'Re:Zero School! Fourth Period', 'n2267be', 511, 'リゼロＥＸ　『学園リゼロ！　４時間目！』'),
  { id: 'side--wrath-if', arc: 5, title: 'IF: Drowning Life in Another World from Zero (Wrath)', url: 'https://pandemoniumtranslations.com/reader/rezero-starting-life-in-another-world/ex/re-zero-ex-drowning-life-in-another-world-from-zero' },
  { id: 'side--gluttony-if', arc: 6, title: 'IF: Patching Together a Life in Another World from Zero (Gluttony)', url: 'https://witchculttranslation.com/2019/04/05/tsugihagu-if-re-patching-together-a-life-in-another-world-from-zero/' },
  // Chosozo's AI translations (shared/chosozo.js) of two stories the author published outside the web novel, both set
  // in the Pleiades Watchtower's past: Reid and Alexios ("Alec") first, then Shaula's own story, which meets them again.
  { id: 'chosozo--side-dawn-of-the-sword-saint', arc: 6, title: 'Dawn of the Sword Saint', url: 'https://chosozo.com/chapter/side-story-dawn-of-the-sword-saint' },
  { id: 'chosozo--side-scorpion-tale', arc: 6, title: 'Scorpion Tale', url: 'https://chosozo.com/chapter/side-story-ex-scorpion-tale' },
  { id: 'side--azamuku-if', arc: 8, title: 'IF: Deceiving Life in Another World from Zero (Vollachia)', url: 'https://witchculttranslation.com/2026/08/13/azamuku-if-re-deceiving-life-in-another-world-from-zero/' },
  jp('iris-1', 8, 'Iris and the Thorn King (Part 1)', 'n2267be', 676, 'リゼロＥＸ　『アイリスと茨の王』（前編）'),
  jp('iris-2', 8, 'Iris and the Thorn King (Part 2)', 'n2267be', 677, 'リゼロＥＸ　『アイリスと茨の王』（後編）'),
  { id: 'side--sasageru-if', arc: 9, title: 'IF: Sacrificing Life in Another World from Zero (Sasageru)', url: 'https://pandemoniumtranslations.com/reader/rezero-starting-life-in-another-world/ex/rezero-ex-sacrificing-life-in-another-world-from-zero' },
  // The author's notes on the Sasageru IF's characters and world (a yearly activity report), via Chosozo.
  { id: 'chosozo--side-sasageru-if-notes', arc: 9, title: 'Sasageru IF: The Author’s Notes', url: 'https://chosozo.com/chapter/misc-supplementary-sasageru-if' },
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
    const entry = { phase: null, host, kind: host === 'witchculttranslation.com' ? 'wp-wct' : host === 'ncode.syosetu.com' ? 'mtl' : 'html', side: true, ...s };
    const last = list.findLastIndex(c => c.arc <= s.arc);
    list.splice(last + 1, 0, entry);
  }
  list.forEach((c, i) => { c.order = i; });
  return list;
}
