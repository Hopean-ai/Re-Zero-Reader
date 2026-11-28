// Offline tests for speaker labels in the chapter parser (shared/parse.js): node --test scripts/parse-test.mjs
// The lines are made up; they only copy the shapes found in the translations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyBlock, blocksToSegments, reclassify, cleanLabel, trimBoilerplate, htmlToBlocks } from '../shared/parse.js';
import { layoutToParagraphs } from './pdf-paragraphs.mjs';
import { recaseCaps } from './pdf-caps.mjs';

const said = (line, speaker, text) => assert.deepEqual(classifyBlock(line), { type: 'dialogue', speaker, text }, line);
const narration = line => assert.equal(classifyBlock(line).type, 'narration', line);
const parse = lines => blocksToSegments(lines.map(text => ({ tag: 'p', text })));

test('the usual forms still work', () => {
  said('Kiri: [Over here.]', 'Kiri', 'Over here.');
  said('Kiri: 「Over here.」', 'Kiri', 'Over here.');
  said('“Kiri”: [Not really me.]', '“Kiri”', 'Not really me.');
  said('Man with an Eyepatch: [Move.]', 'Man with an Eyepatch', 'Move.');
  said('Kiri and the others: [Yes!]', 'Kiri and the others', 'Yes!');
  said('Kiri, Lio & Tess: [Now!]', 'Kiri, Lio & Tess', 'Now!');
  narration('Note: [1] is a pun.');
});

test('speech in other wrappings after a name', () => {
  said('Lio: <Can you hear me?>', 'Lio', 'Can you hear me?');
  said('???: <—Wait.>', '???', '—Wait.');
  said('Lio: <A line that runs on', 'Lio', 'A line that runs on');
  said('Tess: ”――――”', 'Tess', '――――');
  said('Tess: ‘Fine, then.’', 'Tess', 'Fine, then.');
  said("Tess: 'Fine, then.”", 'Tess', 'Fine, then.');
  narration('The sign read: <Closed>');            // not a name
  narration('Source: <somewhere>');
});

test('labels are cleaned', () => {
  said('Kiri​: [Hm.]', 'Kiri', 'Hm.');
  said('*The Girl*: [Hm.]', 'The Girl', 'Hm.');
  said('“Kiri“: [Hm.]', '“Kiri”', 'Hm.');
  assert.equal(cleanLabel('*Girl in grey*'), 'Girl in grey');
});

test('a sentence before a colon is not a speaker', () => {
  narration('Kiri nodded towards Lio, saying: [Fine.]');
  narration('…Kiri had said: [Fine.]');
  narration('—Known as: “the Pale One”');
  narration('It was the end of the long quiet day: [Fine.]');
});

test('a known speaker whose opening bracket was lost', () => {
  const s = parse(['Lio: [First.]', 'Lio: and then the rest.”', 'Source: a book, page 12', 'Nobody: something here.']);
  assert.deepEqual(s.map(x => [x.type, x.speaker ?? null, x.text]), [
    ['dialogue', 'Lio', 'First.'], ['dialogue', 'Lio', 'and then the rest.'],
    ['narration', null, 'Source: a book, page 12'], ['narration', null, 'Nobody: something here.'],
  ]);
});

test('a label alone on its line takes the speech on the next', () => {
  const s = parse(['Some narration.', 'Lio:', '[Over here.]', 'At that time:', '[Someone shouted.]']);
  assert.deepEqual(s.map(x => [x.i, x.type, x.speaker ?? null]), [[0, 'narration', null], [1, 'dialogue', 'Lio'], [2, 'narration', null], [3, 'dialogue', null]]);
});

test('reclassify brings stored segments up to date and renumbers them', () => {
  const stored = [
    { i: 0, type: 'narration', text: 'Lio: <Hello.>' },
    { i: 1, type: 'dialogue', speaker: 'Lio​', text: 'Again.' },
    { i: 2, type: 'narration', text: 'Tess:' },
    { i: 3, type: 'dialogue', speaker: null, text: 'Me too.' },
    { i: 4, type: 'break', text: '' },
  ];
  assert.deepEqual(reclassify(stored), [
    { i: 0, type: 'dialogue', speaker: 'Lio', text: 'Hello.' },
    { i: 1, type: 'dialogue', speaker: 'Lio', text: 'Again.' },
    { i: 2, type: 'dialogue', speaker: 'Tess', text: 'Me too.' },
    { i: 3, type: 'break', text: '' },
  ]);
});

