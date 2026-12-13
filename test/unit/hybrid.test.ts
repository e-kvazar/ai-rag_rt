import { describe, expect, test, vi } from 'vitest';
import { answerQuestion } from '../../src/answer/service.ts';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry, type Identity } from '../../src/auth/registry.ts';
import type { Page } from '../../src/ingest/extractPages.ts';
import type { Embed } from '../../src/llm/embeddings.ts';
import { noNames } from '../../src/privacy/ner.ts';
import { search, type Chunk } from '../../src/search/bm25.ts';
import { fuse, hybridSearch } from '../../src/search/hybrid.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore, type DocumentMeta, type DocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';

const SHARED: DocumentMeta = { visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' };
const REVIEWER_ONLY: DocumentMeta = { visibility: 'reviewer', allowedUserIds: [], uploadedBy: 'rev-201' };
const operator: Identity = { userId: 'op-101', role: 'operator' };
const reviewer: Identity = { userId: 'rev-201', role: 'reviewer' };
const pagesOf = (...texts: string[]): Page[] => texts.map((text, i) => ({ pageNumber: i + 1, text, source: 'text' }));

/** Words of one meaning share a dimension, so synonyms are close and other words are not. */
const MEANINGS = [/\b(?:cost|price|fee|charge)/g, /\b(?:carton|box|crate)/g, /\b(?:frozen|freez|cold)/g, /\[name\]/g];

/** Records what it was given; `fail` makes the next calls reject. */
function fakeEmbedder() {
  const fake = {
    inputs: [] as string[][],
    fail: false,
    embed: (async (texts) => {
      fake.inputs.push([...texts]);
      if (fake.fail) throw new Error('embedding failed');
      return texts.map((text) => {
        const counts = MEANINGS.map((meaning) => text.toLowerCase().match(meaning)?.length ?? 0);
        const length = Math.hypot(...counts) || 1;
        return Float32Array.from(counts, (count) => count / length);
      });
    }) as Embed,
  };
  return fake;
}

const unitVector = (...values: number[]) => {
  const length = Math.hypot(...values);
  return Float32Array.from(values, (value) => value / length);
};

describe('fuse (Reciprocal Rank Fusion, k = 60)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((chunkId) => ({ chunkId }) as Chunk);
  test('adds 1 / (60 + rank) per list', () => {
    const fused = fuse([[a!, b!, c!], [c!, a!]]);
    expect(fused.map((hit) => hit.chunk)).toEqual([a, c, b]);
    expect(fused.map((hit) => hit.score)).toEqual([1 / 61 + 1 / 62, 1 / 63 + 1 / 61, 1 / 62]);
  });
  test('one list keeps its order; none gives nothing', () => {
    expect(fuse([[c!, a!, b!], []]).map((hit) => hit.chunk)).toEqual([c, a, b]);
    expect(fuse([[], []])).toEqual([]);
  });
});

describe('hybridSearch', () => {
  function setup() {
    const store = createDocumentStore();
    const cost = store.add(SHARED, pagesOf('The handling fee is listed below.'));
    const cartons = store.add(SHARED, pagesOf('Damaged crates are held for two weeks.'));
    cost.chunks[0]!.vector = unitVector(1, 0);
    cartons.chunks[0]!.vector = unitVector(0.6, 0.8); // cosine 0.6 with [1, 0]
    return { permitted: [cost, cartons], cost, cartons };
  }

  test('without a question vector it is exactly BM25', () => {
    const { permitted } = setup();
    for (const vector of [undefined, new Float32Array(0)]) {
      expect(hybridSearch('handling fee', vector, permitted, operator)).toEqual(search('handling fee', permitted, operator));
    }
  });

  test('a vector hit needs a cosine of at least the threshold', () => {
    const { permitted, cost, cartons } = setup();
    const found = (threshold: number) =>
      hybridSearch('nothing matches', unitVector(1, 0), permitted, operator, { threshold }).map((hit) => hit.chunk);
    expect(found(0.5)).toEqual([cost.chunks[0], cartons.chunks[0]]);
    expect(found(0.6)).toEqual([cost.chunks[0], cartons.chunks[0]]);
    expect(found(0.7)).toEqual([cost.chunks[0]]);
    expect(hybridSearch('nothing matches', unitVector(-1, 0), permitted, operator)).toEqual([]);
  });

  test('a chunk in both lists ranks above one in a single list', () => {
    const { permitted, cost, cartons } = setup();
    // BM25 finds only "crates"; the vector prefers the fee.
    const hits = hybridSearch('damaged crates', unitVector(1, 0), permitted, operator);
    expect(hits.map((hit) => hit.chunk)).toEqual([cartons.chunks[0], cost.chunks[0]]);
  });

  test('stays within documentId, ignores chunks without a vector or with another length', () => {
    const { permitted, cost, cartons } = setup();
    expect(hybridSearch('x', unitVector(1, 0), permitted, operator, { documentId: cartons.documentId }).map((hit) => hit.chunk)).toEqual([
      cartons.chunks[0],
    ]);
    delete cost.chunks[0]!.vector;
    cartons.chunks[0]!.vector = unitVector(1, 0, 0);
    expect(hybridSearch('x', unitVector(1, 0), permitted, operator)).toEqual([]);
  });
});

