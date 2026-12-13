import { expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import type { Page } from '../../src/ingest/extractPages.ts';
import { createEmbedder } from '../../src/llm/embeddings.ts';
import { ModelError } from '../../src/llm/model.ts';
import { noNames } from '../../src/privacy/ner.ts';
import type { MaskedText } from '../../src/privacy/pseudonymizer.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';

const KEY = 'key-canary';
type Body = { model: string; input: string[]; encoding_format: string };

/** An embedding server that answers every input with [length, 1], in reverse order. */
function fakeServer(reply?: (body: Body) => Response) {
  const bodies: Body[] = [];
  const embed = createEmbedder({
    baseURL: 'http://embed.test/v1',
    apiKey: KEY,
    model: 'bge-m3',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Body;
      bodies.push(body);
      if (reply) return reply(body);
      const data = body.input.map((text, index) => ({ index, embedding: [text.length, 1] })).reverse();
      return Response.json({ data });
    },
  });
  return { embed, bodies };
}

const texts = (...items: string[]) => items as MaskedText[];

test('sends batches of 64 and returns unit-length vectors in input order', async () => {
  const { embed, bodies } = fakeServer();
  const input = texts(...Array.from({ length: 65 }, (_, i) => 'x'.repeat(i + 1)));
  const vectors = await embed(input);

  expect(bodies.map((body) => body.input.length)).toEqual([64, 1]);
  expect(bodies[0]).toMatchObject({ model: 'bge-m3', encoding_format: 'float' });
  expect(bodies.flatMap((body) => body.input)).toEqual(input);
  expect(vectors).toHaveLength(65);
  const [x, y] = vectors[2]!; // "xxx" → [3, 1]
  expect([x, y].map((value) => Number(value!.toFixed(5)))).toEqual([0.94868, 0.31623]);
  for (const vector of vectors) expect(Math.hypot(...vector)).toBeCloseTo(1, 5);
});

test('makes no call for no texts', async () => {
  const { embed, bodies } = fakeServer();
  expect(await embed([])).toEqual([]);
  expect(bodies).toHaveLength(0);
});

test.each([
  ['too few vectors', { data: [] }],
  ['an index missing', { data: [{ index: 1, embedding: [1] }] }],
  ['a zero vector', { data: [{ index: 0, embedding: [0, 0] }] }],
  ['not numbers', { data: [{ index: 0, embedding: ['reply-canary'] }] }],
  ['no data', { error: 'reply-canary' }],
])('%s is an invalid reply, retried once, without content', async (_, reply) => {
  const { embed, bodies } = fakeServer(() => Response.json(reply));
  const error = await embed(texts('input-canary')).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ModelError);
  expect(error).toMatchObject({ kind: 'invalid_reply' });
  expect(String((error as Error).message)).not.toMatch(/canary/);
  expect(bodies).toHaveLength(2);
});

test('a 400 is not retried and its message is dropped', async () => {
  const { embed, bodies } = fakeServer(() => Response.json({ error: { message: 'reply-canary input-canary' } }, { status: 400 }));
  const error = await embed(texts('input-canary')).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ kind: 'http_400', message: 'Model call failed: http_400' });
  expect(bodies).toHaveLength(1);
});

test('the embedding service receives only type-masked text, also for names known from another document', async () => {
  const { embed, bodies } = fakeServer();
  const PAGES: Record<string, string> = {
    labelled: 'Approved by: Mara Vale\nEmployee reference: 582931\nInternal handling cost: EUR 480',
    // No label: alone, nothing here would be found. Only the reviewer may read the first document.
    unlabelled: 'Mara Vale confirmed the delivery. Vale wrote to mara.vale@example.com about 582931 and EUR 480.',
  };
  const store = createDocumentStore();
  const server = buildServer({
    registry: createRegistry([
      { userId: 'rev-201', role: 'reviewer', token: 'TOKEN-rev' },
      { userId: 'op-101', role: 'operator', token: 'TOKEN-op' },
    ]),
    audit: createAuditLogger(() => {}),
    store,
    extractPages: async (pdf): Promise<Page[]> => [{ pageNumber: 1, text: PAGES[pdf.toString().slice(5)]!, source: 'text' }],
    model: new StubAnswerModel({ supported: false, answers: [], citations: [] }),
    detectNames: noNames,
    embed,
  });
  const upload = (name: string, query: string) =>
    server.inject({
      method: 'POST',
      url: `/documents?${query}`,
      headers: { authorization: 'Bearer TOKEN-rev', 'content-type': 'application/pdf' },
      payload: Buffer.from(`%PDF-${name}`),
    });
  expect((await upload('labelled', 'visibility=reviewer&allowedUserId=rev-201')).statusCode).toBe(201);
  expect((await upload('unlabelled', 'visibility=shared')).statusCode).toBe(201);
  for (const token of ['TOKEN-rev', 'TOKEN-op']) {
    await server.inject({
      method: 'POST',
      url: '/answer',
      headers: { authorization: `Bearer ${token}` },
      payload: { question: 'Did Mara Vale (582931) approve EUR 480? Write to mara.vale@example.com' },
    });
  }

  const sent = bodies.flatMap((body) => body.input);
  expect(sent).toEqual([
    'Approved by: [name]\nEmployee reference: [number]\nInternal handling cost: [amount]',
    '[name] confirmed the delivery. [name] wrote to [email] about [number] and [amount].',
    'Did [name] ([number]) approve [amount]? Write to [email]',
    // An operator's question also has every capitalized word masked (see the guess oracle test).
    'Did [name] ([number]) approve [amount]? [name] to [email]',
  ]);
  expect(JSON.stringify(bodies)).not.toMatch(/Mara|Vale|582931|480|example|key-canary/i);
});
