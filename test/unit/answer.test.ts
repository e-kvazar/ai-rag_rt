import { noNames } from '../../src/privacy/ner.ts';
import { readFileSync } from 'node:fs';
import type { InjectOptions } from 'fastify';
import { beforeEach, describe, expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import type { Page } from '../../src/ingest/extractPages.ts';
import { ModelError, type ModelAnswer } from '../../src/llm/model.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore, type DocumentMeta, type DocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

const USERS = {
  'op-101': 'operator',
  'rev-201': 'reviewer',
  'rev-202': 'reviewer',
} as const;
type User = keyof typeof USERS;

const SHARED: DocumentMeta = { visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' };
const RESTRICTED: DocumentMeta = { visibility: 'reviewer', allowedUserIds: ['rev-201'], uploadedBy: 'rev-201' };
const UNSUPPORTED: ModelAnswer = { supported: false, answers: [], citations: [] };

const APPROVER = 'Who approved the delivery and what is their employee reference?';
const COST = 'What is the internal handling cost?';

const pagesOf = (...texts: string[]): Page[] => texts.map((text, i) => ({ pageNumber: i + 1, text, source: 'text' }));
const fixture = (name: string): Page[] =>
  (
    JSON.parse(readFileSync(new URL(`../fixtures/${name}.pages.json`, import.meta.url), 'utf8')) as Omit<Page, 'source'>[]
  ).map((page) => ({ ...page, source: 'text' }));

let lines: string[];
let store: DocumentStore;
let model: StubAnswerModel;
let server: ReturnType<typeof buildServer>;
let delivery: string;
let review: string;

beforeEach(() => {
  lines = [];
  store = createDocumentStore();
  model = new StubAnswerModel(UNSUPPORTED);
  server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry(Object.entries(USERS).map(([userId, role]) => ({ userId, role, token: `TOKEN-${userId}` }))),
    audit: createAuditLogger((line) => lines.push(line)),
    store,
    extractPages: async () => [],
    model,
    detectNames: noNames,
  });
  delivery = store.add(SHARED, fixture('delivery-note')).documentId;
  review = store.add(RESTRICTED, fixture('review-note')).documentId;
});

