import { noNames } from '../../src/privacy/ner.ts';
import { connect, type AddressInfo } from 'node:net';
import type { InjectOptions } from 'fastify';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

let lines: string[];
let server: ReturnType<typeof buildServer>;

beforeEach(() => {
  lines = [];
  server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry([{ userId: 'op-101', role: 'operator', token: 'SECRET-token' }]),
    audit: createAuditLogger((line) => lines.push(line)),
    store: createDocumentStore(),
    extractPages: async () => [],
    model: new StubAnswerModel(),
    detectNames: noNames,
  });
});

const auth = { authorization: 'Bearer SECRET-token' };
const json = { 'content-type': 'application/json' };
const RUN_ID = /^run-[0-9a-f-]{36}$/;

/** Sends a request; also returns its only audit line, or null if there is none. */
async function call(options: InjectOptions) {
  const before = lines.length;
  const response = await server.inject(options);
  expect(lines.length - before).toBeLessThanOrEqual(1);
  const line = lines[before];
  return {
    status: response.statusCode,
    text: response.body,
    body: response.json() as { error: string; runId: string },
    line,
    audit: line === undefined ? null : (JSON.parse(line) as Record<string, unknown>),
  };
}

function expectError(result: Awaited<ReturnType<typeof call>>, status: number, error: string) {
  expect(result.status).toBe(status);
  expect(result.body).toEqual({ error, runId: expect.stringMatching(RUN_ID) });
}

describe.each(['/documents', '/answer'])('POST %s', (url) => {
  const expectUnauthorized = (result: Awaited<ReturnType<typeof call>>) => {
    expectError(result, 401, 'unauthorized');
    expect(result.audit).toEqual({
      type: 'audit',
      runId: result.body.runId,
      timestamp: expect.any(String),
      userId: null,
      outcome: 'unauthorized',
    });
  };
  test.each([
    undefined,
    'Bearer wrong',
    'Basic SECRET-token',
    'Bearer  SECRET-token',
    'Bearer SECRET-token extra',
  ])('401 for authorization %j', async (authorization) => {
    const headers = authorization === undefined ? {} : { authorization };
    expectUnauthorized(await call({ method: 'POST', url, headers }));
  });

  test.each([
    [json, '{"SECRET'],
    [{ 'content-type': 'text/SECRET' }, 'SECRET'],
    [json, `"${'x'.repeat(2 ** 20)}"`],
  ])('401 comes before body parsing (%j)', async (headers, payload) => {
    const authorization = 'Bearer wrong';
    expectUnauthorized(await call({ method: 'POST', url, headers: { ...headers, authorization }, payload }));
  });
});

describe('POST /answer', () => {
  const url = '/answer';
  const expectAudit = (result: Awaited<ReturnType<typeof call>>, fields: object) => {
    expect(result.audit).toEqual({
      type: 'audit',
      runId: result.body.runId,
      timestamp: expect.any(String),
      userId: 'op-101',
      role: 'operator',
      action: 'answer',
      durationMs: expect.any(Number),
      ...fields,
    });
    expect(Number.isInteger(result.audit?.durationMs)).toBe(true);
    expect(result.audit?.durationMs).toBeGreaterThanOrEqual(0);
    expect(new Date(String(result.audit?.timestamp)).toISOString()).toBe(result.audit?.timestamp);
    expect(result.line).not.toContain('SECRET');
  };

  test.each(['Bearer SECRET-token', 'bearer SECRET-token'])('a valid token passes: %s', async (authorization) => {
    const result = await call({ method: 'POST', url, headers: { authorization } });
    expectError(result, 415, 'unsupported_media_type'); // no body
    expectAudit(result, { accessDecision: 'not_evaluated', outcome: 'bad_request' });
  });

  test.each([
    [400, 'bad_request', json, '{"SECRET'],
    [413, 'payload_too_large', json, `"SECRET${'x'.repeat(2 ** 20)}"`],
    [400, 'bad_request', json, ''],
    [415, 'unsupported_media_type', { 'content-type': 'text/SECRET' }, 'SECRET'],
    [415, 'unsupported_media_type', { 'content-type': 'text/plain' }, '{"question":"SECRET"}'],
    [415, 'unsupported_media_type', { 'content-type': 'application/pdf' }, '%PDF-SECRET'],
  ])('%i for a body that cannot be parsed', async (status, error, headers, payload) => {
    const result = await call({ method: 'POST', url, headers: { ...headers, ...auth }, payload });
    expectError(result, status, error);
    expectAudit(result, { accessDecision: 'not_evaluated', outcome: 'bad_request' });
  });
});

test('a client that hangs up mid-upload is still audited once', async () => {
  await server.listen({ port: 0, host: '127.0.0.1' });
  try {
    const socket = connect((server.server.address() as AddressInfo).port, '127.0.0.1');
    const reached = new Promise((resolve) => server.server.once('request', resolve));
    socket.write(
      `POST /answer HTTP/1.1\r\nHost: x\r\nAuthorization: ${auth.authorization}\r\n` +
        'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"SECRET',
    );
    await reached;
    socket.destroy();
    await vi.waitFor(() => expect(lines.length).toBe(1));
  } finally {
    await server.close();
  }
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? '')).toMatchObject({ userId: 'op-101', outcome: 'bad_request' });
  expect(lines[0]).not.toContain('SECRET');
});

test('a failing audit write blocks the response without leaking the error', async () => {
  const broken = buildServer({
    embed: noEmbeddings,
    registry: createRegistry([{ userId: 'op-101', role: 'operator', token: 'SECRET-token' }]),
    audit: {
      log: () => {
        throw new Error('SECRET');
      },
    },
    store: createDocumentStore(),
    extractPages: async () => [],
    model: new StubAnswerModel(),
    detectNames: noNames,
  });
  const response = await broken.inject({ method: 'POST', url: '/answer', headers: auth });
  expect(response.statusCode).toBe(500);
  expect(response.body).not.toContain('SECRET');
});

test('every request gets its own runId', async () => {
  const first = await call({ method: 'POST', url: '/answer' });
  const second = await call({ method: 'POST', url: '/answer' });
  expect(first.body.runId).not.toBe(second.body.runId);
});

test.each([
  ['GET', '/SECRET', 404, 'not_found'],
  ['GET', '/answer?q=SECRET', 404, 'not_found'],
  ['GET', '/SECRET%zz', 400, 'bad_request'],
  ['POST', '/nope', 404, 'not_found'], // bad JSON below: 404, not 400, proves the body is never read
] as const)('%s %s is code-only and not audited', async (method, url, status, error) => {
  const body = method === 'POST' ? { payload: '{"SECRET' } : {};
  const result = await call({ method, url, headers: { ...json, ...auth }, ...body });
  expectError(result, status, error);
  expect(result.audit).toBeNull();
});

test.each([
  new Error('SECRET'),
  Object.assign(new Error('SECRET'), { statusCode: 503 }),
  'SECRET',
])('an unexpected error is a code-only 500 (%#)', async (error) => {
  server.get('/boom', () => {
    throw error;
  });
  expectError(await call({ method: 'GET', url: '/boom' }), 500, 'internal_error');
});
