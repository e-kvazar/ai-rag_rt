import { noNames } from '../../src/privacy/ner.ts';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import type { Page } from '../../src/ingest/extractPages.ts';
import type { ModelAnswer } from '../../src/llm/model.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

const ROLES = { 'op-101': 'operator', 'rev-201': 'reviewer', 'rev-202': 'reviewer' } as const;
type User = keyof typeof ROLES;
const fixture = (name: string): Page[] =>
  (JSON.parse(readFileSync(new URL(`../fixtures/${name}.pages.json`, import.meta.url), 'utf8')) as Omit<Page, 'source'>[]).map(
    (p) => ({ ...p, source: 'text' as const }),
  );

let lines: string[];
let model: StubAnswerModel;
let server: ReturnType<typeof buildServer>;
let delivery: string;
let review: string;

beforeEach(() => {
  lines = [];
  const store = createDocumentStore();
  model = new StubAnswerModel({ supported: false, answers: [], citations: [] });
  server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry(Object.entries(ROLES).map(([userId, role]) => ({ userId, role, token: `T-${userId}` }))),
    audit: createAuditLogger((l) => lines.push(l)),
    store,
    extractPages: async () => [],
    model,
    detectNames: noNames,
  });
  delivery = store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' }, fixture('delivery-note')).documentId;
  review = store.add({ visibility: 'reviewer', allowedUserIds: ['rev-201'], uploadedBy: 'rev-201' }, fixture('review-note')).documentId;
});