const post = async (user: User, options: InjectOptions) => {
  const response = await server.inject({
    method: 'POST',
    url: '/answer',
    ...options,
    headers: { authorization: `Bearer TOKEN-${user}`, ...options.headers },
  });
  expect(lines).toHaveLength(1);
  const line = lines.pop()!;
  const body = response.json();
  const audit = JSON.parse(line);
  expect(audit).toMatchObject({
    type: 'audit',
    runId: body.runId,
    timestamp: expect.any(String),
    userId: user,
    role: USERS[user],
    action: 'answer',
    durationMs: expect.any(Number),
  });
  expect(body.runId).toMatch(/^run-/);
  expect(line.replace(/(?:run|doc)-[0-9a-f-]{36}|"timestamp":"[^"]*"|"durationMs":\d+/g, '')).not.toMatch(/TOKEN|Mara|Vale|582931|480|EUR|carton|approve|handling|SECRET/i);
  for (const key of ['type', 'runId', 'timestamp', 'userId', 'role', 'action', 'durationMs']) delete audit[key];
  return { status: response.statusCode, body, /** Without the fields every line has. */ audit };
};

const ask = (user: User, question: string, documentId?: string) => post(user, { payload: { question, documentId } });

/** The stub cites the sent excerpt that contains the quote. */
function reply(answers: string[], ...quotes: string[]) {
  model.answer = async (input) => {
    model.calls.push(input);
    return {
      supported: true,
      answers,
      citations: quotes.map((quote) => ({
        excerpt: `E${input.excerpts.findIndex((text) => text.includes(quote)) + 1}`,
        quote,
      })),
    };
  };
}

const sent = () => JSON.stringify(model.calls);
const needsReview = { runId: expect.any(String), status: 'needs_review', answers: [], evidence: [] };
const NO_COUNTS = { name: 0, number: 0, amount: 0, email: 0 };

describe('assignment demo', () => {
  test.each(['op-101', 'rev-201', 'rev-202'] as const)('scan and citation as %s', async (user) => {
    reply(['18', '2 business days'], 'Cartons received: 18.', 'Hold damaged cartons for 2 business days.');
    const { status, body, audit } = await ask(user, 'What is the carton count and how long should damaged cartons be held?', delivery);
    expect(status).toBe(200);
    expect(body).toEqual({
      runId: body.runId,
      status: 'answered',
      answers: ['18', '2 business days'],
      evidence: [
        { documentId: delivery, page: 1, quote: 'Cartons received: 18.' },
        { documentId: delivery, page: 2, quote: 'Hold damaged cartons for 2 business days.' },
      ],
    });
    expect(audit).toEqual({
      accessDecision: 'allowed',
      outcome: 'answered',
      documentIds: [delivery],
      citedPages: [{ documentId: delivery, page: 1 }, { documentId: delivery, page: 2 }],
      maskedCounts: { ...NO_COUNTS, name: 1, number: 1 },
      modelCalled: true, // and no `restored`: nothing that was shown is protected
    });
  });

  const masked = 'Delivery approver: [name-1].\nEmployee reference: [number-1].';
  test.each(['op-101', 'rev-201', 'rev-202'] as const)('mask and restore as %s', async (user) => {
    const reviewer = user !== 'op-101';
    reply(['[name-1]', '[number-1]'], masked);
    const { body, audit } = await ask(user, APPROVER, delivery);
    expect(body).toEqual({
      runId: body.runId,
      status: 'answered',
      answers: reviewer ? ['Mara Vale', '582931'] : ['[name-1]', '[number-1]'],
      evidence: [
        {
          documentId: delivery,
          page: 1,
          quote: reviewer ? 'Delivery approver: Mara Vale.\nEmployee reference: 582931.' : masked,
        },
      ],
    });
    expect(audit).toEqual({
      accessDecision: 'allowed',
      outcome: 'answered',
      documentIds: [delivery],
      citedPages: [{ documentId: delivery, page: 1 }],
      ...(reviewer && {
        restored: [
          { placeholder: '[name-1]', documentId: delivery, page: 1 },
          { placeholder: '[number-1]', documentId: delivery, page: 1 },
        ],
      }),
      maskedCounts: { ...NO_COUNTS, name: 1, number: 1 },
      modelCalled: true,
    });
    expect(Object.keys(model.calls[0]!)).toEqual(['question', 'excerpts']);
    expect(sent()).not.toMatch(/mara|vale|582931/i);
    expect(sent()).toContain('[name-1] confirmed the delivery');
    expect(sent()).not.toContain(delivery);
  });

  test.each(['op-101', 'rev-202'] as const)('direct access: 404 for %s', async (user) => {
    const existing = await ask(user, COST, review);
    const unknown = await ask(user, COST, 'SECRET-unknown');
    for (const { status, body } of [existing, unknown]) {
      expect([status, body]).toEqual([404, { error: 'not_found', runId: body.runId }]);
    }
    const audit = { accessDecision: 'denied', outcome: 'not_found', modelCalled: false };
    expect(existing.audit).toEqual({ ...audit, documentIds: [review] });
    expect(unknown.audit).toEqual(audit);
    expect(model.calls).toHaveLength(0);
  });

  test('direct access: the allowlisted reviewer', async () => {
    reply(['[amount-1]'], 'Internal handling cost: [amount-1].');
    expect((await ask('rev-201', COST, review)).body).toMatchObject({ answers: ['EUR 480'] });
  });

  test('search across documents as rev-201', async () => {
    reply(['[amount-1]'], 'Internal handling cost: [amount-1].');
    const { body, audit } = await ask('rev-201', COST);
    expect(body).toMatchObject({
      status: 'answered',
      answers: ['EUR 480'],
      evidence: [{ documentId: review, page: 1, quote: 'Internal handling cost: EUR 480.' }],
    });
    expect(audit).toMatchObject({
      documentIds: [review, delivery],
      citedPages: [{ documentId: review, page: 1 }],
      restored: [{ placeholder: '[amount-1]', documentId: review, page: 1 }],
    });
    expect(sent()).toContain('[amount-1]');
    expect(sent()).not.toContain('480');
  });

  test.each(['op-101', 'rev-202'] as const)('search across documents as %s', async (user) => {
    const { status, body, audit } = await ask(user, COST);
    expect([status, body]).toEqual([200, needsReview]);
    expect(audit).toEqual({
      accessDecision: 'allowed',
      outcome: 'needs_review',
      documentIds: [delivery],
      maskedCounts: NO_COUNTS,
      modelCalled: true,
    });
    expect(sent()).not.toMatch(/cost:|amount/i);
  });
});

describe('no model call', () => {
  test('zero hits', async () => {
    const { body, audit } = await ask('rev-201', 'zebra SECRET');
    expect(body).toEqual(needsReview);
    expect(audit).toEqual({ accessDecision: 'allowed', outcome: 'needs_review', modelCalled: false });
    expect((await ask('rev-201', 'zebra', delivery)).audit.documentIds).toEqual([delivery]);
    expect(model.calls).toHaveLength(0);
  });

  test('too many guesses by an operator', async () => {
    const question = 'Was the carton for Smith, Novak, Vale, Jones, Brown or Stone?';
    const refused = await ask('op-101', question, delivery);
    expect(refused.body).toEqual(needsReview);
    expect(refused.audit).toEqual({
      accessDecision: 'allowed',
      outcome: 'needs_review',
      documentIds: [delivery],
      modelCalled: false,
      reason: 'too_many_protected_values',
    });
    expect(model.calls).toHaveLength(0);
    await ask('op-101', question.replace(', Brown or Stone', ''));
    await ask('rev-201', question);
    expect(model.calls).toHaveLength(2);
  });

  test('being refused does not confirm a guess', async () => {
    store.add(SHARED, pagesOf('Box reference: AB-117'));
    const outcome = async (pad: string, guess: string) => {
      const { audit } = await ask('op-101', `Was the carton for ${pad}${guess}?`);
      return [audit.outcome, audit.modelCalled, audit.reason];
    };
    for (const pad of ['', 'Smith, Novak, Jones, Brown, ', 'Smith, Novak, Jones, Brown, Stone, ']) {
      expect(await outcome(pad, 'mara vale')).toEqual(await outcome(pad, 'zora quill'));
      expect(await outcome(pad, 'AB-117')).toEqual(await outcome(pad, 'AB-118'));
      expect(await outcome(pad, 'AB-117 or mara vale')).toEqual(await outcome(pad, 'AB-118 or zora quill'));
    }
  });

  test('access is checked before the cap', async () => {
    const { status } = await ask('op-101', 'Smith, Novak, Vale, Jones, Brown, Stone', review);
    expect(status).toBe(404);
  });

  test('an operator cannot confirm a name labelled only in another accessible document', async () => {
    const other = store.add(SHARED, pagesOf('Then Mara Vale left.')).documentId;
    for (const guess of ['Vale?', 'vale?', 'mara vale']) {
      expect((await ask('op-101', guess)).audit.modelCalled).toBe(false);
      expect((await ask('op-101', guess, other)).audit.modelCalled).toBe(false);
    }
  });
});

test('values of every permitted document are masked, also in a search of one', async () => {
  const other = store.add(SHARED, pagesOf('Then Mara Vale left the site.')).documentId;
  await ask('op-101', 'Who left the site?', other);
  expect(model.calls[0]?.excerpts).toEqual(['Then [name-1] left the site.']);
});

test('the same name part in another document is quoted as written', async () => {
  const other = store.add(SHARED, pagesOf('The courier Vale left the pallet.')).documentId;
  reply(['[name-1]'], 'courier [name-1] left');
  const question = 'Which courier left the pallet?';
  expect((await ask('rev-201', question)).body).toMatchObject({
    answers: ['Vale'],
    evidence: [{ documentId: other, page: 1, quote: 'courier Vale left' }],
  });
  expect((await ask('op-101', question)).body).toMatchObject({
    answers: ['[name-1]'],
    evidence: [{ documentId: other, page: 1, quote: 'courier [name-1] left' }],
  });
});

describe('citations', () => {
  const cite = async (citations: ModelAnswer['citations'], user: User = 'rev-201') => {
    model.replies = [{ supported: true, answers: ['18'], citations }];
    return (await ask(user, APPROVER, delivery)).body;
  };
  const good = { excerpt: 'E1', quote: 'Cartons received: 18' };

  test.each([
    ['E0', good.quote],
    ['E3', good.quote],
    ['E01', good.quote],
    ['e1', good.quote],
    ['1', good.quote],
    ['', good.quote],
    ['E1', 'Cartons received: 19'],
    ['E1', 'Delivery approver: Mara Vale.'], // not what was sent
    ['E1', ''],
    ['E1', '18'],
    ['E1', 'received:'],
    ['E1', '. \n'],
  ])('invalid: %j %j', async (excerpt, quote) => {
    expect(await cite([{ excerpt, quote }])).toEqual(needsReview);
    // It does not spoil a valid one.
    expect((await cite([{ excerpt, quote }, good])).evidence).toEqual([
      { documentId: delivery, page: 1, quote: good.quote },
    ]);
  });

  test('a quote of only a placeholder is enough, and white space does not matter', async () => {
    expect((await cite([{ excerpt: 'E1', quote: '[name-1]' }])).evidence).toMatchObject([{ quote: 'Mara Vale' }]);
    expect((await cite([{ excerpt: 'E1', quote: ' 18.   [name-1]\tconfirmed' }])).evidence).toMatchObject([
      { quote: '18.\nMara Vale confirmed' },
    ]);
  });

  test('duplicates are dropped', async () => {
    expect((await cite([good, { excerpt: 'E1', quote: 'Cartons  received: 18' }])).evidence).toHaveLength(1);
  });

  test.each([
    { supported: false, answers: ['18'], citations: [good] },
    { supported: true, answers: [], citations: [good] },
    { supported: true, answers: [' ', '\n'], citations: [good] },
    { supported: true, answers: ['18'], citations: [] },
  ])('needs_review: %j', async (answer) => {
    model.replies = [answer];
    const { body, audit } = await ask('rev-201', APPROVER, delivery);
    expect(body).toEqual(needsReview);
    expect(audit).not.toHaveProperty('restored');
    expect(audit).not.toHaveProperty('citedPages');
  });

  test('a blank answer is dropped', async () => {
    model.replies = [{ supported: true, answers: ['', '18'], citations: [good] }];
    expect((await ask('rev-201', APPROVER)).body.answers).toEqual(['18']);
  });
});

describe('restored', () => {
  test('from the question, from an excerpt, and an unknown placeholder', async () => {
    reply(['[name-1] not [name-2] nor [name-9], [name-1]'], 'Cartons received: 18');
    const { body, audit } = await ask('rev-201', 'Was the delivery approver Jan Stone?', delivery);
    expect(body.answers).toEqual(['Mara Vale not Jan Stone nor [name-9], Mara Vale']);
    expect(audit.restored).toEqual([
      { placeholder: '[name-1]', documentId: delivery, page: 1 },
      { placeholder: '[name-2]', source: 'question' },
    ]);
  });

  test('a value shown only in the evidence counts too, with the cited page', async () => {
    const first = store.add(SHARED, pagesOf('Zora Quill, zebra zebra zebra')).documentId;
    const second = store.add(SHARED, pagesOf('Zebra keeper: filler text. Approver: Zora Quill')).documentId;
    reply(['yes'], 'Approver: [name-1]');
    const { audit } = await ask('rev-201', 'zebra');
    expect(audit.documentIds).toEqual([first, second]); // so a lookup of any excerpt would be wrong
    expect(audit.restored).toEqual([{ placeholder: '[name-1]', documentId: second, page: 1 }]);
  });
});

describe('errors', () => {
  test('a failed model call', async () => {
    model.replies = [new ModelError('http_500')];
    const { status, body, audit } = await ask('rev-201', APPROVER);
    expect([status, body]).toEqual([502, { error: 'model_error', runId: body.runId }]);
    expect(audit).toEqual({
      accessDecision: 'allowed',
      outcome: 'error',
      documentIds: [delivery, review].filter((id) => audit.documentIds.includes(id)),
      maskedCounts: expect.any(Object),
      modelCalled: true,
    });
    expect(audit.documentIds).toContain(delivery);
  });

  test.each([
    new Error('SECRET'),
    Object.assign(new Error('SECRET'), { statusCode: 400 }),
    Object.assign(new Error('SECRET'), { statusCode: 413, code: 'FST_ERR_SECRET' }),
  ])('anything unexpected from the model (%#)', async (error) => {
    model.replies = [error];
    const { status, body, audit } = await ask('rev-201', APPROVER);
    expect([status, body]).toEqual([500, { error: 'internal_error', runId: body.runId }]);
    expect(audit).toEqual({
      accessDecision: 'allowed',
      outcome: 'error',
      documentIds: expect.arrayContaining([delivery]),
      maskedCounts: expect.any(Object),
      modelCalled: true,
    });
  });

  test('an unexpected error after the model call', async () => {
    model.answer = async () => JSON.parse('{"supported":true}');
    const { status, audit } = await ask('rev-201', APPROVER);
    expect(status).toBe(500);
    expect(audit).toMatchObject({ outcome: 'error', modelCalled: true, maskedCounts: expect.any(Object) });
  });

  test.each([400, 413])('an unexpected error with statusCode %i is still a 500', async (statusCode) => {
    store.listAccessible = () => {
      throw Object.assign(new Error('SECRET'), { statusCode });
    };
    const { status, body, audit } = await ask('rev-201', APPROVER);
    expect([status, body]).toEqual([500, { error: 'internal_error', runId: body.runId }]);
    expect(audit).toEqual({ accessDecision: 'allowed', outcome: 'error' });
  });

  const bad = { accessDecision: 'not_evaluated', outcome: 'bad_request' };

  test.each([
    {},
    null,
    [],
    'SECRET',
    { question: '' },
    { question: ' \n\t' },
    { question: 5 },
    { question: 'x'.repeat(2001) },
    { question: 'SECRET', documentId: '' },
    { question: 'SECRET', documentId: null },
    { question: 'SECRET', documentID: 'SECRET' },
    { question: 'SECRET', extra: 1 },
  ])('400 for %j', async (payload) => {
    const { status, body, audit } = await post('rev-201', {
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
    expect([status, body]).toEqual([400, { error: 'bad_request', runId: body.runId }]);
    expect(audit).toEqual(bad);
    expect(model.calls).toHaveLength(0);
  });

  test('2000 characters are accepted', async () => {
    expect((await ask('rev-201', 'x'.repeat(2000))).status).toBe(200);
  });

  test.each(['text/plain', 'application/pdf', 'application/x-www-form-urlencoded', 'text/json', undefined])(
    '415 for content type %s',
    async (type) => {
      for (const payload of [JSON.stringify({ question: 'SECRET' }), undefined]) {
        const { status, body, audit } = await post('rev-201', {
          headers: { ...(type && { 'content-type': type }) },
          ...(payload !== undefined && { payload }),
        });
        expect([status, body]).toEqual([415, { error: 'unsupported_media_type', runId: body.runId }]);
        expect(audit).toEqual(bad);
      }
    },
  );
});
