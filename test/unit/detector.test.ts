import { describe, expect, test } from 'vitest';
import {
  createMatcher,
  detectDocument,
  detectQuestionNames,
  detectText,
  mergeSpans,
  normalizeText,
  replaceSpans,
} from '../../src/privacy/detector.ts';

/** The text with each detected span as <type:value>. */
const marked = (text: string) =>
  detectDocument([{ text: normalizeText(text) }]).pages.map((page) =>
    replaceSpans(page.text, page.spans, 0, page.text.length, (span) => `<${span.type}:${page.text.slice(span.start, span.end)}>`),
  )[0];

describe('protected', () => {
  test.each<[string, string]>([
    // names
    ['Delivery approver: Mara Vale.', 'Delivery approver: <name:Mara Vale>.'],
    ['APPROVED BY Mara Vale', 'APPROVED BY <name:Mara Vale>'],
    ['signed Mara Vale, 18 cartons', 'signed <name:Mara Vale>, 18 cartons'],
    ['Employee: Mara Jane Vale', 'Employee: <name:Mara Jane Vale>'],
    ['received by Mara Vale', 'received by <name:Mara Vale>'],
    ['By Mara Vale\nGeneral Services', 'By <name:Mara Vale>\nGeneral Services'],
    ['Approver:\nMara Vale', 'Approver:\n<name:Mara Vale>'],
    ['The approver is Mara Vale', 'The approver is <name:Mara Vale>'],
    ['contact Škoda Čajová', 'contact <name:Škoda Čajová>'],
    ["Contact: Mara O'Neil-Vale's desk", "Contact: <name:Mara O'Neil-Vale>'s desk"],
    ['Approver: MARA VALE', 'Approver: <name:MARA VALE>'],
    ['Approver: Mara Vale Employee reference: 582931', 'Approver: <name:Mara Vale> Employee reference: <number:582931>'],
    ['By G. L. Rygg', 'By <name:G. L. Rygg>'],
    ['with E. M, Harvey there', 'with <name:E. M, Harvey> there'],
    ['John B. Smith left', '<name:John B. Smith> left'],
    ['approver: MaraVale', 'approver: <name:MaraVale>'],
    ['approver: Mara\u200BVale', 'approver: <name:MaraVale>'],
    ['approver: Ma\u200Bra Vale', 'approver: <name:Mara Vale>'],
    ['approver: Mara Griﬃn', 'approver: <name:Mara Griffin>'],
    ['Approver: Mara O´Neil', "Approver: <name:Mara O'Neil>"],
    ['Approver: Mara O`Neil', "Approver: <name:Mara O'Neil>"],
    ['Approver: Dr. Mara Vale', 'Approver: Dr. <name:Mara Vale>'],
    ['Approver: prof. Ing. Mara Vale', 'Approver: prof. Ing. <name:Mara Vale>'],
    ['Approver: Mrs Mara Vale', 'Approver: Mrs <name:Mara Vale>'],
    ['Approver: Dr G. L. Rygg', 'Approver: Dr <name:G. L. Rygg>'],
    ['Approver:    Mara    Vale', 'Approver:    <name:Mara    Vale>'],
    ['Approver: Mara Vale. Mara Vale™', 'Approver: <name:Mara Vale>. <name:Mara Vale>™'],
    // lists
    ['Approvers: Mara Vale, Jan Stone & Eva Novak.', 'Approvers: <name:Mara Vale>, <name:Jan Stone> & <name:Eva Novak>.'],
    ['signed by Mara Vale, Jan Stone, and Dr. Eva Novak', 'signed by <name:Mara Vale>, <name:Jan Stone>, and Dr. <name:Eva Novak>'],
    ['Contacts: Mara Vale,\nJan Stone', 'Contacts: <name:Mara Vale>,\n<name:Jan Stone>'],
    ['By G. L. Rygg and E. M, Harvey', 'By <name:G. L. Rygg> and <name:E. M, Harvey>'],
    ['by Mara Vale and Jan Stone. Jan Stone, Stone', 'by <name:Mara Vale> and <name:Jan Stone>. <name:Jan Stone>, <name:Stone>'],
    ['received by Mara Vale, 18 cartons and 2 boxes', 'received by <name:Mara Vale>, 18 cartons and 2 boxes'],
    ['received by Mara Vale and 18 cartons', 'received by <name:Mara Vale> and 18 cartons'],
    ['by Mara Vale, Reference Number: none', 'by <name:Mara Vale>, Reference Number: none'],
    ['by Mara Vale, Employees Jan Stone', 'by <name:Mara Vale>, Employees <name:Jan Stone>'],
    // longer names and particles
    ['Approver: Jan de Vries left', 'Approver: <name:Jan de Vries> left'],
    ['Approver: Ludwig van der Berg', 'Approver: <name:Ludwig van der Berg>'],
    ['Approver: Ana Maria da Silva Costa.', 'Approver: <name:Ana Maria da Silva Costa>.'],
    ['Approver: J. de Vries', 'Approver: <name:J. de Vries>'],
    ['Approver: Jan de Vries. Vries, Van, De, de', 'Approver: <name:Jan de Vries>. <name:Vries>, Van, De, de'],
    ['Approver: Ludwig Von Berg. Von', 'Approver: <name:Ludwig Von Berg>. Von'],
    ['Approver: Mara Vale de Contact', 'Approver: <name:Mara Vale> de Contact'],
    ['Approver: Mara Vale de facto', 'Approver: <name:Mara Vale> de facto'],
    ['Approver: Mara Vale   Date Received. mara vale, mara vale date', 'Approver: <name:Mara Vale   Date Received>. <name:mara vale>, <name:mara vale date>'],
    ['Approver: Jan de Vries Novak Date. jan de vries novak', 'Approver: <name:Jan de Vries Novak Date>. <name:jan de vries novak>'],
    // other occurrences of a name
    ['Approver: Mara Vale.\nMara\nVale agreed', 'Approver: <name:Mara Vale>.\n<name:Mara\nVale> agreed'],
    ['Approver: Mara Vale. MaraVale', 'Approver: <name:Mara Vale>. <name:MaraVale>'],
    ['Approver: MaraVale. Mara Vale, Vale', 'Approver: <name:MaraVale>. <name:Mara Vale>, <name:Vale>'],
    ['Approver: Mara Vale. Vale agreed', 'Approver: <name:Mara Vale>. <name:Vale> agreed'],
    // identifiers
    ['Employee reference: 582931.', 'Employee reference: <number:582931>.'],
    ['code 582931', 'code <number:582931>'],
    ['Ref. AB-12, then AB-12.', 'Ref. <number:AB-12>, then <number:AB-12>.'],
    ['Ref.AB-12', 'Ref.<number:AB-12>'],
    ['ID-4482', 'ID-<number:4482>'],
    ['Employee no. 4482', 'Employee no. <number:4482>'],
    ['account number: 1234 5678', 'account number: <number:1234 5678>'],
    ['Phone: +421 900 123 456.', 'Phone: +<number:421 900 123 456>.'],
    ['IBAN SK31 1200 0000 1987 4263 7541', 'IBAN <number:SK31 1200 0000 1987 4263 7541>'],
    ['Reference:\nAB-12', 'Reference:\n<number:AB-12>'],
    ['№582931', '№<number:582931>'],
    ['582931\u0002cartons', '<number:582931> cartons'],
    ['582931​cartons', '<number:582931> cartons'],
    ['ref​582931', 'ref <number:582931>'],
    // IBANs, valid ones also without a label
    ['Account number: GB29 NWBK 6016 1331 9268 19', 'Account number: <number:GB29 NWBK 6016 1331 9268 19>'],
    ['IBAN: gb29 nwbk 6016 1331 9268 19 was paid', 'IBAN: <number:gb29 nwbk 6016 1331 9268 19> was paid'],
    ['IBAN SK31 1200 0000 1987 4263 7541 paid by cash', 'IBAN <number:SK31 1200 0000 1987 4263 7541> paid by cash'],
    ['Account: gb29 nwbk 6016 1331 9268 18 paid', 'Account: <number:gb29 nwbk 6016 1331 9268 18> paid'],
    ['sent to GB29 NWBK 6016 1331 9268 19.', 'sent to <number:GB29 NWBK 6016 1331 9268 19>.'],
    ['sent to gb29nwbk60161331926819', 'sent to <number:gb29nwbk60161331926819>'],
    ['lot AB12 GB29 NWBK 6016 1331 9268 19', 'lot AB12 <number:GB29 NWBK 6016 1331 9268 19>'],
    // amounts
    ['EUR 480.', '<amount:EUR 480>.'],
    ['480 EUR', '<amount:480 EUR>'],
    ['€480', '<amount:€480>'],
    ['costs $1,200.50, paid', 'costs <amount:$1,200.50>, paid'],
    ['eur480', '<amount:eur480>'],
    ['EUR\u00A0480', '<amount:EUR 480>'],
    ['EUR\n480', '<amount:EUR\n480>'],
    ['480\nEUR', '<amount:480\nEUR>'],
    ['1 200 CZK', '<amount:1 200 CZK>'],
    ['EUR 480–500', '<amount:EUR 480-500>'],
    ['EUR 5 million', '<amount:EUR 5 million>'],
    ['ＥＵＲ ４８０', '<amount:EUR 480>'],
    ['in 1894 $530,000', 'in 1894 <amount:$530,000>'],
    ['18 USD 480', '<amount:18 USD 480>'], // ambiguous: nothing may stay readable
    ['480 US dollars', '<amount:480 US dollars>'],
    ['480 U.S. dollars', '<amount:480 U.S. dollars>'],
    ['480 US$.', '<amount:480 US$>.'],
    ['in 1894 US$530', 'in 1894 US<amount:$530>'],
    ['₨480', '<amount:₨480>'],
    // email
    ["Mail Mara.O'Neil@example.com", "Mail <email:Mara.O'Neil@example.com>"],
    ["Mail 'mara@example.com'", "Mail '<email:mara@example.com>'"],
    ['Mail mara.vale@example.co.uk.', 'Mail <email:mara.vale@example.co.uk>.'],
  ])('%j', (text, expected) => {
    expect(marked(text)).toBe(expected);
  });
});

