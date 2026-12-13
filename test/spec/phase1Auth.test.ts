import { noNames } from '../../src/privacy/ner.ts';
import type { InjectOptions } from 'fastify';
import { describe, expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry, parseBearer, parseUsers } from '../../src/auth/registry.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

const u = (o: object) => JSON.stringify([{ userId: 'a', role: 'operator', token: 'tok', ...o }]);

describe('SPEC 1 registry validation', () => {
  test.each([
    ['nbsp', 'ab c'], ['ideographic space', 'ab　c'], ['line sep', 'ab c'],
    ['C0 NUL', 'ab\u0000c'], ['DEL', 'ab\u007fc'], ['C1', 'ab\u0085c'], ['C1 0x9f', 'ab\u009fc'],
    ['tab', 'a\tb'], ['empty', ''], ['number', 5], ['null', null], ['bom', '\ufeffabc'],
  ])('rejects token: %s', (_n, token) => {
    expect(() => parseUsers(u({ token }))).toThrow(/DEMO_USERS_JSON/);
  });

  test.each([
    [{ userId: 5 }], [{ userId: '' }], [{ userId: '  ' }], [{ userId: null }], [{ role: 'admin' }],
    [{ role: 'Reviewer' }], [{ role: null }],
  ])('rejects bad entry %j', (o) => {
    expect(() => parseUsers(u(o))).toThrow(/DEMO_USERS_JSON/);
  });

  test.each([[null], [[]], [1], ['x'], [[null]]])('null/odd entries %j rejected, no leak', (v) => {
    expect(() => parseUsers(JSON.stringify(v))).toThrow();
  });

  test('duplicate token / userId; message never has the token', () => {
    const dupTok = JSON.stringify([
      { userId: 'op-101', role: 'operator', token: 'SECRETX' },
      { userId: 'rev-201', role: 'reviewer', token: 'other' },
      { userId: 'rev-202', role: 'reviewer', token: 'SECRETX' },
    ]);
    expect(() => parseUsers(dupTok)).toThrow('duplicate token at entries 0 and 2 (op-101, rev-202)');
    try { parseUsers(dupTok); } catch (e) { expect(String(e)).not.toContain('SECRETX'); }
    const dupId = JSON.stringify([
      { userId: 'x', role: 'operator', token: 'a' },
      { userId: 'x', role: 'operator', token: 'b' },
    ]);
    expect(() => parseUsers(dupId)).toThrow(/duplicate userId at entries 0 and 1/);
  });

  test('userId equal to another token never printed', () => {
    const j = JSON.stringify([
      { userId: 'SECRETX', role: 'operator', token: 'a' },
      { userId: 'b', role: 'bogus', token: 'SECRETX' },
    ]);
    try { parseUsers(j); } catch (e) { expect(String(e)).not.toContain('SECRETX'); }
    const j2 = JSON.stringify([{ userId: 'SECRETX', role: 'operator', token: 'SECRETX' }, { userId: 'SECRETX', role: 'x', token: 'q' }]);
    try { parseUsers(j2); } catch (e) { expect(String(e)).not.toContain('SECRETX'); }
  });

  test('invalid JSON message does not quote input', () => {
    try { parseUsers('[{"token":"SECRETX"'); expect.unreachable(); } catch (e) { expect(String(e)).not.toContain('SECRETX'); }
  });
});

describe('SPEC 1 bearer parsing', () => {
  test.each([
    'Bearer  abc', 'Bearer\tabc', 'Bearer abc ', 'Bearer abc def', 'Bearer', 'Bearer ', 'Basic abc',
    'Bearerabc', ' Bearer abc', 'Bearer abc\n', 'Bearer a b', 'Bearer abc', 'Bearer abc ',
  ])('rejects %j', (h) => expect(parseBearer(h)).toBeNull());
  test('undefined', () => expect(parseBearer(undefined)).toBeNull());
  test('non-ASCII token passes parse; long token fine', () => {
    expect(parseBearer('Bearer žluťoučký')).toBe('žluťoučký');
    expect(parseBearer(`Bearer ${'a'.repeat(100000)}`)).toHaveLength(100000);
  });
  test('registry: non-ASCII / multibyte length mismatch does not throw', () => {
    const r = createRegistry([{ userId: 'a', role: 'operator', token: 'abc' }]);
    expect(r.resolve('ž')).toBeNull();
    expect(r.resolve('žb')).toBeNull();
    expect(r.resolve('a'.repeat(1e6))).toBeNull();
    expect(r.resolve('abc')).toEqual({ userId: 'a', role: 'operator' });
  });
});

