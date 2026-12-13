import { noNames } from '../../src/privacy/ner.ts';
import { expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

test('GET /health returns ok without a token and is not audited', async () => {
  const lines: string[] = [];
  const server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry([]),
    audit: createAuditLogger((line) => lines.push(line)),
    store: createDocumentStore(),
    extractPages: async () => [],
    model: new StubAnswerModel(),
    detectNames: noNames,
  });
  const response = await server.inject({ method: 'GET', url: '/health' });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok' });
  await new Promise((resolve) => setTimeout(resolve, 20)); // a line would follow the response
  expect(lines).toEqual([]);
});