describe('not protected', () => {
  test.each([
    '18 cartons',
    '2 business days',
    'report covers 1894-1898 and 2024',
    'page 12 of 34',
    '12 January 2020, 2020-01-12, 12/01/2020',
    '40%, 12.5 % and 5 per cent',
    '40½ inches',
    '40 pounds of fruit',
    'account receivable',
    'for your reference. 18 cartons came',
    'Employee reference: none',
    'Employee Reference Number: none',
    'Contact Phone Number',
    'approver: mara vale',
    'approver Mara',
    'Filename: Delivery Note',
    'Hold damaged cartons. Use the Quarantine Shelf.',
    'Ask EUR or CZK',
    'café Škoda',
    'approver: 18 cartons, 2 boxes and 3 crates',
    'ships de facto from van der to da',
    'sent to GB29 NWBK 6016 1331 9268 18',
    'lot AB12 were sent from this port',
  ])('%j', (text) => {
    expect(marked(text)).toBe(text);
  });

  test('an identifier that looks like a year is masked only at its label', () => {
    expect(marked('ID: 1995. In 1995')).toBe('ID: <number:1995>. In 1995');
  });

  test('a short identifier is masked only at its label', () => {
    expect(marked('ID: 18. Then 18 cartons')).toBe('ID: <number:18>. Then 18 cartons');
  });
});

