import { noNames } from '../../src/privacy/ner.ts';
import { beforeEach, describe, expect, test } from 'vitest';
import { canAccess } from '../../src/access/policy.ts';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore, type DocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

const REV = { userId: 'rev-201', role: 'reviewer' } as const;
const REV2 = { userId: 'rev-202', role: 'reviewer' } as const;
const OP = { userId: 'op-101', role: 'operator' } as const;
const OP2 = { userId: 'op-102', role: 'operator' } as const;
const PAGES = [{ pageNumber: 1, text: 't', source: 'text' as const }];
const LIMIT = 50 * 1024 * 1024;
const pdf = (size: number) => Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(size - 5)]);

let lines: string[];
let store: DocumentStore;
let server: ReturnType<typeof buildServer>;
beforeEach(() => {
  lines = [];
  store = createDocumentStore();
  server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry([{ ...REV, token: 'r' }, { ...OP, token: 'o' }]),
    audit: createAuditLogger((l) => lines.push(l)),
    store,
    extractPages: async () => PAGES,
    model: new StubAnswerModel(),
    detectNames: noNames,
  });
});
const H = { authorization: 'Bearer r', 'content-type': 'application/pdf' };
const post = (url: string, o: object = {}) =>
  server.inject({ method: 'POST', url, headers: H, payload: pdf(10), ...o });
const audit = () => lines.map((l) => JSON.parse(l));

describe('SPEC 3 POST /documents query parsing', () => {
  test.each([
    '?visibility[]=shared',
    '?visibility=shared%00',
    '?visibility=%00',
    '?visibility=shared&allowedUserId[0]=x',
    '?visibility=shared&allowedUserId=a&allowedUserId=%20',
    '?visibility=shared&%5F%5Fproto%5F%5F[x]=1',
    '?visibility=shared&allowedUserId=a&extra=1',
    '?visibility=shared&visibility[]=shared',
  ])('400 for %s, nothing stored, audited not_evaluated', async (q) => {
    const r = await post(`/documents${q}`);
    expect(r.statusCode).toBe(400);
    expect(store.listAccessible(REV)).toEqual([]);
    expect(audit()[0]).toMatchObject({ accessDecision: 'not_evaluated', outcome: 'bad_request' });
  });

  test('allowedUserId with commas is one literal id, not split', async () => {
    const { documentId } = (await post('/documents?visibility=shared&allowedUserId=a,b')).json();
    expect(store.getAccessible({ ...REV, userId: 'a,b' }, documentId)?.allowedUserIds).toEqual(['a,b']);
  });

  test('visibility=reviewer + allowlist is stored as given', async () => {
    const { documentId } = (await post('/documents?visibility=reviewer&allowedUserId=rev-202')).json();
    expect(store.getAccessible(REV2, documentId)).toMatchObject({ visibility: 'reviewer', allowedUserIds: ['rev-202'] });
  });
});

describe('SPEC 3 check order', () => {
  test('401 beats everything (bad query, wrong CT), audit has only unauthorized', async () => {
    const r = await post('/documents?x=1', { headers: { authorization: 'Bearer nope', 'content-type': 'text/plain' } });
    expect(r.statusCode).toBe(401);
    expect(audit()[0]).toMatchObject({ userId: null, outcome: 'unauthorized' });
    expect(audit()[0].action).toBeUndefined();
  });
  test('403 beats 400/415 for operator', async () => {
    const r = await post('/documents?x=1', { headers: { authorization: 'Bearer o', 'content-type': 'text/plain' }, payload: '' });
    expect(r.statusCode).toBe(403);
    expect(audit()[0]).toMatchObject({ accessDecision: 'denied', outcome: 'forbidden' });
  });
  test('bad query beats wrong content type and bad magic', async () => {
    const r = await post('/documents?visibility=x', { headers: { ...H, 'content-type': 'text/plain' }, payload: 'zzz' });
    expect(r.statusCode).toBe(400);
  });
  test('wrong content type (415) beats bad magic', async () => {
    const r = await post('/documents?visibility=shared', { headers: { ...H, 'content-type': 'text/plain' }, payload: 'zzz' });
    expect(r.statusCode).toBe(415);
  });
  test('%PDF- not at offset 0 is 400', async () => {
    const r = await post('/documents?visibility=shared', { payload: Buffer.concat([Buffer.from('\n'), pdf(10)]) });
    expect(r.statusCode).toBe(400);
    expect(store.listAccessible(REV)).toEqual([]);
  });
});

describe('SPEC 3 body limit applies to /documents only', () => {
  test('exactly 50 MB accepted', async () => {
    expect((await post('/documents?visibility=shared', { payload: pdf(LIMIT) })).statusCode).toBe(201);
  });
  test('50 MB + 1 is 413, nothing stored, audited bad_request', async () => {
    const r = await post('/documents?visibility=shared', { payload: pdf(LIMIT + 1) });
    expect(r.statusCode).toBe(413);
    expect(store.listAccessible(REV)).toEqual([]);
    expect(audit()).toHaveLength(1);
  });
});

describe('SPEC 2 canAccess incl. allowlist on shared docs', () => {
  test.each([
    [OP, 'shared', [], true],
    [OP, 'shared', ['op-102'], false],
    [OP2, 'shared', ['op-102'], true],
    [OP, 'reviewer', [], false],
    [OP, 'reviewer', ['op-101'], false],
    [REV, 'reviewer', [], true],
    [REV, 'reviewer', ['rev-202'], false],
    [REV2, 'reviewer', ['rev-202'], true],
    [REV, 'shared', ['rev-202'], false],
  ] as const)('%j %s %j -> %s', (user, visibility, allowedUserIds, expected) => {
    expect(canAccess(user, { visibility, allowedUserIds })).toBe(expected);
  });

  test('documentId is random, not sequential', () => {
    const ids = Array.from({ length: 5 }, () => store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'x' }, PAGES).documentId);
    expect(new Set(ids).size).toBe(5);
    ids.forEach((id) => expect(id).toMatch(/^doc-[0-9a-f-]{20,}$/));
  });

  test('store.listAccessible applies the allowlist', () => {
    store.add({ visibility: 'shared', allowedUserIds: ['op-102'], uploadedBy: 'x' }, PAGES);
    expect(store.listAccessible(OP)).toEqual([]);
    expect(store.listAccessible(OP2)).toHaveLength(1);
  });
});