test('several speakers run together in one paragraph', () => {
  const rows = lines => parse(lines).map(x => [x.type, x.speaker ?? null, x.text]);
  assert.deepEqual(rows(['Kiri: [Rise up, flame―― Lio: [Not so fast!]]']), [['dialogue', 'Kiri', 'Rise up, flame――'], ['dialogue', 'Lio', 'Not so fast!']]);
  assert.deepEqual(rows(['Kiri: [Left or right?] / Lio: [Left.]']), [['dialogue', 'Kiri', 'Left or right?'], ['dialogue', 'Lio', 'Left.']]);
  assert.deepEqual(rows(['Kiri: “Hm.” Lio: “Ha.” ???: “Who?”']), [['dialogue', 'Kiri', 'Hm.'], ['dialogue', 'Lio', 'Ha.'], ['dialogue', '???', 'Who?']]);
  assert.deepEqual(rows(['Kiri: “He said “no” to me.” Lio: “Oh.”']), [['dialogue', 'Kiri', 'He said “no” to me.'], ['dialogue', 'Lio', 'Oh.']]);
  assert.deepEqual(rows(['The gate was shut. Kiri: [Typical.]']), [['narration', null, 'The gate was shut.'], ['dialogue', 'Kiri', 'Typical.']]);
  // Quoted or described speech stays in one line.
  assert.deepEqual(rows(['Kiri: [Guess what you said, Lio: “Not me.”]']), [['dialogue', 'Kiri', 'Guess what you said, Lio: “Not me.”']]);
  assert.deepEqual(rows(['And so it got its name—Dubbed: “Big Win”']), [['narration', null, 'And so it got its name—Dubbed: “Big Win”']]);
  assert.deepEqual(rows(['The gate was shut. Kiri: [Typical.] And so it went.']).length, 1);
  assert.deepEqual(reclassify([{ i: 0, type: 'dialogue', speaker: 'Kiri', text: 'Hm.” Lio: “Ha.' }]),
    [{ i: 0, type: 'dialogue', speaker: 'Kiri', text: 'Hm.' }, { i: 1, type: 'dialogue', speaker: 'Lio', text: 'Ha.' }]);
});

test('another speaker cutting into a line, and a line that runs on past a scene break', () => {
  const rows = lines => parse(lines).map(x => [x.type, x.speaker ?? null, x.text]);
  assert.deepEqual(rows(['Kiri: [Ohhhh Lio: [――Now.] Ohhhh']), [['dialogue', 'Kiri', 'Ohhhh'], ['dialogue', 'Lio', '――Now.'], ['dialogue', 'Kiri', 'Ohhhh']]);
  assert.deepEqual(rows(['Kiri: [Ohhhh', '※ ※ ※', 'Ahhhh Lio: [Again.] Ahhhh]', 'Narration.']), [
    ['dialogue', 'Kiri', 'Ohhhh'], ['break', null, ''], ['dialogue', 'Kiri', 'Ahhhh'], ['dialogue', 'Lio', 'Again.'], ['dialogue', 'Kiri', 'Ahhhh'], ['narration', null, 'Narration.']]);
  // Quoted speech and a line that never closes stay as they are; an open line ends at the next paragraph that isn't a break.
  assert.deepEqual(rows(['Kiri: [I said to him, Lio: [go] and he went.]']).length, 1);
  assert.deepEqual(rows(['Kiri: [Wait Lio: [no']).length, 1);
  assert.deepEqual(rows(['Kiri: [Ohhhh', 'Narration.', 'A list [1] ends] here.']).map(x => x[0]), ['dialogue', 'narration', 'narration']);
});