describe('normalizeText', () => {
  test.each<[string, string]>([
    ['Griﬃn', 'Griffin'],
    ['40½ x² ①', '40½ x² ①'],
    ['Škoda Čaj', 'Škoda Čaj'],
    ['S\u030Ckoda', 'Škoda'],
    ['Ma\u200Bra\u200D \uFEFFVa\u00ADle\u2060', 'Mara Vale'],
    ['EUR\u0000480', 'EUR 480'],
    ['a\u0085b', 'a\nb'],
    ['№5 ₨480 ™', '№5 ₨480 ™'],
    ['18​cartons, a​1, 1​2', '18cartons, a1, 12'],
    ['O´Neil O`Neil', "O'Neil O'Neil"],
    ['[name-1] [Amount‑2] ［email-３］ [name]', '(name-1) (Amount-2) (email-3) [name]'],
    ['a\u00A0b\u202Fc', 'a b c'],
    ['1894–1898 — −5', '1894-1898 - -5'],
    ['‘a’ “b” „c“', '\'a\' "b" "c"'],
    ['a\n\tb\r\n', 'a\n\tb\r\n'],
  ])('%j → %j', (text, expected) => {
    expect(normalizeText(text)).toBe(expected);
  });
});

describe('detectQuestionNames', () => {
  test.each<[string, string[]]>([
    ['Did Mara Vale approve it?', ['Mara Vale']],
    ['Mara Vale approved it?', ['Mara Vale']],
    ['Is it late? Did Škoda Čaj sign?', ['Škoda Čaj']],
    ['Will Smith approved it?', ['Will Smith']],
    ['Did Vale approve it?', []],
    ['Who approved it?', []],
    ['Is Employee Mara Vale the approver?', ['Mara Vale']],
    ['Did Dr Mara Vale sign?', ['Mara Vale']],
    ['Ask Approver Vale', ['Ask', 'Vale']],
    ['Did Jan de Vries approve it?', ['Jan de Vries']],
    ['Is Ludwig van der Berg here?', ['Ludwig van der Berg']],
    ['Did de Vries sign?', ['de Vries']],
    ['Ships from Los Angeles', ['Los Angeles']],
  ])('%j', (text, expected) => {
    expect(detectQuestionNames(text).map(({ start, end }) => text.slice(start, end))).toEqual(expected);
  });
});