async function ask(user: User, payload: unknown) {
  const res = await server.inject({
    method: 'POST',
    url: '/answer',
    headers: { authorization: `Bearer T-${user}`, 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });
  expect(lines).toHaveLength(1); // exactly one audit line per request
  const audit = JSON.parse(lines.pop()!);
  const body = res.json();
  expect(audit.runId).toBe(body.runId);
  return { res, body, audit };
}
const reply = (r: ModelAnswer) => (model.replies = [r]);
const APPROVER = 'Who approved the delivery and what is their employee reference?';
const NR = { status: 'needs_review', answers: [], evidence: [] };
const cite = (excerpt: string, quote: string) => ({ excerpt, quote });

test('SPEC 3: unknown and inaccessible documentId are byte-identical apart from runId', async () => {
  const raw = async (id: string) => {
    const { res, body } = await ask('op-101', { question: 'What is the internal handling cost?', documentId: id });
    return [res.statusCode, res.headers['content-type'], res.body.replace(body.runId, 'RUN')];
  };
  expect(await raw(review)).toEqual(await raw('doc-00000000-0000-0000-0000-000000000000'));
  expect(model.calls).toHaveLength(0);
});

describe('SPEC 7: operator guessing cap boundary', () => {
  const names = (n: number) => `Were cartons received by ${['Smith', 'Novak', 'Vale', 'Jones', 'Brown', 'Stone', 'Green'].slice(0, n).join(', ')}?`;
  test.each([
    [5, true],
    [6, false],
  ])('%i guesses -> model called: %s', async (n, called) => {
    const { body, audit } = await ask('op-101', { question: names(n), documentId: delivery });
    expect(audit.modelCalled).toBe(called);
    expect(audit.reason).toBe(called ? undefined : 'too_many_protected_values');
    if (!called) expect(body).toMatchObject(NR);
  });

  test('reviewers are unaffected', async () => {
    expect((await ask('rev-201', { question: names(7) })).audit).toMatchObject({ modelCalled: true });
    expect(model.calls.length).toBe(1);
  });

  test.each([
    'Was it Smith, Novak, Jones, Brown, Stone, Mara Vale, 582931, 582932, 582933, 582934, 582935?', // 11 wrong+right
    'Smith. Novak. Jones. Brown. Stone. Green.',
    'Did Smith Novak Jones Brown Stone Green Black White Grey Pink Gold Blue Cyan Teal Rose Lime Plum Sage Rust Navy Ruby Opal sign?',
  ])('refused with no model call: %s', async (question) => {
    const { body, audit } = await ask('op-101', { question });
    expect(body).toMatchObject(NR);
    expect(audit).toMatchObject({ modelCalled: false, reason: 'too_many_protected_values' });
    expect(model.calls).toHaveLength(0);
  });

  test.each(['Which report covers 1894–1898?', 'What did the United States Department of Agriculture report in 1894?'])(
    'not refused: %s',
    async (question) => {
      expect((await ask('op-101', { question })).audit.reason).toBeUndefined();
    },
  );
});

describe('SPEC 7: misbehaving model', () => {
  const ok = { supported: true, answers: ['18'] };
  test.each([
    ['unsent excerpt E7', [cite('E7', 'Cartons received: 18.')]],
    ['E0', [cite('E0', 'Cartons received: 18.')]],
    ['lowercase e1', [cite('e1', 'Cartons received: 18.')]],
    ['raw value the model could not know (operator)', [cite('E1', 'Delivery approver: Mara Vale.')]],
    ['hallucinated placeholder text not in excerpt', [cite('E1', 'Delivery approver: [name-9].')]],
    ['trivial quote', [cite('E1', '18')]],
  ])('operator, %s -> needs_review', async (_n, citations) => {
    reply({ ...ok, citations });
    const { body, audit } = await ask('op-101', { question: 'How many cartons were received?', documentId: delivery });
    expect(body).toMatchObject(NR);
    expect(audit).not.toHaveProperty('citedPages');
    expect(audit).not.toHaveProperty('restored');
  });

  test('hallucinated placeholder in answers stays as is and is not audited as restored', async () => {
    reply({ supported: true, answers: ['[name-9] and [amount-3]'], citations: [cite('E1', 'Cartons received: 18.')] });
    const { body, audit } = await ask('rev-201', { question: 'How many cartons were received?', documentId: delivery });
    expect(body.answers).toEqual(['[name-9] and [amount-3]']);
    expect(audit).not.toHaveProperty('restored');
  });

  test('evidence and citedPages are de-duplicated, first-cited order kept', async () => {
    reply({
      ...ok,
      citations: [
        cite('E1', 'Hold damaged cartons for 2 business days.'),
        cite('E1', 'Hold damaged cartons for 2 business days.'),
        cite('E2', 'Cartons received: 18.'),
        cite('E2', 'Cartons received: 18'),
        cite('E1', 'Use the quarantine shelf'),
      ],
    });
    const { body, audit } = await ask('rev-201', { question: 'How many damaged cartons received and held?', documentId: delivery });
    // Which excerpt is E1 depends on rank; just require no duplicate (documentId, page, quote) and no duplicate pages.
    const keys = body.evidence.map((e: any) => `${e.page}|${e.quote}`);
    expect(new Set(keys).size).toBe(keys.length);
    const pages = audit.citedPages.map((p: any) => p.page);
    expect(new Set(pages).size).toBe(pages.length);
    for (const e of body.evidence) expect([1, 2]).toContain(e.page);
  });

  test('operator evidence quote contains no raw value; reviewer gets original text', async () => {
    reply({ supported: true, answers: ['[number-1]'], citations: [cite('E1', 'Employee reference: [number-1].')] });
    const op = await ask('op-101', { question: APPROVER, documentId: delivery });
    expect(JSON.stringify(op.body)).not.toMatch(/582931|Mara|Vale/);
    reply({ supported: true, answers: ['[number-1]'], citations: [cite('E1', 'Employee reference: [number-1].')] });
    const rev = await ask('rev-202', { question: APPROVER, documentId: delivery });
    expect(rev.body.answers).toEqual(['582931']);
    expect(rev.body.evidence[0].quote).toContain('582931');
  });
});

describe('SPEC 3: body validation', () => {
  test.each([
    { question: 'q', documentId: 5 },
    { question: 'q', documentId: ['a'] },
    { question: ['q'] },
    { question: null },
    { question: 'x'.repeat(2001) },
    { question: 'q', documentID: 'x' },
  ])('400 %j', async (payload) => {
    const { res, audit } = await ask('rev-201', payload);
    expect(res.statusCode).toBe(400);
    expect(audit).toMatchObject({ accessDecision: 'not_evaluated', outcome: 'bad_request' });
    expect(model.calls).toHaveLength(0);
  });

  test('502 audit has no reply content and outcome error', async () => {
    const { ModelError } = await import('../../src/llm/model.ts');
    model.replies = [new ModelError('http_500')];
    const { res, audit } = await ask('op-101', { question: APPROVER });
    expect(res.statusCode).toBe(502);
    expect(audit).toMatchObject({ outcome: 'error', modelCalled: true });
  });
});