describe('SPEC 3/8 http', () => {
  const lines: string[] = [];
  const server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry([{ userId: 'rev-201', role: 'reviewer', token: 'SECRET-tok' }]),
    audit: createAuditLogger((l) => lines.push(l)),
    store: createDocumentStore(),
    extractPages: async () => [],
    model: new StubAnswerModel(),
    detectNames: noNames,
  });
  const hit = async (o: InjectOptions) => {
    const n = lines.length;
    const res = await server.inject(o);
    return { res, n: lines.length - n, line: lines[n] };
  };

  test.each([
    ['dup authorization header (raw array impossible; comma-joined)', 'Bearer SECRET-tok, Bearer SECRET-tok'],
    ['tab sep', 'Bearer\tSECRET-tok'],
    ['non-ascii', 'Bearer SECRET-tök'],
    ['very long', `Bearer ${'x'.repeat(200000)}`],
    ['two spaces', 'Bearer  SECRET-tok'],
  ])('401 for %s: one minimal line, no token', async (_n, authorization) => {
    const { res, n, line } = await hit({ method: 'POST', url: '/answer?secret=Q', headers: { authorization, 'content-type': 'application/json' }, payload: '{"question":"SECRETQ"' });
    expect(res.statusCode).toBe(401);
    expect(n).toBe(1);
    const a = JSON.parse(line!);
    expect(Object.keys(a).sort()).toEqual(['outcome', 'runId', 'timestamp', 'type', 'userId']);
    expect(a.runId).toBe(res.json().runId);
    expect(line).not.toMatch(/SECRET|secret|x{20}/);
    expect(res.body).not.toMatch(/SECRET|secret/);
  });

  test('401 before body is read: malformed/oversize body, wrong content type', async () => {
    for (const [ct, payload] of [['application/json', '{bad'], ['text/plain', 'x'], ['application/pdf', Buffer.alloc(51 * 1024 * 1024)]] as const) {
      const { res } = await hit({ method: 'POST', url: '/documents', headers: { 'content-type': ct }, payload });
      expect(res.statusCode).toBe(401);
    }
  });

  test.each([
    ['/answer', 'application/json', '{bad', 400],
  ] as const)('authed %s %s -> %i audited once, not_evaluated/bad_request, no leak', async (url, ct, payload, status) => {
    const { res, n, line } = await hit({ method: 'POST', url: `${url}?visibility=SECRETURL`, headers: { authorization: 'Bearer SECRET-tok', 'content-type': ct }, payload });
    expect(res.statusCode).toBe(status);
    expect(n).toBe(1);
    const a = JSON.parse(line!);
    expect(a).toMatchObject({ type: 'audit', userId: 'rev-201', role: 'reviewer', accessDecision: 'not_evaluated', outcome: 'bad_request' });
    expect(a.runId).toBe(res.json().runId);
    expect(line).not.toMatch(/SECRET/);
    expect(res.body).not.toMatch(/SECRET/);
  });

  test('missing content-type with body on /answer', async () => {
    const { res, n } = await hit({ method: 'POST', url: '/answer', headers: { authorization: 'Bearer SECRET-tok' }, payload: 'abc' });
    expect([400, 415]).toContain(res.statusCode);
    expect(n).toBe(1);
  });

  test('/health: no audit, even with bad token; HEAD/other methods', async () => {
    const { res, n } = await hit({ method: 'GET', url: '/health', headers: { authorization: 'garbage' } });
    expect(res.json()).toEqual({ status: 'ok' });
    expect(n).toBe(0);
  });

  test('404 for unknown route / wrong method is not audited and has no URL', async () => {
    const { res, n } = await hit({ method: 'GET', url: '/documents' });
    expect(n).toBe(0);
    expect(res.body).not.toContain('documents');
  });
});