test('group labels in a run of lines, and text between lines that is not a continuation', () => {
  const rows = lines => parse(lines).map(x => [x.type, x.speaker ?? null, x.text]);
  assert.deepEqual(rows(['Kiri: [One.] / Lio & Tess: [Two.] / Lio: [Three.]']), [['dialogue', 'Kiri', 'One.'], ['dialogue', 'Lio & Tess', 'Two.'], ['dialogue', 'Lio', 'Three.']]);
  assert.deepEqual(rows(['Kiri: [Ohhhh', '×　×　×', 'Ahhhh Lio: [Again.] Ahhhh]']).map(x => x[1]), ['Kiri', 'Kiri', 'Lio', 'Kiri']);
});

test("translator's notes are not read out", () => {
  const rows = lines => parse(lines).map(x => [x.type, x.speaker ?? null, x.text]);
  assert.deepEqual(rows(['“Time out, wait…”', '[T/N: He says “tanma” here.]', '(TL Note: a pun.)', 'T/N: Not a car.', 'He ran [T/N: fast] off.', '“Hi (T/N: hello),” she said.']),
    [['dialogue', null, 'Time out, wait…'], ['narration', null, 'He ran off.'], ['narration', null, '“Hi,” she said.']]);
  assert.deepEqual(rows(['Kiri: [Tanma!] [T/N: time-out]']), [['dialogue', 'Kiri', 'Tanma!']]);
  assert.deepEqual(rows(['The TN: label on the box.']).length, 1);   // not a note: doesn't start the line or a bracket
});

test('labeled speech with mixed quote marks', () => {
  said('Kiri: "Over here.”', 'Kiri', 'Over here.');
  said('Kiri: “Over here."', 'Kiri', 'Over here.');
  said('Kiri: “Over here.“', 'Kiri', 'Over here.');
  said('Kiri: "They call her “Hag”', 'Kiri', 'They call her “Hag”');
});

test('unlabeled speech with mixed or lost quote marks', () => {
  said('"Over here.”', null, 'Over here.');
  said('“Over here."', null, 'Over here.');
  said('“Over here.”.', null, 'Over here.');
  said('"Over here, ......', null, 'Over here, ......');
  said('"Over here ”', null, 'Over here');
  said('“Over here.“', null, 'Over here.');
  said('"Over here”!', null, 'Over here');
  said('"Over here.”. ......', null, 'Over here.');
  said('"I heard "Over here” from him.”.', null, 'I heard "Over here” from him.');
  said('“Over “there” and “here”.', null, 'Over “there” and “here');
  said('"Over here", \'and there”.', null, 'Over here", \'and there');
  narration('"Hag" was what they called her.');
  narration('“Hag” was what they called her.');
  said("'Over here.”", null, 'Over here.');
  said('Over here.”.', null, 'Over here.');
  said("I’m over here, don't go.”", null, "I’m over here, don't go.");
  said('"Over here -- "and there”.', null, 'Over here -- "and there');
  narration("'Tis the season, and the “Hag” came.");
  narration('"Go." Kiri stood up. "Now.”');
  narration('“Over here,” said Kiri.');
  narration('"Over here," said Kiri, "and there.”');
  // Speech and narration in one paragraph that opens and closes with a quote (Eminent's IF side stories).
  narration('“Over here,” said Kiri. “And there.”');
  narration('“Over here.” Kiri turned around. “And there.”');
  narration('"Over here," said Kiri. "And there."');
  said('“What do you mean servant”? Don’t go.”', null, 'What do you mean servant”? Don’t go.');
  said('“Is that “so”? Let us go.”', null, 'Is that “so”? Let us go.');
  narration('Kiri said, "Over here.”');
  narration('“Eek!?” “Whoa!?” Cries rang out as the two fell.');
  narration('“Poison”――this does not mean a lethal substance was given.');   // a term, then narration after the dash
  said('“Wait――”', null, 'Wait――');
  narration('"Eek!?" "Whoa!?" Cries rang out as the “Hag” fell――');
  const rows = lines => parse(lines).map(x => [x.type, x.speaker ?? null, x.text]);
  assert.deepEqual(rows(['Lio: “It went', 'reasonably well.”', 'Then it rained.”']),
    [['dialogue', 'Lio', 'It went'], ['dialogue', 'Lio', 'reasonably well.'], ['dialogue', null, 'Then it rained.']]);
});

