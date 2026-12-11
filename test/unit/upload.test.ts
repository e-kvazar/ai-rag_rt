import { connect, type AddressInfo } from 'node:net';
import type { InjectOptions } from 'fastify';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { extractPages as placeholder, type ExtractPages } from '../../src/ingest/extractPages.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore, type DocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';

const REVIEWER = { userId: 'rev-201', role: 'reviewer' } as const;
const OPERATOR = { userId: 'op-101', role: 'operator' } as const;
const PAGES = [{ pageNumber: 1, text: 'SECRET text', source: 'text' as const }];
const PDF = Buffer.from('%PDF-1.7 SECRET');
const SHARED = '/documents?visibility=shared';

let lines: string[];
let store: DocumentStore;
let extractPages: ReturnType<typeof vi.fn<ExtractPages>>;
let server: ReturnType<typeof buildServer>;

beforeEach(() => {
  lines = [];
  store = createDocumentStore();
  extractPages = vi.fn<ExtractPages>(async () => PAGES);
  server = buildServer({
    registry: createRegistry([
      { ...REVIEWER, token: 'SECRET-rev' },
      { ...OPERATOR, token: 'SECRET-op' },
    ]),
    audit: createAuditLogger((line) => lines.push(line)),
    store,
    extractPages,
    model: new StubAnswerModel(),
  });
});

const rev = { authorization: 'Bearer SECRET-rev', 'content-type': 'application/pdf' };
const op = { ...rev, authorization: 'Bearer SECRET-op' };

const post = (url: string, options: InjectOptions = {}) =>
  server.inject({ method: 'POST', url, headers: rev, payload: PDF, ...options });

const line = (user: object, fields: object) => ({
  type: 'audit',
  runId: expect.stringMatching(/^run-/),
  timestamp: expect.any(String),
  ...user,
  action: 'upload',
  durationMs: expect.any(Number),
  ...fields,
});

/** Checks the response and the only audit line, which must be code-only. */
function expectAudited(user: object, fields: object) {
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain('SECRET');
  expect(JSON.parse(lines[0] ?? '')).toEqual(line(user, fields));
}

function expectRejected(
  response: Awaited<ReturnType<typeof post>>,
  status: number,
  error: string,
  user: object,
  fields: object,
) {
  expect([response.statusCode, response.json()]).toEqual([
    status,
    { error, runId: expect.stringMatching(/^run-/) },
  ]);
  expectAudited(user, fields);
  expect(JSON.parse(lines[0] ?? '').runId).toBe(response.json().runId);
  expect(store.listAccessible(REVIEWER)).toEqual([]);
}

const BAD = { accessDecision: 'not_evaluated', outcome: 'bad_request' };

test('201 stores the document', async () => {
  const response = await post('/documents?visibility=reviewer');
  expect(response.statusCode).toBe(201);
  const body = response.json();
  expect(body).toEqual({ documentId: expect.stringMatching(/^doc-/) });
  expect(store.getAccessible(REVIEWER, body.documentId)).toMatchObject({
    visibility: 'reviewer',
    allowedUserIds: [],
    uploadedBy: 'rev-201',
    pageCount: 1,
    pages: PAGES,
  });
  expect(extractPages).toHaveBeenCalledExactlyOnceWith(PDF);
  expectAudited(REVIEWER, {
    accessDecision: 'allowed',
    outcome: 'indexed',
    documentIds: [body.documentId],
  });
});

test.each([
  ['allowedUserId=rev-202', 'rev-202', ['rev-202']],
  ['allowedUserId=rev-201&allowedUserId=%20rev-202%20&allowedUserId=rev-201', 'rev-201', ['rev-201', 'rev-202']],
  ['allowedUserId=nobody', 'nobody', ['nobody']],
])('%s reaches the store', async (query, userId, allowedUserIds) => {
  const { documentId } = (await post(`${SHARED}&${query}`)).json();
  expect(store.getAccessible({ userId, role: 'reviewer' }, documentId)?.allowedUserIds).toEqual(allowedUserIds);
});

test.each(['application/pdf; charset=binary', 'Application/PDF'])('accepts content type %s', async (type) => {
  expect((await post(SHARED, { headers: { ...rev, 'content-type': type } })).statusCode).toBe(201);
});

test('403 for an operator, even with a bad query and body', async () => {
  const response = await post('/documents?SECRET=1', { headers: op, payload: 'x' });
  expectRejected(response, 403, 'forbidden', OPERATOR, { accessDecision: 'denied', outcome: 'forbidden' });
});

test.each([
  '',
  '?visibility=',
  '?visibility=SECRET',
  '?visibility=Shared',
  '?visibility=shared&visibility=shared',
  '?visibility=shared&visibility=reviewer',
  '?visibility=shared&allowedUserId',
  '?visibility=shared&allowedUserId=',
  '?visibility=shared&allowedUserId=%20%09',
  '?visibility=shared&allowedUserId=SECRET&allowedUserId=',
  '?visibility=shared&allowedUserID=SECRET',
  '?visibility=shared&allowedUserId[]=SECRET',
  '?visibility=shared&__proto__=SECRET',
  '?visibility=shared&constructor=SECRET',
  '?visibility=shared&=SECRET',
])('400 for query %s', async (query) => {
  // The wrong content type shows that the query is checked first.
  const response = await post(`/documents${query}`, { headers: { ...rev, 'content-type': 'text/plain' } });
  expectRejected(response, 400, 'bad_request', REVIEWER, BAD);
});

