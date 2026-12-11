import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test } from 'vitest';
import type { Page } from '../../src/ingest/extractPages.ts';
import { detectDocument } from '../../src/privacy/detector.ts';
import { chunkDocument, indexDocument, search, tokenize } from '../../src/search/bm25.ts';
import { createDocumentStore, type DocumentStore } from '../../src/store/documents.ts';

const REV = { userId: 'rev-201', role: 'reviewer' } as const;
const REV2 = { userId: 'rev-202', role: 'reviewer' } as const;
const OP = { userId: 'op-101', role: 'operator' } as const;

const SHARED = { visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' } as const;
const RESTRICTED = { visibility: 'reviewer', allowedUserIds: ['rev-201'], uploadedBy: 'rev-201' } as const;

const pagesOf = (...texts: string[]): Page[] =>
  texts.map((text, i) => ({ pageNumber: i + 1, text, source: 'text' }));

const fixture = (name: string): Page[] =>
  (
    JSON.parse(readFileSync(new URL(`../fixtures/${name}.pages.json`, import.meta.url), 'utf8')) as Omit<Page, 'source'>[]
  ).map((page) => ({ ...page, source: 'text' }));

const doc = (documentId: string, ...texts: string[]) => {
  const { pages, values } = detectDocument(pagesOf(...texts));
  return { pages, chunks: indexDocument(documentId, pages), protectedValues: values };
};

const COST = 'What is the internal handling cost?';
const QUESTIONS: [question: string, page: number][] = [
  ['Who approved the delivery and what is their employee reference?', 1],
  ['How many cartons were received?', 1],
  ['How long should damaged cartons be held?', 2],
];

describe('access', () => {
  let store: DocumentStore;
  let deliveryId: string;

  beforeEach(() => {
    store = createDocumentStore();
    deliveryId = store.add(SHARED, fixture('delivery-note')).documentId;
  });

  test('only the allowed reviewer finds the review note', () => {
    const { documentId } = store.add(RESTRICTED, fixture('review-note'));
    const found = (user: typeof REV | typeof REV2 | typeof OP) =>
      search(COST, store.listAccessible(user), user).map((hit) => hit.chunk.documentId);

    expect(found(REV)[0]).toBe(documentId);
    for (const user of [REV2, OP]) {
      expect(found(user)).toEqual([deliveryId]); // page 2, "Handling instructions"
    }
  });

  test('a forbidden document does not influence hits or scores', () => {
    const results = () =>
      [REV2, OP].map((user) =>
        [COST, ...QUESTIONS.map(([question]) => question)].map((question) =>
          search(question, store.listAccessible(user), user),
        ),
      );
    const before = results();
    const revBefore = search(COST, store.listAccessible(REV), REV);
    store.add(RESTRICTED, fixture('review-note'));

    expect(results()).toEqual(before);
    expect(search(COST, store.listAccessible(REV), REV)).not.toEqual(revBefore); // the setup can fail
  });

  test('one document uses only its own statistics', () => {
    const alone = search(COST, store.listAccessible(REV), REV);
    const { documentId } = store.add(RESTRICTED, fixture('review-note'));
    const delivery = store.getAccessible(REV, deliveryId)!;

    expect(search(COST, [delivery], REV)).toEqual(alone);
    expect(search(COST, store.listAccessible(REV), REV).filter((hit) => hit.chunk.documentId !== documentId)).not.toEqual(alone);
  });
});

describe('ranking', () => {
  test.each(QUESTIONS)('%s → page %i', (question, page) => {
    const store = createDocumentStore();
    store.add(RESTRICTED, fixture('review-note'));
    const { documentId } = store.add(SHARED, fixture('delivery-note'));
    expect(search(question, store.listAccessible(REV), REV)[0]?.chunk).toMatchObject({ documentId, page });
  });

  test('scores follow SPEC §5', () => {
    const hits = search('carton', [doc('a', 'carton carton shelf', 'shelf')], REV);
    // N=2, df=1, tf=2, length 3, average length 2
    const expected = (Math.log(2) * 2 * 2.2) / (2 + 1.2 * (0.25 + (0.75 * 3) / 2));
    expect(hits.map((hit) => hit.score)).toEqual([expect.closeTo(expected, 10)]);
  });

  test('year ranges tell two editions apart', () => {
    const edition = (years: string) => `Statistical report on wheat imports, edition ${years}. Imports rose steadily.`;
    const documents = [doc('old', edition('1893–1897')), doc('new', edition('1894–1898'))];
    const top = (question: string) => search(question, documents, REV)[0]?.chunk.documentId;

    expect(top('What do wheat imports show for 1894–1898?')).toBe('new');
    expect(top('What do wheat imports show for 1893-1897?')).toBe('old');
  });

  test('a single-chunk document is findable', () => {
    expect(search('cartons', [doc('a', 'carton')], REV)).toHaveLength(1);
  });

  test.each(['What is the?', '', '?!', 'zebra'])('no hits for %j', (question) => {
    expect(search(question, [doc('a', 'What is the carton')], REV)).toEqual([]);
  });

  test('no hits without documents or text', () => {
    expect(search('carton', [], REV)).toEqual([]);
    expect(search('carton', [doc('a', ' ', 'the')], REV)).toEqual([]);
  });

  test('ties keep document then page order, and k limits them', () => {
    const a = doc('a', 'carton', 'carton', 'carton', 'carton');
    const b = doc('b', 'carton', 'carton', 'carton', 'carton');
    const order = (documents: (typeof a)[], k?: number) =>
      search('carton', documents, REV, k === undefined ? {} : { k }).map(({ chunk }) => `${chunk.documentId}${chunk.page}`);

    expect(order([a, b])).toEqual(['a1', 'a2', 'a3', 'a4', 'b1', 'b2']);
    expect(order([b, a], 5)).toEqual(['b1', 'b2', 'b3', 'b4', 'a1']);
    expect(order([a], 10)).toHaveLength(4);
  });
});

describe('chunkDocument', () => {
  const words = (count: number) => Array.from({ length: count }, (_, i) => `w${i}`).join(' ');
  const ranges = (text: string) =>
    chunkDocument('d', pagesOf(text)).map((chunk) => {
      const parts = chunk.text.split(/\s+/);
      return [parts[0], parts.at(-1)];
    });

  test.each<[number, [string, string][]]>([
    [1, [['w0', 'w0']]],
    [120, [['w0', 'w119']]],
    [121, [['w0', 'w119'], ['w90', 'w120']]],
    [210, [['w0', 'w119'], ['w90', 'w209']]], // a third chunk would be all overlap
    [211, [['w0', 'w119'], ['w90', 'w209'], ['w180', 'w210']]],
  ])('%i words', (count, expected) => {
    expect(ranges(words(count))).toEqual(expected);
  });

  test('a few words over the overlap still make only one chunk', () => {
    expect(ranges(words(31))).toEqual([['w0', 'w30']]);
  });

  test('never crosses a page and skips blank pages', () => {
    const chunks = chunkDocument('d', pagesOf('one', '', ' \n\t', 'four'));
    expect(chunks.map(({ page, text }) => [page, text])).toEqual([[1, 'one'], [4, 'four']]);
  });

  test('text is an exact slice of the page, with unique chunk ids', () => {
    const text = `\n  😀 𝒜 line\r\n\n${Array.from({ length: 300 }, (_, i) => `𝒲${i}é`).join(' \n')}\n 😀\n`;
    const chunks = chunkDocument('d', pagesOf(text, text));
    expect(chunks.length).toBe(8);
    for (const chunk of chunks) {
      expect(chunk.text).toBe(text.slice(chunk.start, chunk.end));
      expect(chunk.text).toBe(chunk.text.trim());
      expect(chunk.text).toContain('\n');
    }
    expect(chunks[0]?.start).toBe(3);
    expect(chunks[3]?.end).toBe(text.length - 1);
    expect(new Set(chunks.map((chunk) => chunk.chunkId)).size).toBe(8);
  });
});

describe('tokenize', () => {
  test.each<[string, string[]]>([
    ['', []],
    ['What is the', []],
    ['1894–1898', ['1894', '1898']],
    ['EUR 1,250.50', ['eur', '1', '250', '50']],
    ['AB12ed 100s', ['ab12ed', '100s']],
    ['ŽLUŤOUČKÝ kůň', ['žluťoučký', 'kůň']],
    ['été', ['été']],
    ["Vale's", ['vale']],
  ])('%j', (text, expected) => {
    expect(tokenize(text)).toEqual(expected);
  });

  test.each([
    'approve approved approver approving approves',
    'carton cartons',
    'handle handling handled handles',
    'import imports imported',
    'delivery deliveries',
    'day days',
    'box boxes',
    'ship shipped shipping',
    'damage damaged',
    'receive received',
    'supply supplied',
  ])('conflates: %s', (text) => {
    expect(new Set(tokenize(text)).size).toBe(1);
  });

  test.each([
    'import important',
    'day daily',
    'number numb',
    'speed spe',
    'spring spr',
    'status statue',
    'business busy',
    'note not',
    'red r',
    'organ organic',
  ])('keeps apart: %s', (text) => {
    expect(new Set(tokenize(text)).size).toBe(2);
  });
});

test('a page without spaces is still split into bounded chunks', () => {
  const text = '\u{1f600}'.repeat(20_000);
  const chunks = chunkDocument('doc-1', [{ pageNumber: 1, text, source: 'text' }]);
  expect(chunks.length).toBeGreaterThan(1);
  for (const chunk of chunks) {
    expect([...chunk.text].length).toBeLessThanOrEqual(120 * 64);
    expect(chunk.text).toBe(text.slice(chunk.start, chunk.end));
    expect(chunk.text).not.toMatch(/\p{Cs}/u); // no split surrogate pair
  }
  expect(chunks.at(-1)?.end).toBe(text.length);
});

describe('protected values', () => {
  const documents = [doc('a', 'Approver: Mara Vale, cost EUR 480, ref 582931, mail m@vale.cz. Vale agreed.', 'carton')];

  test.each(['Mara', 'Vale', 'mara vale', '480', 'EUR', '582931', 'vale.cz'])('an operator gets no hit for %s', (guess) => {
    expect(search(guess, documents, OP)).toEqual([]);
    expect(search(guess, documents, REV)).toHaveLength(1);
  });

  // SPEC §5: labelled in one document only, so another one has it in its searchable text.
  const spread = [
    doc('a', 'Approver: Mara Vale, ref AB-12. Contact: EvaBrown'),
    doc('b', 'Vale met MaraVale, mara vale and Eva Brown about box AB-12.'),
  ];
  test.each(['Vale', 'vale', 'MARA VALE', 'MaraVale', 'Eva', 'brown', 'AB-12', 'ab 12'])('an operator gets no hit in another document for %s', (guess) => {
    for (const options of [{}, { documentId: 'b' }]) {
      expect(search(guess, spread, OP, options)).toEqual([]);
      expect(search(guess, spread, REV, options).length).toBeGreaterThan(0);
      expect(search(`${guess} box`, spread, OP, options)).toEqual(search('box', spread, OP, options));
    }
    expect(search('box', spread, OP)).toHaveLength(1); // the setup can fail
  });

  // Olive Green and 412-87 are protected in the first document, but these words are readable.
  test.each(['green', '412', 'shelf'])('an operator finds the readable word %s', (word) => {
    const documents = [
      doc('a', 'Approver: Olive Green. Reference: 412-87.'),
      doc('b', 'Use the green shelf for 412 cartons'),
    ];
    expect(search(word, documents, OP).map((hit) => hit.chunk.documentId)).toEqual(['b']);
    expect(search(word, documents, OP, { documentId: 'b' })).toHaveLength(1);
  });

  test.each(['mara', 'vale'])('%s: labelled only in the second document', (word) => {
    const documents = [doc('a', 'Then Mara Vale left.'), doc('b', 'Approver: Mara Vale')];
    expect(search(word, documents, OP)).toEqual([]);
    expect(search(word, documents, OP, { documentId: 'a' })).toEqual([]);
  });

  test('a search of one document uses only its statistics', () => {
    const [a, b] = [doc('a', 'carton shelf', 'carton'), doc('b', 'carton carton')];
    expect(search('carton', [a, b], REV, { documentId: 'a' })).toEqual(search('carton', [a], REV));
    expect(search('carton', [a, b], REV, { documentId: 'c' })).toEqual([]);
  });

  test('an operator finds a value by its type', () => {
    for (const type of ['name', 'number', 'amount', 'email']) expect(search(type, documents, OP)).toHaveLength(1);
  });

  test('operator scores do not depend on the values', () => {
    const scores = (text: string) => search('cost carton', [doc('a', text, 'carton cost')], OP).map((hit) => hit.score);
    expect(scores('cost EUR 1')).toEqual(scores('cost EUR 480.50 million'));
    expect(scores('cost EUR 1')).not.toEqual(scores('cost')); // the setup can fail
  });

  test('a value cut by a chunk boundary is hidden in both chunks', () => {
    const words = (count: number) => Array.from({ length: count }, (_, i) => `w${i}`).join(' ');
    const split = [doc('a', `${words(118)} approver: Mara Vale ${words(60)}`)];
    expect(split[0]!.chunks[0]!.text).toMatch(/Mara$/);
    expect(search('mara', split, REV).length).toBeGreaterThan(0);
    expect(search('mara vale', split, OP)).toEqual([]);
  });
});