test('a run of quotes: one line per quote', () => {
  const rows = lines => parse(lines).map(x => [x.type, x.speaker ?? null, x.text]);
  assert.deepEqual(rows(['“Eek!?” “Whoa!?”']), [['dialogue', null, 'Eek!?'], ['dialogue', null, 'Whoa!?']]);
  assert.deepEqual(rows(['"Eek!?" "Whoa!?" "Huh?"']), [['dialogue', null, 'Eek!?'], ['dialogue', null, 'Whoa!?'], ['dialogue', null, 'Huh?']]);
  assert.deepEqual(rows(['Kiri: “Over here.” “And “there”, too.”']), [['dialogue', 'Kiri', 'Over here.'], ['dialogue', 'Kiri', 'And “there”, too.']]);
  said('“Over “there” and “here”.', null, 'Over “there” and “here');
  assert.deepEqual(rows(['“――――” “――――” “Huh?”']), [['dialogue', null, '―――― ――――'], ['dialogue', null, 'Huh?']]);
  narration('“Eek!?” “Whoa!?” Cries rang out as the two fell.');
});

test('<> around a whole paragraph is speech (Arc 4 PDFs); <> inside narration stays narration', () => {
  const rows = lines => parse(lines).map(x => [x.type, x.speaker ?? null, x.text]);
  said('<—Who is that?>', null, '—Who is that?');
  said('<Witness the present—', null, 'Witness the present—');
  said('??? <You saved me.>', '???', 'You saved me.');
  assert.deepEqual(rows(['<Go on!> <We believe in you.>']), [['dialogue', null, 'Go on!'], ['dialogue', null, 'We believe in you.']]);
  assert.deepEqual(rows(['Lio: <Now, go!> ???: <aaaa—>']), [['dialogue', 'Lio', 'Now, go!'], ['dialogue', '???', 'aaaa—']]);
  narration('And now the third one. Yes, it was: <Face the calamity>.');
  narration('<Go on> was all it said, and Kiri went.');
  narration('And this makes it how many times he has been >implying by someone.');
  narration('7 Author note <<Danger Level>> Envy > Gluttony >> Lust');
});

test('«» around a whole paragraph is speech; «» around terms stays narration', () => {
  said('«I will say it again.»', null, 'I will say it again.');
  said('«What are you doing, to my daughter――both of you?»', null, 'What are you doing, to my daughter――both of you?');
  said('«――You are «Slothful», Kiri.»', null, '――You are «Slothful», Kiri.');
  narration('«Pain» and «Death» and «Fear», things anyone would avoid.');
  narration('That was his «Pride» and his «Respect»');
  narration('«Pride» was what drove him, more than «Respect»');
  narration('He used the «Witch’s Curse» to his advantage.');
  said('Kiri: [You ARE «Slothful»!]', 'Kiri', 'You ARE «Slothful»!');
});

// ---------- the PDFs as text (scripts/pdf-paragraphs.mjs) ----------

const HEAD = '                 BOOK ONE: PART 1';
const pdf = pages => layoutToParagraphs(pages.map((p, k) => [HEAD, '', ...p, '', '', `                    ${k + 1}`].join('\n')).join('\f')).map(p => p.text);

test('PDF: a paragraph cut by the foot of the page is one paragraph', () => {
  assert.deepEqual(pdf([['Kiri looks out over the', 'water.', '', 'Lio waits, watching the'], ['far shore.', '', 'Nothing moves.']]),
    ['Kiri looks out over the water.', 'Lio waits, watching the far shore.', 'Nothing moves.']);
  // Speech still open at the foot of the page, even after a full sentence.
  assert.deepEqual(pdf([['Lio: “We made it go well.'], ['And nobody saw.”', '', 'Kiri: “Good.”']]),
    ['Lio: “We made it go well. And nobody saw.”', 'Kiri: “Good.”']);
  assert.deepEqual(pdf([['Lio: <Can you hear me? I am'], ['over here.>']]), ['Lio: <Can you hear me? I am over here.>']);
  // A <line> that closed at the foot of the page has ended.
  assert.deepEqual(pdf([['Lio: <Can you hear me?>'], ['Kiri nods.']]), ['Lio: <Can you hear me?>', 'Kiri nods.']);
  assert.deepEqual(pdf([['It was all he wanted—'], ['that, and a meal.']]), ['It was all he wanted— that, and a meal.']);
});