describe('upload with embeddings', () => {
  test('stores the document with a vector per chunk', async () => {
    const fake = fakeEmbedder();
    const store = createDocumentStore();
    const document = await store.addEmbedded(SHARED, pagesOf('Damaged crates are held.'), [], fake.embed);
    expect(document.chunks[0]!.vector).toEqual(unitVector(0, 1, 0, 0));
    expect(store.getAccessible(reviewer, document.documentId)).toBe(document);
  });

  test('an embedding failure stores nothing', async () => {
    const fake = fakeEmbedder();
    fake.fail = true;
    const store = createDocumentStore();
    await expect(store.addEmbedded(SHARED, pagesOf('Damaged crates are held.'), [], fake.embed)).rejects.toThrow();
    expect(store.listAccessible(reviewer)).toEqual([]);
  });

  test('earlier chunks with a newly known name are re-masked and re-embedded', async () => {
    const fake = fakeEmbedder();
    const store = createDocumentStore();
    const earlier = await store.addEmbedded(SHARED, pagesOf('Mara Vale confirmed the crates.', 'Nothing here.'), [], fake.embed);
    expect(earlier.chunks[0]!.vector).toEqual(unitVector(0, 1, 0, 0)); // the name was not known yet

    await store.addEmbedded(REVIEWER_ONLY, pagesOf('Approved by: Mara Vale'), [], fake.embed);
    expect(earlier.chunks[0]!.vector).toBeUndefined(); // at once, before re-embedding
    await vi.waitFor(() => expect(earlier.chunks[0]!.vector).toEqual(unitVector(0, 1, 0, 1)));
    expect(fake.inputs).toEqual([
      ['Mara Vale confirmed the crates.', 'Nothing here.'],
      ['Approved by: [name]'],
      ['[name] confirmed the crates.'], // only the chunk with the name
    ]);
  });

  test('without new values nothing is re-embedded', async () => {
    const fake = fakeEmbedder();
    const store = createDocumentStore();
    await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale'), [], fake.embed);
    await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale. Crates.'), [], fake.embed);
    expect(fake.inputs).toHaveLength(2);
  });

  test('if re-embedding fails the upload stands and those chunks lose their vector', async () => {
    const fake = fakeEmbedder();
    const store = createDocumentStore();
    const earlier = await store.addEmbedded(SHARED, pagesOf('Mara Vale confirmed the crates.', 'Crates.'), [], fake.embed);
    let calls = 0;
    const failsSecond: Embed = (texts) => (++calls === 2 ? Promise.reject(new Error('re-embedding failed')) : fake.embed(texts));
    const later = await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale'), [], failsSecond);
    await vi.waitFor(() => expect(calls).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getAccessible(reviewer, later.documentId)).toBe(later);
    expect(later.chunks[0]!.vector).toBeDefined();
    expect(earlier.chunks[0]!.vector).toBeUndefined();
    expect(earlier.chunks[1]!.vector).toEqual(unitVector(0, 1, 0, 0)); // without the name: untouched
  });

  test('the reply does not wait for re-embedding, so its timing does not reveal forbidden names', async () => {
    /** Embedding calls made before the upload resolved, with or without the name in a forbidden document. */
    async function callsBeforeReply(forbiddenText: string) {
      const store = createDocumentStore();
      await store.addEmbedded(REVIEWER_ONLY, pagesOf(forbiddenText), [], fakeEmbedder().embed);
      let calls = 0;
      const never: Embed = async (texts) => {
        if (++calls > 1) return new Promise(() => {}); // re-embedding never ends
        return fakeEmbedder().embed(texts);
      };
      await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale'), [], never);
      const before = calls;
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { before, after: calls };
    }
    expect(await callsBeforeReply('Mara Vale confirmed the crates.')).toEqual({ before: 1, after: 2 });
    expect(await callsBeforeReply('Nobody confirmed the crates.')).toEqual({ before: 1, after: 1 });
  });

  test('a late re-embedding result never overwrites a newer invalidation', async () => {
    const fake = fakeEmbedder();
    const store = createDocumentStore();
    const earlier = await store.addEmbedded(SHARED, pagesOf('Mara Vale and Ola Berg confirmed the crates.'), [], fake.embed);

    let release = () => {};
    let slowCalls = 0;
    const slow: Embed = async (texts) => {
      if (++slowCalls === 2) await new Promise<void>((resolve) => (release = resolve)); // its re-embedding
      return fake.embed(texts);
    };
    await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale'), [], slow);
    await vi.waitFor(() => expect(slowCalls).toBe(2));

    // A second new name invalidates the chunk again; this time re-embedding fails.
    let failingCalls = 0;
    const failing: Embed = (texts) => (++failingCalls === 2 ? Promise.reject(new Error('failed')) : fake.embed(texts));
    await store.addEmbedded(SHARED, pagesOf('Approved by: Ola Berg'), [], failing);
    release(); // the first result, masked without Ola Berg, arrives late
    await vi.waitFor(() => expect(failingCalls).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(earlier.chunks[0]!.vector).toBeUndefined();
  });

  test('a failed background re-embedding is not an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const store = createDocumentStore();
      const earlier = await store.addEmbedded(SHARED, pagesOf('Mara Vale confirmed the crates.'), [], fakeEmbedder().embed);
      let calls = 0;
      const failsSecond: Embed = (texts) => (++calls === 2 ? Promise.reject(new Error('failed')) : fakeEmbedder().embed(texts));
      await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale'), [], failsSecond);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(calls).toBe(2);
      expect(earlier.chunks[0]!.vector).toBeUndefined();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  test('concurrent uploads embed one at a time, each with the values of the ones before', async () => {
    const fake = fakeEmbedder();
    const store = createDocumentStore();
    let release = () => {};
    const slow: Embed = async (texts) => {
      await new Promise<void>((resolve) => (release = resolve));
      return fake.embed(texts);
    };
    const first = store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale'), [], slow);
    const second = store.addEmbedded(SHARED, pagesOf('Mara Vale signed.'), [], fake.embed);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.inputs).toEqual([]); // the second waits for the first
    release();
    await Promise.all([first, second]);
    expect(fake.inputs).toEqual([['Approved by: [name]'], ['[name] signed.']]);
  });
});

describe('answering with embeddings', () => {
  const UNSUPPORTED = { supported: false, answers: [], citations: [] };

  async function setup() {
    const fake = fakeEmbedder();
    const store: DocumentStore = createDocumentStore();
    const model = new StubAnswerModel(UNSUPPORTED);
    const crates = await store.addEmbedded(SHARED, pagesOf('Damaged crates are held for two weeks.'), [], fake.embed);
    const approval = await store.addEmbedded(SHARED, pagesOf('Approved by: Mara Vale on the dock.'), [], fake.embed);
    const secret = await store.addEmbedded(REVIEWER_ONLY, pagesOf('The frozen goods are kept cold.'), [], fake.embed);
    fake.inputs.length = 0;
    const ask = (user: Identity, question: string, documentId?: string) =>
      answerQuestion({ store, model, detectNames: noNames, embed: fake.embed }, user, { question, documentId });
    return { fake, model, ask, crates, approval, secret };
  }

  test('a question without a shared word finds its synonym page', async () => {
    const { model, ask } = await setup();
    const result = await ask(operator, 'How long is a box kept?');
    expect(result.status).toBe('needs_review');
    expect(model.calls[0]?.excerpts).toEqual(['Damaged crates are held for two weeks.']);
  });

  test('neither list → needs_review without a model call', async () => {
    const { model, ask } = await setup();
    expect(await ask(operator, 'Who sailed the ship?')).toMatchObject({ status: 'needs_review', audit: { modelCalled: false } });
    expect(model.calls).toHaveLength(0);
  });

  test('a failed question embedding falls back to BM25', async () => {
    const { fake, model, ask } = await setup();
    fake.fail = true;
    expect(await ask(operator, 'How long is a box kept?')).toMatchObject({ status: 'needs_review', audit: { modelCalled: false } });
    expect(await ask(operator, 'How long are damaged crates held?')).toMatchObject({ audit: { modelCalled: true } });
    expect(model.calls[0]?.excerpts).toEqual(['Damaged crates are held for two weeks.']);
  });

  test("forbidden documents' chunks are never vector hits", async () => {
    const { model, ask } = await setup();
    expect(await ask(operator, 'Which items are chilled? frozen cold freezing')).toMatchObject({ audit: { modelCalled: false } });
    await ask(reviewer, 'Which items are chilled? frozen cold freezing');
    expect(model.calls[0]?.excerpts).toEqual(['The frozen goods are kept cold.']);
  });

  test('documentId limits the vector list too', async () => {
    const { model, ask, approval } = await setup();
    expect(await ask(operator, 'How long is a box kept?', approval.documentId)).toMatchObject({ audit: { modelCalled: false } });
    expect(model.calls).toHaveLength(0);
  });

  test("an operator's right and wrong guessed name rank the same", async () => {
    const { fake, model, ask } = await setup();
    await ask(operator, 'Did Vale sign for the box?');
    await ask(operator, 'Did Novak sign for the box?');
    expect(fake.inputs).toEqual([['Did [name] sign for the box?'], ['Did [name] sign for the box?']]);
    // The answer model's question still differs: an accepted limit (DECISIONS D8), not a search route.
    expect(model.calls[0]?.excerpts).toEqual(model.calls[1]?.excerpts);
  });

  test.each(['ab-11', 'AB-11', 'xk12'])("an operator's guessed code %s is embedded the same whether or not it is stored", async (code) => {
    const embedded = async (text: string) => {
      const fake = fakeEmbedder();
      const store = createDocumentStore();
      await store.addEmbedded(SHARED, pagesOf(text), [], fake.embed);
      fake.inputs.length = 0;
      await answerQuestion({ store, model: new StubAnswerModel(UNSUPPORTED), detectNames: noNames, embed: fake.embed }, operator, {
        question: `Was ${code} on the crates?`,
      });
      return fake.inputs;
    };
    const stored = await embedded(`Box reference: ${code.toUpperCase()}. Crates.`);
    expect(stored).toEqual(await embedded('Crates only.'));
    expect(stored).toEqual([['Was [number] on the crates?']]);
  });

  test('a slow question embedding falls back to BM25 after 10 s', async () => {
    const { model, ask, fake } = await setup();
    vi.useFakeTimers();
    try {
      fake.embed = () => new Promise(() => {});
      const result = ask(operator, 'How long are damaged crates held?');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toMatchObject({ audit: { modelCalled: true } });
      expect(model.calls[0]?.excerpts).toEqual(['Damaged crates are held for two weeks.']);
    } finally {
      vi.useRealTimers();
    }
  });
});

test('an embedding failure at upload is a 422 and stores nothing', async () => {
  const store = createDocumentStore();
  const server = buildServer({
    registry: createRegistry([{ userId: 'rev-201', role: 'reviewer', token: 'TOKEN' }]),
    audit: createAuditLogger(() => {}),
    store,
    extractPages: async () => pagesOf('Damaged crates are held.'),
    model: new StubAnswerModel(),
    detectNames: noNames,
    embed: async () => {
      throw new Error('SECRET');
    },
  });
  const response = await server.inject({
    method: 'POST',
    url: '/documents?visibility=shared',
    headers: { authorization: 'Bearer TOKEN', 'content-type': 'application/pdf' },
    payload: Buffer.from('%PDF-1'),
  });
  expect(response.statusCode).toBe(422);
  expect(response.json()).toMatchObject({ error: 'ingestion_failed' });
  expect(store.listAccessible(reviewer)).toEqual([]);
});
