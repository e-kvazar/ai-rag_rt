import { describe, expect, test } from 'vitest';
import type { Page } from '../../src/ingest/extractPages.ts';
import type { DetectedPage } from '../../src/privacy/detector.ts';
import { chunkDocument, indexDocument, search, tokenize } from '../../src/search/bm25.ts';
import { createDocumentStore } from '../../src/store/documents.ts';

const pages = (...texts: string[]): (Page & DetectedPage)[] =>
  texts.map((text, i) => ({ pageNumber: i + 1, text, source: 'text', spans: [], document: { names: [], texts, unprotected: texts } }));
const REV = { role: 'reviewer' } as const;
const doc = (id: string, ...texts: string[]) => ({ pages: pages(...texts), chunks: indexDocument(id, pages(...texts)), protectedValues: { names: [], identifiers: [] } });

describe('SPEC 5 BM25 formula (hand computed)', () => {
  test('scores match k1=1.2, b=0.75, idf=ln(1+(N-df+0.5)/(df+0.5))', () => {
    // chunks: A "cat dog" (len 2), B "cat cat bird" (len 3), C "fish" (len 1); avg = 2; N = 3
    const docs = [doc('d1', 'cat dog'), doc('d2', 'cat cat bird'), doc('d3', 'fish')];
    const idf = Math.log(1 + (3 - 2 + 0.5) / (2 + 0.5)); // df(cat)=2
    const s = (tf: number, len: number) => (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * len) / 2));
    const hits = search('cat', docs, REV);
    expect(hits.map((h) => h.chunk.documentId)).toEqual(['d2', 'd1']);
    expect(hits[0]!.score).toBeCloseTo(s(2, 3), 10);
    expect(hits[1]!.score).toBeCloseTo(s(1, 2), 10);
  });

  test('single-chunk corpus still scores > 0', () => {
    const hits = search('cat', [doc('d1', 'cat dog')], REV);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.score).toBeGreaterThan(0);
  });

  test('duplicate query terms do not double the score; top K = 6; zero-score dropped', () => {
    const docs = Array.from({ length: 10 }, (_, i) => doc(`d${i}`, `cat word${i}`));
    docs.push(doc('none', 'zebra'));
    expect(search('cat', docs, REV)).toHaveLength(6);
    expect(search('cat cat', docs, REV)[0]!.score).toBeCloseTo(search('cat', docs, REV)[0]!.score, 12);
    expect(search('unicorn', docs, REV)).toEqual([]);
    expect(search('cat', [], REV)).toEqual([]);
  });
});

describe('SPEC 5 statistics only over searched documents', () => {
  test('forbidden documents have zero effect; single-doc search equals stats of that doc only', () => {
    const store = createDocumentStore();
    const shared = { visibility: 'shared', allowedUserIds: [], uploadedBy: 'x' } as const;
    const a = store.add(shared, pages('cat dog bird', 'dog fish'));
    const hidden = store.add({ ...shared, visibility: 'reviewer' }, pages('cat cat cat cat', 'cat cat cat cat cat cat cat cat'));
    const op = { userId: 'op-101', role: 'operator' } as const;
    const rev = { userId: 'rev-201', role: 'reviewer' } as const;
    const opList = store.listAccessible(op);
    expect(opList.map((d) => d.documentId)).toEqual([a.documentId]);
    // identical to a corpus built from document a alone
    expect(search('cat dog', opList, op)).toEqual(search('cat dog', [doc('x', 'cat dog bird', 'dog fish')], op).map((h) => ({ ...h, chunk: { ...h.chunk, documentId: a.documentId, chunkId: h.chunk.chunkId.replace('x', a.documentId) } })));
    // documentId-scoped search == searching [that doc] only, differs from the all-docs scores
    const all = store.listAccessible(rev);
    expect(all).toHaveLength(2);
    const scoped = search('cat', [a], rev);
    const wide = search('cat', all, rev);
    expect(scoped[0]!.score).not.toBeCloseTo(wide.find((h) => h.chunk.documentId === a.documentId)!.score, 6);
    expect(scoped.every((h) => h.chunk.documentId === a.documentId)).toBe(true);
    expect(hidden.documentId).not.toBe(a.documentId);
  });
});

describe('SPEC 5 tokenizer', () => {
  test.each<[string, string[]]>([
    ['1894–1898', ['1894', '1898']],
    ['1894-1898', ['1894', '1898']],
    ['EUR 480.', ['eur', '480']],
    ['EUR480', ['eur480']],
    ['The Čaj and Škoda', ['čaj', 'škoda']],
    ['café', ['café']],
    ['café', ['café'.normalize('NFKC')]],
    ["John's box", ['john', 'box']],
    ['well-known', ['well', 'known']],
    ['', []],
    ['the of and', []],
  ])('tokenize(%j)', (input, expected) => {
    expect(tokenize(input)).toEqual(expected);
  });

  test('question and text stem the same way', () => {
    expect(tokenize('Cartons were delivered')).toEqual(tokenize('carton delivered'));
    expect(tokenize('Handling')).toEqual(tokenize('handle'));
    expect(tokenize('LOWER')).toEqual(tokenize('lower'));
  });
});

describe('SPEC 5 chunk invariants (generated pages)', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const gen = (words: number) => {
    let t = rnd() < 0.5 ? '  \n' : '';
    for (let i = 0; i < words; i++) t += `w${i}${rnd() < 0.2 ? 'é' : ''}${['  ', ' ', '\n', '\t\n '][Math.floor(rnd() * 4)]}`;
    return t;
  };
  const counts = [0, 1, 5, 29, 30, 31, 89, 90, 91, 119, 120, 121, 149, 150, 151, 209, 210, 211, 400, 777];

  test.each(counts)('%i words per page', (n) => {
    const texts = [gen(n), gen(n + 7)];
    const chunks = chunkDocument('doc-t', pages(...texts));
    for (const c of chunks) {
      const t = texts[c.page - 1]!;
      expect(c.text).toBe(t.slice(c.start, c.end));
      expect(c.text).toBe(c.text.trim());
      expect(c.text.split(/\s+/).length).toBeLessThanOrEqual(120);
      expect(c.start).toBeGreaterThanOrEqual(0);
      expect(c.end).toBeLessThanOrEqual(t.length);
      expect(c.documentId).toBe('doc-t');
    }
    expect(new Set(chunks.map((c) => c.chunkId)).size).toBe(chunks.length);
    texts.forEach((t, pi) => {
      const mine = chunks.filter((c) => c.page === pi + 1);
      // coverage of every non-space char
      for (const m of t.matchAll(/\S/g)) {
        expect(mine.some((c) => m.index! >= c.start && m.index! < c.end)).toBe(true);
      }
      // overlap ~30 words between consecutive chunks
      for (let i = 1; i < mine.length; i++) {
        const prev = mine[i - 1]!, cur = mine[i]!;
        expect(cur.start).toBeGreaterThan(prev.start);
        const overlapWords = t.slice(cur.start, prev.end).split(/\s+/).filter(Boolean).length;
        expect(overlapWords).toBe(30);
      }
    });
  });

  test('page numbers are 1-based and chunks never cross pages', () => {
    const chunks = chunkDocument('d', pages('alpha beta', 'gamma', 'delta'));
    expect(chunks.map((c) => [c.page, c.text])).toEqual([[1, 'alpha beta'], [2, 'gamma'], [3, 'delta']]);
  });
});