test('PDF: what does not carry over the page', () => {
  // A finished paragraph; narration running unpunctuated into a line; a lost closing mark before a new speaker.
  assert.deepEqual(pdf([['Kiri looks away.'], ['Nothing moves.']]), ['Kiri looks away.', 'Nothing moves.']);
  assert.deepEqual(pdf([['Tilting her head at that'], ['Kiri: “What?”']]), ['Tilting her head at that', 'Kiri: “What?”']);
  assert.deepEqual(pdf([['Lio: “We made it.'], ['Kiri: “Good.”']]), ['Lio: “We made it.', 'Kiri: “Good.”']);
  // A scene break at the foot of the page; a blank line inside a page always ends the paragraph.
  assert.deepEqual(pdf([['It ends.', '', '        ※ ※ ※ ※ ※'], ['Morning comes.']]), ['It ends.', '※ ※ ※ ※ ※', 'Morning comes.']);
  assert.deepEqual(pdf([['Kiri looks out over the', '', 'water.']]), ['Kiri looks out over the', 'water.']);
  // A footnote mark after the full stop does not make the sentence unfinished.
  assert.deepEqual(pdf([['They spoke like this.2', '', '2   Cut elsewhere.'], ['Lio grins.']]), ['They spoke like this.2', '2 Cut elsewhere.', 'Lio grins.']);
});

test('PDF: footnotes at the foot of a page follow the paragraph they interrupt', () => {
  assert.deepEqual(pdf([['Kiri: “It is a strange1 word,', '', '1   Hard to translate. It means', '    several things.'], ['is it not?”', '', 'Lio nods.']]),
    ['Kiri: “It is a strange1 word, is it not?”', '1 Hard to translate. It means several things.', 'Lio nods.']);
  // No blank line above: the next number in line, with nothing but footnotes below it.
  assert.deepEqual(pdf([['One.1', '', '1   First.'], ['Still half asleep, he goes down to the', '2 A name.', '3 Another name, written', '   differently.'], ['table.', '', '3 days pass before', 'he wakes.']]),
    ['One.1', '1 First.', 'Still half asleep, he goes down to the table.', '2 A name. 3 Another name, written differently.', '3 days pass before he wakes.']);
});

test('PDF: small capitals with their first letter set twice', () => {
  assert.deepEqual(pdf([['Lio: “H', '      HOW, EVER... then why?”']]), ['Lio: “HOW, EVER... then why?”']);
  assert.deepEqual(pdf([['Lio: “I am Bishop of Sloth—Kiri ROMANÉ', '                               OMANÉE-CONTI!”']]), ['Lio: “I am Bishop of Sloth—Kiri ROMANÉE-CONTI!”']);
  assert.deepEqual(pdf([['Lio: “IIN, DEED.”']]), ['Lio: “IN, DEED.”']);
  assert.deepEqual(pdf([['LOVE LOVE LOVE LOVE', '      LOVE LOVE']]), ['LOVE LOVE LOVE LOVE LOVE LOVE']);
});

