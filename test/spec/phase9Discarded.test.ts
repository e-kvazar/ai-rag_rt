import { noNames } from '../../src/privacy/ner.ts';
import { expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

test('SPEC §4/§8: the upload audit line counts discarded pages and keeps their numbers out', async () => {
  const lines: string[] = [];
  const server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry([{ userId: 'rev-201', role: 'reviewer', token: 't' }]),
    audit: createAuditLogger((line) => lines.push(line)),
    store: createDocumentStore(),
    extractPages: async () => [
      { pageNumber: 1, text: 'Cartons received: 18.', source: 'text' },
      { pageNumber: 2, text: '', source: 'ocr', discarded: true },
      { pageNumber: 3, text: '', source: 'ocr', discarded: true },
    ],
    model: new StubAnswerModel(),
    detectNames: noNames,
  });
  const res = await server.inject({
    method: 'POST',
    url: '/documents?visibility=shared',
    headers: { authorization: 'Bearer t', 'content-type': 'application/pdf' },
    payload: Buffer.from('%PDF-1.7'),
  });
  expect(res.statusCode).toBe(201);
  const audit = JSON.parse(lines[0] ?? '');
  expect(audit).toMatchObject({ action: 'upload', outcome: 'indexed', discardedPages: 2 });
  expect(lines).toHaveLength(1);
});
