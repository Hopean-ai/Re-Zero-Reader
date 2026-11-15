// Offline tests for speaker labels in the chapter parser (shared/parse.js): node --test scripts/parse-test.mjs
// The lines are made up; they only copy the shapes found in the translations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyBlock, blocksToSegments, reclassify, cleanLabel, trimBoilerplate } from '../shared/parse.js';
import { layoutToParagraphs } from './pdf-paragraphs.mjs';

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

test('PDF chapters keep an opening that only looks like a translator header', () => {
  const blocks = ['He leans on her for support.', '※ ※ ※', 'A fist cuts the air.'].map(text => ({ tag: 'p', text }));
  assert.equal(trimBoilerplate(blocks).length, 1);
  assert.equal(trimBoilerplate(blocks, { header: false }).length, 3);
});