test('PDF: words in capitals become a quotation in normal case', () => {
  const c = recaseCaps;
  assert.equal(c('They reach the SANCTUARY at dawn.'), 'They reach the ‘Sanctuary’ at dawn.');
  assert.equal(c("The only offer I'll heed is I'LL DO EVERYTHING EXACTLY AS ROSWAAL SAYS TO. Nothing else."),
    "The only offer I'll heed is ‘I'll do everything exactly as Roswaal says to.’ Nothing else.");
  assert.equal(c('She has not faced her PAST.'), 'She has not faced her ‘Past’.');            // one word: capital, stop outside
  assert.equal(c("The SANCTUARY's walls. TRIAL. I think so."), "The ‘Sanctuary's’ walls. ‘Trial’. I think so.");
  assert.equal(c('He took the TRIAL, RETURN BY DEATH and all.'), 'He took the ‘Trial, Return by Death’ and all.');
  assert.equal(c('the WITCH OF GREED'), 'the ‘Witch of Greed’');
  assert.equal(c('what am I DOING!? What have I DONE?'), 'what am I ‘Doing’!? What have I ‘Done’?');
  assert.equal(c('—ROSWAAAAAL!!'), '—‘Roswaaaaal’!!');
  assert.equal(c('Lio: S-SANCTUARY!?'), 'Lio: ‘S-Sanctuary’!?');
  assert.equal(c("Kiri says 'WITCH OF ENVY,' and stops."), "Kiri says 'Witch of Envy,' and stops."); // already quoted
  assert.equal(c("leavin' SANCTUARY. N' I'm off"), "leavin' ‘Sanctuary’. N' I'm off");
  assert.equal(c("Done. 'S WINBROOK QUALIFIES THE WARRIOR."), "Done. 's ‘Winbrook qualifies the warrior.’");
  for (const t of ['I-I, I... I', 'my HP and MP, 8AM, the TV', 'EMK (Emilia-tan Maji Koakuma)', 'as of A4-C3.', 'A, B, C, and D'])
    assert.equal(c(t), t);
});

test('PDF chapters keep an opening that only looks like a translator header', () => {
  const blocks = ['He leans on her for support.', '※ ※ ※', 'A fist cuts the air.'].map(text => ({ tag: 'p', text }));
  assert.equal(trimBoilerplate(blocks).length, 1);
  assert.equal(trimBoilerplate(blocks, { header: false }).length, 3);
});

// ---------- Chosozo (shared/chosozo.js) ----------
import { parseChosozoArchive, mergeChosozo, chosozoHtml } from '../shared/chosozo.js';