test('mergeSpans: the longest span decides the type, and no edge is left out', () => {
  expect(
    mergeSpans([
      { start: 4, end: 12, type: 'amount' },
      { start: 0, end: 6, type: 'name' },
      { start: 12, end: 13, type: 'email' },
    ]),
  ).toEqual([
    { start: 0, end: 12, type: 'amount' },
    { start: 12, end: 13, type: 'email' },
  ]);
});

test('a page list yields the document values', () => {
  const { pages, values } = detectDocument([{ text: 'Approver: Mara Vale' }, { text: 'Ref AB-12. Mara Vale' }]);
  expect(values).toEqual({ names: ['Mara Vale'], identifiers: ['AB-12'], commonWords: new Set() });
  expect(pages[1]?.spans).toHaveLength(2);
});

test('full names only: single words do not match', () => {
  const find = createMatcher({ names: [], identifiers: [] }, ['Mara Vale']);
  expect(find('Mara and Vale')).toEqual([]);
  expect(find('mara vale')).toHaveLength(1);
  expect(find('Maraval Valerie MaraVales')).toEqual([]);
});

test.each<[string, string]>([
  ['digits', '1'],
  ['spaces', ' '],
  ['label and spaces', `name${' '.repeat(60)}`],
  ['hyphenated labels', 'id-'],
  ['hyphenated names', 'Name-'],
  ['names', 'by Aa Bb Cc '],
  ['letters', 'A'],
  ['initials', 'A. '],
  ['digit groups', '111 '],
  ['ranges', '1-1 '],
  ['currencies', '$ '],
  ['lists', 'Aa Bb, '],
  ['labelled lists', 'by Aa Bb, Approvers Cc Dd and '],
  ['particles', 'Aa de '],
  ['particles only', 'by de '],
  ['IBANs', 'GB29 NWBK '],
  ['zero-width', 'a\u200B1'],
  ['titles', 'by Dr. '],
  ['at signs', 'a@'],
  ['dots', 'a.'],
  ['colons', 'id:('],
  ['combining marks', '\u0301'],
  ['ligatures', 'ﬃ'],
])('linear time on repeated %s', (_, unit) => {
  const time = (length: number) => {
    const input = unit.repeat(Math.ceil(length / unit.length));
    const start = performance.now();
    detectDocument([{ text: normalizeText(input) }]);
    return performance.now() - start;
  };
  // Quadratic behaviour on this size would take minutes.
  expect(time(1_000_000)).toBeLessThan(10_000);
}, 60_000);

test('detection is stateless', () => {
  const text = 'Approver: Mara Vale, EUR 480';
  expect(detectText(text)).toEqual(detectText(text));
});

test.each([
  // The next column is not part of the name, whose other mentions must still be found.
  ['Approver: Mara Vale     Date received. then mara vale', 'Approver: <name:Mara Vale     Date> received. then <name:mara vale>'],
  ['Ref: Emp\u200B4482', 'Ref: <number:Emp4482>'],
  ['Ref: A1\u200BB2', 'Ref: <number:A1B2>'],
  ['582931\u200Bcartons', '<number:582931> cartons'],
  ['582\u0000931 and 582\u200B931', '<number:582931> and <number:582931>'],
  ['582\uFE0F\uFE0F931', '<number:582931>'],
  ['58\u200B2931\u200Bcartons', '<number:582931> cartons'],
  ['48\u00000 EUR', '<amount:480 EUR>'],
  ['Approver: Mara O｀Neil', "Approver: <name:Mara O'Neil>"],
])('clean-up and columns keep %j masked', (text, expected) => {
  expect(marked(text)).toBe(expected);
});

test('clean-up stays linear on long invisible runs', () => {
  const start = performance.now();
  for (const run of ['\u200B', '\uFE0F', '\u0000', '1\u200B', 'a\uFE0F']) normalizeText(`1${run.repeat(200_000)}a`);
  expect(performance.now() - start).toBeLessThan(3000);
});