test.each([
  ['text/SECRET', PDF],
  ['application/json', '{"SECRET":1}'],
  ['application/json', '{"SECRET'],
  ['application/pdfx', PDF],
  ['application/octet-stream', PDF],
  ['SECRET', PDF],
  ['', PDF],
  [undefined, PDF],
  [undefined, undefined],
])('415 for content type %j', async (type, payload) => {
  const headers = { authorization: rev.authorization, ...(type !== undefined && { 'content-type': type }) };
  const response = await server.inject({
    method: 'POST',
    url: SHARED,
    headers,
    ...(payload !== undefined && { payload }),
  });
  expectRejected(response, 415, 'unsupported_media_type', REVIEWER, BAD);
});

test.each([undefined, '', '%PDF', ' %PDF-1.7', '%pdf-1.7', 'SECRET'])('400 for body %j', async (payload) => {
  const response = await server.inject({
    method: 'POST',
    url: SHARED,
    headers: rev,
    ...(payload !== undefined && { payload }),
  });
  expectRejected(response, 400, 'bad_request', REVIEWER, BAD);
  expect(extractPages).not.toHaveBeenCalled();
});

test('422 when ingestion fails, without the cause', async () => {
  extractPages.mockRejectedValue(Object.assign(new Error('SECRET'), { statusCode: 400 }));
  const response = await post(SHARED);
  expectRejected(response, 422, 'ingestion_failed', REVIEWER, { accessDecision: 'allowed', outcome: 'error' });
});

test('durationMs measures the time taken', async () => {
  extractPages.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return PAGES;
  });
  await post(SHARED);
  expect(JSON.parse(lines[0] ?? '').durationMs).toBeGreaterThanOrEqual(45);
});

test('501 from the placeholder extractPages', async () => {
  extractPages.mockImplementation(placeholder);
  const response = await post(SHARED);
  expectRejected(response, 501, 'not_implemented', REVIEWER, { accessDecision: 'allowed', outcome: 'error' });
});

test('an unexpected error is a 500 audited as an error', async () => {
  store.add = () => {
    throw new Error('SECRET');
  };
  const response = await post(SHARED);
  expectRejected(response, 500, 'internal_error', REVIEWER, { accessDecision: 'allowed', outcome: 'error' });
});

test('an outcome nobody set is audited as an error', async () => {
  // After authenticate, before the handler.
  server.addHook('preParsing', async () => {
    throw new Error('SECRET');
  });
  const response = await post(SHARED);
  expectRejected(response, 500, 'internal_error', REVIEWER, {
    accessDecision: 'not_evaluated',
    outcome: 'error',
  });
});

test('a body over 1 MB is accepted', async () => {
  const payload = Buffer.alloc(2 * 1024 * 1024);
  payload.write('%PDF-');
  expect((await post(SHARED, { payload })).statusCode).toBe(201);
});

describe('real socket: headers only, the body never arrives', () => {
  async function headersOnly(url: string, headers: Record<string, string>, contentLength: number) {
    await server.listen({ port: 0, host: '127.0.0.1' });
    const socket = connect((server.server.address() as AddressInfo).port, '127.0.0.1');
    try {
      const response = new Promise<string>((resolve, reject) => {
        socket.once('data', (data) => resolve(data.toString()));
        socket.once('error', reject);
      });
      const all = Object.entries({ host: 'x', ...headers, 'content-length': contentLength });
      socket.write(`POST ${url} HTTP/1.1\r\n${all.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      // A server that waits for the body fails this on the timeout.
      return await Promise.race([
        response,
        new Promise<string>((resolve) => setTimeout(resolve, 1000, 'no response')),
      ]);
    } finally {
      socket.destroy();
      await server.close();
    }
  }
  const LIMIT = 50 * 1024 * 1024;

  test('401', async () => {
    const response = await headersOnly(SHARED, { 'content-type': 'application/pdf' }, LIMIT);
    expect(response).toContain('HTTP/1.1 401');
  });
  test('403', async () => {
    expect(await headersOnly(SHARED, op, LIMIT)).toContain('HTTP/1.1 403');
  });
  test('400', async () => {
    expect(await headersOnly('/documents', rev, LIMIT)).toContain('HTTP/1.1 400');
  });
  test('413 above 50 MB', async () => {
    expect(await headersOnly(SHARED, rev, LIMIT + 1)).toContain('HTTP/1.1 413');
    expectAudited(REVIEWER, BAD);
  });
  test('exactly 50 MB is within the limit', async () => {
    expect(await headersOnly(SHARED, rev, LIMIT)).toBe('no response');
  });
  test('/answer keeps the 1 MB limit', async () => {
    const json = { ...rev, 'content-type': 'application/json' };
    expect(await headersOnly('/answer', json, 2 ** 20 + 1)).toContain('HTTP/1.1 413');
  });
});

test('every route except GET /health needs a token', async () => {
  await server.ready();
  // A nested route would be printed without its parent's path, get a 404 and fail below.
  const routes = [...server.printRoutes({ commonPrefix: false }).matchAll(/(\/\S*) \(([^)]+)\)/g)].flatMap(
    ([, url = '', methods = '']) => methods.split(', ').map((method) => `${method} ${url}`),
  );
  expect(routes).toEqual(expect.arrayContaining(['POST /documents', 'POST /answer', 'GET /health']));

  const open = [];
  for (const route of routes) {
    const [method, url] = route.split(' ');
    const response = await server.inject({ method: method as 'GET', url });
    if (response.statusCode !== 401) open.push(`${route} ${response.statusCode}`);
  }
  expect(open.sort()).toEqual(['GET /health 200', 'HEAD /health 200']);
});
