import { describe, expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { detectNamesWith } from '../../src/privacy/ner.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

const tok = (word: string, score: number) => ({ word, entity: 'B-PER', score });

describe('SPEC 6 Local NER', () => {
  test('threshold is inclusive at 0.8 and exclusive below', async () => {
    const run = (score: number) => detectNamesWith(async () => [tok('Zora', score), tok('Quill', score)], 0.8)('Zora Quill');
    expect(await run(0.8)).toHaveLength(1);
    expect(await run(0.79)).toHaveLength(0);
  });

  async function setup() {
    const store = createDocumentStore();
    const model = new StubAnswerModel({ supported: false, answers: [], citations: [] });
    const server = buildServer({
      embed: noEmbeddings,
      registry: createRegistry([
        { userId: 'rev-201', role: 'reviewer', token: 'T1' },
        { userId: 'rev-202', role: 'reviewer', token: 'T2' },
        { userId: 'op-101', role: 'operator', token: 'T3' },
      ]),
      audit: createAuditLogger(() => {}),
      store,
      extractPages: async () => [{ pageNumber: 1, text: 'Thanks to Zora Quill for the delivery.', source: 'text' }],
      model,
      // Stands for the model: finds "Zora Quill" wherever it occurs.
      detectNames: async (t) => [...t.matchAll(/Zora Quill/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, type: 'name' as const })),
    });
    return { store, model, server };
  }
  const ask = (server: ReturnType<typeof buildServer>, token: string, question: string) =>
    server.inject({ method: 'POST', url: '/answer', headers: { authorization: `Bearer ${token}` }, payload: { question } });

  test('NER name from an uploaded shared document is masked in the model payload, in other documents too', async () => {
    const { store, model, server } = await setup();
    await server.inject({
      method: 'POST', url: '/documents?visibility=shared',
      headers: { authorization: 'Bearer T1', 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-1.7'),
    });
    store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' }, [{ pageNumber: 1, text: 'Quill delivery arrived.', source: 'text' }]);
    await ask(server, 'T3', 'Who thanked Zora Quill for the delivery arrived?');
    expect(model.calls).toHaveLength(1);
    expect(JSON.stringify(model.calls[0])).not.toMatch(/zora|quill/i);
  });

  test('NER name from a forbidden document is not masked for a user who cannot see it', async () => {
    const { store, model, server } = await setup();
    store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' }, [{ pageNumber: 1, text: 'quill delivered to the warehouse.', source: 'text' }]);
    await server.inject({
      method: 'POST', url: '/documents?visibility=private',
      headers: { authorization: 'Bearer T1', 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-1.7'),
    });
    // rev-202 cannot see rev-201's private document; "Quill" must not be recognised from it.
    await ask(server, 'T2', 'What did Quill deliver to the warehouse?');
    expect(model.calls).toHaveLength(1);
    expect(JSON.stringify(model.calls[0])).toMatch(/Quill/);
  });
});