test.each([
  ['APPROVERS: MARA VALE AND JAN STONE', 'APPROVERS: <name:MARA VALE> AND <name:JAN STONE>'],
  ['Approved By: Mara Vale And Jan Stone', 'Approved By: <name:Mara Vale> And <name:Jan Stone>'],
  ['Approvers: Mara, Jan Vale', 'Approvers: Mara, <name:Jan Vale>'],
  ['Approved by Mara and Jan Vale', 'Approved by Mara and <name:Jan Vale>'],
  ['Approvers: Mara Vale, Stone, Jan Novak', 'Approvers: <name:Mara Vale>, Stone, <name:Jan Novak>'],
  ['Approvers: Mara Vale, PhD, Jan Stone', 'Approvers: <name:Mara Vale>, PhD, <name:Jan Stone>'],
  ['Approver: Mara Vale And', 'Approver: <name:Mara Vale> And'],
  ['Approver: Anders Anderson', 'Approver: <name:Anders Anderson>'],
])('a list is searched to its end: %s', (text, expected) => {
  expect(marked(text)).toBe(expected);
});

test.each(['by A, ', 'by Mara and ', 'By, ', 'Mara, '])('long lists stay linear: %j', (item) => {
  const start = performance.now();
  detectText(`by ${item.repeat(100_000)}`);
  expect(performance.now() - start).toBeLessThan(3000);
});

describe('a word that its document also uses in lowercase is not masked on its own (D14)', () => {
  test.each([
    ['see B. Oranges. Oranges and oranges', 'see <name:B. Oranges>. Oranges and oranges'],
    ['by G. L. Vale. Vale. In the vale', 'by <name:G. L. Vale>. Vale. In the vale'], // the accepted exception
    // Not evidence of an ordinary word:
    ['by G. L. Vale. Vale. g. l. vale', 'by <name:G. L. Vale>. <name:Vale>. <name:g. l. vale>'],
    ['by G. L. Vale. Vale. g.l.vale@x.cz', 'by <name:G. L. Vale>. <name:Vale>. <email:g.l.vale@x.cz>'],
    ['by G. L. Vale. Vale. vale.example.com', 'by <name:G. L. Vale>. <name:Vale>. vale.example.com'],
    ['by G. L. Vale. Vale. /home/vale', 'by <name:G. L. Vale>. <name:Vale>. /home/vale'],
    ['by G. L. Vale. Vale. inter-\nvale', 'by <name:G. L. Vale>. <name:Vale>. inter-\nvale'],
    ['by G. L. Vale. Vale and VALE', 'by <name:G. L. Vale>. <name:Vale> and <name:VALE>'],
    // Full names are never shown, in any form:
    ['Approver: Grace Brown. Brown, Grace. A grace period, brown sugar', 'Approver: <name:Grace Brown>. <name:Brown>, <name:Grace>. A grace period, brown sugar'],
    ['Approver: Grace Brown. Grace Anne Brown. A grace period, brown sugar', 'Approver: <name:Grace Brown>. <name:Grace> Anne <name:Brown>. A grace period, brown sugar'],
    ['Approved by Ed Brown. Brown, Ed. The boxes were brown', 'Approved by <name:Ed Brown>. <name:Brown>, Ed. The boxes were brown'],
    ['Approver: MaraVale. Vale, Mara. In the vale with mara', 'Approver: <name:MaraVale>. <name:Vale>, <name:Mara>. In the vale with mara'],
    ['Approver: Jan van der Berg. Jan Berg. jan, berg', 'Approver: <name:Jan van der Berg>. <name:Jan> <name:Berg>. jan, berg'],
  ])('%s', (text, expected) => {
    expect(marked(text)).toBe(expected);
  });
});

test.each([
  ['U.S. Department of Agriculture. The Department', 'U.S. Department of Agriculture. The Department'],
  ['the U. S. DEPT. of', 'the U. S. DEPT. of'],
  ['U.S. Government Printing', 'U.S. Government Printing'],
  ['U. S. Grant', '<name:U. S. Grant>'],
  ['Approver: U.S. Department', 'Approver: <name:U.S. Department>'],
  ['U.S. Departmentson', '<name:U.S. Departmentson>'],
])('US agencies are not names: %s', (text, expected) => {
  expect(marked(text)).toBe(expected);
});
