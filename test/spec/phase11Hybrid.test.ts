import { describe, expect, test, vi } from 'vitest';
import { answerQuestion } from '../../src/answer/service.ts';
import type { Identity } from '../../src/auth/registry.ts';
import type { Page } from '../../src/ingest/extractPages.ts';
import { noEmbeddings, type Embed } from '../../src/llm/embeddings.ts';
import { noNames } from '../../src/privacy/ner.ts';
import { search, type Chunk } from '../../src/search/bm25.ts';
import { fuse, hybridSearch } from '../../src/search/hybrid.ts';
import { createDocumentStore, type DocumentMeta } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';

const SHARED: DocumentMeta = { visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' };
const operator: Identity = { userId: 'op-101', role: 'operator' };
const reviewer: Identity = { userId: 'rev-201', role: 'reviewer' };
const pagesOf = (...texts: string[]): Page[] => texts.map((text, i) => ({ pageNumber: i + 1, text, source: 'text' }));
const constant = (...v: number[]): Embed => async (texts) => texts.map(() => Float32Array.from(v));

describe('SPEC §5 hybrid search, gaps beyond unit tests', () => {
  test('RRF and lists: each list is cut to 20, the result to K = 6', () => {
    const store = createDocumentStore();
    const docs = Array.from({ length: 30 }, () => store.add(SHARED, pagesOf('crate crate')));
    for (const d of docs) d.chunks[0]!.vector = Float32Array.from([1, 0]);
    const hits = hybridSearch('crate', Float32Array.from([1, 0]), docs, operator);
    expect(hits).toHaveLength(6);
    const chunks = (n: number) => Array.from({ length: n }, (_, i) => ({ chunkId: `c${i}` }) as Chunk);
    expect(fuse([chunks(3)]).map((h) => h.score)).toEqual([1 / 61, 1 / 62, 1 / 63]);
  });

  test('all-zero question vector and empty documents find nothing, without throwing', () => {
    const store = createDocumentStore();
    const empty = store.add(SHARED, []);
    const blank = store.add(SHARED, pagesOf('', '   '));
    const doc = store.add(SHARED, pagesOf('crates'));
    doc.chunks[0]!.vector = Float32Array.from([0, 0]);
    expect(hybridSearch('zzz', Float32Array.from([0, 0]), [empty, blank, doc], operator)).toEqual([]);
    expect(hybridSearch('zzz', Float32Array.from([1, 0]), [empty, blank, doc], operator)).toEqual([]);
  });

  test('empty documents and pages without chunks can be uploaded with embeddings', async () => {
    const store = createDocumentStore();
    const calls: number[] = [];
    const embed: Embed = async (texts) => (calls.push(texts.length), texts.map(() => Float32Array.from([1])));
    const empty = await store.addEmbedded(SHARED, [], [], embed);
    const blank = await store.addEmbedded(SHARED, pagesOf('', 'crates'), [], embed);
    expect(empty.chunks).toEqual([]);
    expect(blank.chunks.every((c) => c.vector)).toBe(true);
  });

  test('a document without vectors is still answered by BM25 when named by documentId', async () => {
    const store = createDocumentStore();
    const bare = store.add(SHARED, pagesOf('Damaged crates are held.')); // no vectors
    const model = new StubAnswerModel({ supported: false, answers: [], citations: [] });
    const embed = constant(1, 0);
    const result = await answerQuestion({ store, model, detectNames: noNames, embed }, operator, {
      question: 'damaged crates',
      documentId: bare.documentId,
    });
    expect(result).toMatchObject({ audit: { modelCalled: true } });
    // No vector: a vector-only question finds nothing there.
    const none = await answerQuestion({ store, model, detectNames: noNames, embed }, operator, {
      question: 'unrelated words',
      documentId: bare.documentId,
    });
    expect(none).toMatchObject({ status: 'needs_review', audit: { modelCalled: false } });
  });

  test('the question is embedded once per request', async () => {
    const store = createDocumentStore();
    store.add(SHARED, pagesOf('Damaged crates are held.'));
    let calls = 0;
    const embed: Embed = async (t) => (calls++, t.map(() => Float32Array.from([1])));
    await answerQuestion({ store, model: new StubAnswerModel(), detectNames: noNames, embed }, reviewer, { question: 'damaged crates' });
    expect(calls).toBe(1);
  });

  test('noEmbeddings: answering is identical to plain BM25', async () => {
    const store = createDocumentStore();
    const doc = await store.addEmbedded(SHARED, pagesOf('Damaged crates are held.'), [], noEmbeddings);
    expect(doc.chunks[0]!.vector).toHaveLength(0);
    for (const role of [operator, reviewer]) {
      const permitted = store.listAccessible(role);
      for (const q of ['damaged crates', 'nothing']) {
        const qv = (await noEmbeddings([q as never]))[0];
        expect(hybridSearch(q, qv, permitted, role)).toEqual(search(q, permitted, role));
      }
    }
  });

  test('a name revealed only by a third upload re-masks chunks of the first', async () => {
    const store = createDocumentStore();
    const inputs: string[][] = [];
    const embed: Embed = async (t) => (inputs.push([...t]), t.map(() => Float32Array.from([1])));
    await store.addEmbedded(SHARED, pagesOf('Mara Vale confirmed.'), [], embed);
    await store.addEmbedded(SHARED, pagesOf('Other page.'), [], embed);
    await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale'), [], embed);
    // Re-embedding runs in the background after the upload has replied (D16).
    await vi.waitFor(() => expect(inputs.at(-1)).toEqual(['[name] confirmed.']));
    expect(inputs.flat().join()).not.toContain('Approved by: Mara');
  });

  test('chunk vectors are one per chunk, independent of who asks', async () => {
    const store = createDocumentStore();
    const doc = await store.addEmbedded(SHARED, pagesOf('Damaged crates are held.'), [], constant(1, 0));
    const ids = (u: Identity) => hybridSearch('x', Float32Array.from([1, 0]), store.listAccessible(u), u).map((h) => h.chunk.chunkId);
    expect(ids(operator)).toEqual(ids(reviewer));
    expect(ids(operator)).toEqual([doc.chunks[0]!.chunkId]);
  });
});