test('Chosozo: archive list, standing in for machine-translated entries, page to labeled lines', () => {
  const list = [
    { arc_number: 10, chapter_number: 27, title: 'Old', slug: 'arc-10-chapter-27', chapter_type: 'main', chapter_subtype: null, wct_url: 'https://witchculttranslation.com/x/' },
    { arc_number: 10, chapter_number: 28, title: 'What Now', slug: 'arc-10-chapter-28', chapter_type: 'main', chapter_subtype: null, wct_url: null },
    { arc_number: 10, chapter_number: 28.5, title: 'Brothers “and” Sisters', slug: 'arc-10-interlude-b', chapter_type: 'main', chapter_subtype: 'interlude', wct_url: null },
    { arc_number: null, chapter_number: null, title: 'Side', slug: 'side-story-x', chapter_type: 'side_story', chapter_subtype: 'bonus', wct_url: null },
  ];
  const flight = `1:["$","$L22",null,{"initialChapters":${JSON.stringify(list)}}]`;
  const html = `<script>self.__next_f.push([1,${JSON.stringify(flight.slice(0, 40))}])</script><script>self.__next_f.push([1,${JSON.stringify(flight.slice(40))}])</script>`;
  const arch = parseChosozoArchive(html);
  assert.deepEqual(arch.map(a => [a.num, a.interlude, a.title, !!a.human]), [[27, false, 'Old', true], [28, false, 'What Now', false], [28, true, 'Brothers “and” Sisters', false]]);

  const toc = [
    { id: 'wct--27', arc: 10, title: 'Chapter 27: Old', kind: 'wp-wct', order: 0 },
    { id: 'mtl--a10-c28', arc: 10, title: 'Chapter 28: Too Late', kind: 'mtl', order: 1, jp: { num: 28 } },
    { id: 'mtl--a10-interlude-x', arc: 10, title: 'Interlude: Siblings', kind: 'mtl', order: 2, jp: { piece: 'interlude' } },
    { id: 'mtl--a10-c29', arc: 10, title: 'Chapter 29: Not on Chosozo yet', kind: 'mtl', order: 3, jp: { num: 29 } },
  ];
  const { chapters, replaced } = mergeChosozo(toc, { 'mtl--a10-c27': 'wct--27' }, arch);
  assert.deepEqual(chapters.map(c => [c.id, c.kind, c.title]), [
    ['wct--27', 'wp-wct', 'Chapter 27: Old'],
    ['chosozo--a10-c28', 'html', 'Chapter 28: What Now'],
    ['chosozo--a10-interlude-x', 'html', 'Interlude: Brothers “and” Sisters'],
    ['mtl--a10-c29', 'mtl', 'Chapter 29: Not on Chosozo yet'],
  ]);
  assert.equal(chapters[1].url, 'https://chosozo.com/chapter/arc-10-chapter-28');
  assert.equal(replaced['mtl--a10-c28'], 'chosozo--a10-c28');
  assert.equal(replaced['chosozo--a10-c27'], 'wct--27'); // a Chosozo chapter later replaced by a human translation

  const row = inner => `<div class="para-row"><div class="para-body"><p class="para-text" style="x">${inner}</p></div><div class="para-gutter"></div></div>`;
  const page = `<div id="para-list"><h2 id="story-part-1" class="part-label">Chapter 1</h2><h3 id="p-2" class="part-title" style="x">Memory</h3><h2 id="p-3" class="section-num">1</h2>`
    + row('<span class="chapter-speaker" aria-hidden="true">Subaru:<!-- --> </span>&quot;Hey, it&#x27;s me.&quot;')
    + row('<span class="chapter-speaker" aria-hidden="true">— :<!-- --> </span>&quot;――Who?&quot;')
    + row('Narration with <em>emphasis</em>.')
    + '<div class="scene-break"><hr/></div><h2 id="p-9" class="section-num">2</h2>'
    + row('<span class="chapter-speaker" aria-hidden="true">Toska &amp; Hauroi:<!-- --> </span>&quot;Yes!&quot;')
    + '</div><div class="report-row">Report</div>';
  const segs = blocksToSegments(trimBoilerplate(htmlToBlocks(chosozoHtml(page)), { header: false }));
  assert.deepEqual(segs.map(({ i, ...s }) => s), [
    { type: 'narration', text: 'Chapter 1: Memory' },
    { type: 'dialogue', speaker: 'Subaru', text: 'Hey, it\'s me.' },
    { type: 'dialogue', speaker: null, text: '――Who?' },
    { type: 'narration', text: 'Narration with emphasis.' },
    { type: 'break', text: '' },
    { type: 'dialogue', speaker: 'Toska & Hauroi', text: 'Yes!' },
  ]);
});

test('label inside the brackets or quotes (Greed IF, Setsubun IF, translationchicken Arc 6)', () => {
  said('[Subaru: Ah, Aaah]', 'Subaru', 'Ah, Aaah');
  said('[Subaru :…Even if that’s true!]', 'Subaru', '…Even if that’s true!');
  said('[*Dark-haired Woman*: I should have been back on time.]', 'Dark-haired Woman', 'I should have been back on time.');
  said('“Echidna: But that wasn’t my intention?”', 'Echidna', 'But that wasn’t my intention?');
  said('[Note: this is not a speaker]', null, 'Note: this is not a speaker');
  said('[Wait!]', null, 'Wait!');
  const run = parse(['[???: No way……] [???: Without even a glance……] [Tia: Yes]']).map(({ i, ...s }) => s);
  assert.deepEqual(run, [
    { type: 'dialogue', speaker: '???', text: 'No way……' },
    { type: 'dialogue', speaker: '???', text: 'Without even a glance……' },
    { type: 'dialogue', speaker: 'Tia', text: 'Yes' },
  ]);
  // The colon lost, from a speaker labeled elsewhere in the chapter.
  const lost = parse(['[Emilia: Hi.]', '[Emilia ――Ah]', '[Emilia I… I… n-now…]', '[Emilia is here!]', '[Roswaal ――!]']).map(s => [s.speaker, s.text]);
  assert.deepEqual(lost, [['Emilia', 'Hi.'], ['Emilia', '――Ah'], ['Emilia', 'I… I… n-now…'], [null, 'Emilia is here!'], [null, 'Roswaal ――!']]);
});
