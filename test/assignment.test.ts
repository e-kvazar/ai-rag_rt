/**
 * The assignment's required demo and tests, over HTTP, with a stubbed model and no network.
 * Edge cases are in test/unit and test/spec.
 */
import { fork, spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { createAuditLogger } from '../src/audit/logger.ts';
import type { ModelAnswer } from '../src/llm/model.ts';
import {
  API_KEY,
  CANARY,
  demoModel,
  type DemoFiles,
  FIXTURE_FILES,
  fixturePages,
  openAIModel,
  QUESTIONS,
  realFiles,
  startDemo,
  USERS,
  type UserId,
} from './support/demo.ts';
import { StubAnswerModel } from './support/stubModel.ts';

const PROTECTED = /mara|vale|582931|480/i;

const real = await realFiles(); // undefined if pdf/ is missing: then only the fixtures run
const rows: [string, DemoFiles][] = [['text fixtures', FIXTURE_FILES]];
if (real) rows.push(['real PDFs', real]);
describe.each(rows)('demo with %s', (_, files) => {
  let auditLines: string[];
  let demo: Awaited<ReturnType<typeof startDemo>>;
  const audit = createAuditLogger((line) => auditLines.push(line));
  const lastAudit = () => JSON.parse(auditLines.at(-1)!);

  beforeEach(() => {
    auditLines = [];
  });
  afterEach(() => demo.close());

  describe('stubbed model', () => {
    let model: StubAnswerModel;

    beforeEach(async () => {
      model = new StubAnswerModel(demoModel);
      demo = await startDemo({ model, audit, files });
    });

    const answered = (body: { runId?: string }, answers: string[], ...evidence: object[]) =>
      expect(body).toEqual({ runId: expect.stringMatching(/^run-/), status: 'answered', answers, evidence });
    const needsReview = (body: { runId?: string }) =>
      expect(body).toEqual({ runId: expect.stringMatching(/^run-/), status: 'needs_review', answers: [], evidence: [] });

    test.each<UserId>(['op-101', 'rev-201', 'rev-202'])('scan and citation: the carton count and the holding time for %s', async (user) => {
      const { status, body } = await demo.ask(user, QUESTIONS.cartons);
      expect(status).toBe(200);
      answered(
        body,
        ['18', '2 business days'],
        { documentId: demo.delivery, page: 1, quote: 'Cartons received: 18.' },
        { documentId: demo.delivery, page: 2, quote: 'Hold damaged cartons for 2 business days.' },
      );
    });

    test('mask and restore: the operator sees placeholders, the reviewer sees values, the model sees placeholders for both', async () => {
      const operator = await demo.ask('op-101', QUESTIONS.approver, demo.delivery);
      const operatorAudit = lastAudit();
      const reviewer = await demo.ask('rev-201', QUESTIONS.approver, demo.delivery);

      const source = { documentId: demo.delivery, page: 1 };
      answered(operator.body, ['[name-1]', '[number-1]'], {
        ...source,
        quote: 'Delivery approver: [name-1].\nEmployee reference: [number-1].',
      });
      answered(reviewer.body, ['Mara Vale', '582931'], {
        ...source,
        quote: 'Delivery approver: Mara Vale.\nEmployee reference: 582931.',
      });

      expect(model.calls).toHaveLength(2);
      expect(model.calls[0]).toEqual(model.calls[1]);
      expect(model.calls[0]!.excerpts[0]).toContain('Delivery approver: [name-1].\nEmployee reference: [number-1].');
      expect(JSON.stringify(model.calls)).not.toMatch(PROTECTED);

      expect(operatorAudit).not.toHaveProperty('restored');
      expect(lastAudit()).toMatchObject({
        runId: reviewer.body.runId,
        restored: [{ placeholder: '[name-1]', ...source }, { placeholder: '[number-1]', ...source }],
      });
    });

    test('direct access: the reviewer on the allowlist gets an answer', async () => {
      const { status, body } = await demo.ask('rev-201', QUESTIONS.cost, demo.review);
      expect(status).toBe(200);
      answered(body, ['EUR 480'], { documentId: demo.review, page: 1, quote: 'Internal handling cost: EUR 480.' });
    });

    test.each<UserId>(['rev-202', 'op-101'])('direct access: %s gets a 404 before any model call', async (user) => {
      const { status, body } = await demo.ask(user, QUESTIONS.cost, demo.review);
      expect([status, body]).toEqual([404, { error: 'not_found', runId: body.runId }]);
      expect(model.calls).toHaveLength(0);
      expect(lastAudit()).toMatchObject({
        runId: body.runId,
        userId: user,
        accessDecision: 'denied',
        outcome: 'not_found',
        documentIds: [demo.review],
        modelCalled: false,
      });
    });

    test('search across documents: rev-201 gets EUR 480 with a citation, the model gets [amount-1]', async () => {
      const { body } = await demo.ask('rev-201', QUESTIONS.cost);
      answered(body, ['EUR 480'], { documentId: demo.review, page: 1, quote: 'Internal handling cost: EUR 480.' });
      expect(model.calls[0]!.excerpts[0]).toContain('Internal handling cost: [amount-1].');
      expect(JSON.stringify(model.calls)).not.toMatch(PROTECTED);
    });

    test.each<UserId>(['rev-202', 'op-101'])('search across documents: needs_review for %s, whose search excludes the reviewer note', async (user) => {
      const { status, body } = await demo.ask(user, QUESTIONS.cost);
      expect(status).toBe(200);
      needsReview(body);
      expect(lastAudit().documentIds).not.toContain(demo.review);
      expect(JSON.stringify(model.calls)).not.toMatch(/handling cost:|amount/i);
    });

    test('outbound payload: values in the question are masked too, with the same placeholders as in the excerpts', async () => {
      await demo.ask('rev-201', QUESTIONS.protectedValues);
      const { question, excerpts } = model.calls[0]!;
      expect(question).toBe('Did [name-1], employee reference [number-1], approve the handling cost of [amount-1]?');
      for (const placeholder of ['[name-1]', '[number-1]', '[amount-1]']) expect(excerpts.join()).toContain(placeholder);
      expect(JSON.stringify(model.calls)).not.toMatch(PROTECTED);
    });

    const valid = { excerpt: 'E1', quote: 'Cartons received: 18.' };
    test.each<[string, ModelAnswer]>([
      ['the model says the excerpts do not support an answer', { supported: false, answers: ['18'], citations: [valid] }],
      ['the quote is made up', { supported: true, answers: ['19'], citations: [{ excerpt: 'E1', quote: 'Cartons received: 19.' }] }],
      ['the cited excerpt was never sent', { supported: true, answers: ['18'], citations: [{ ...valid, excerpt: 'E9' }] }],
    ])('needs_review: %s', async (_, reply) => {
      model.replies = [reply];
      const { status, body } = await demo.ask('rev-201', QUESTIONS.approver, demo.delivery);
      expect(status).toBe(200);
      needsReview(body);
      expect(model.calls).toHaveLength(1);
      // Only the reply is to blame.
      model.replies = [{ supported: true, answers: ['18'], citations: [valid] }];
      expect((await demo.ask('rev-201', QUESTIONS.approver, demo.delivery)).body.status).toBe('answered');
    });

    test('audit: the access decision of an invalid request is not_evaluated', async () => {
      const { status, body } = await demo.ask('rev-201', { question: '' });
      expect(status).toBe(400);
      expect(lastAudit()).toMatchObject({ runId: body.runId, accessDecision: 'not_evaluated', outcome: 'bad_request' });
      expect(model.calls).toHaveLength(0);
    });

    test('audit: an unknown document ID is never logged', async () => {
      expect((await demo.ask('rev-201', QUESTIONS.cost, 'no-such-document')).status).toBe(404);
      expect(lastAudit()).toMatchObject({ accessDecision: 'denied', outcome: 'not_found' });
      expect(auditLines.join()).not.toContain('no-such-document');
      expect(model.calls).toHaveLength(0);
    });
  });

  describe('real model integration: the actual HTTP requests', () => {
    test('contain placeholders and no protected value, document ID, user or token', async () => {
      const { model, requests } = openAIModel();
      demo = await startDemo({ model, audit, files });
      const answers = [
        await demo.ask('op-101', QUESTIONS.approver, demo.delivery),
        await demo.ask('rev-201', QUESTIONS.approver, demo.delivery),
        await demo.ask('rev-201', QUESTIONS.cost),
        await demo.ask('rev-201', QUESTIONS.protectedValues),
      ].map(({ body }) => body.answers);

      expect(answers).toEqual([['[name-1]', '[number-1]'], ['Mara Vale', '582931'], ['EUR 480'], []]);
      expect(requests).toHaveLength(4);
      const placeholders = requests.map(({ body }) => [...new Set(JSON.parse(body).messages[1].content.match(/\[\w+-\d\]/g))]);
      expect(placeholders).toEqual([
        ['[name-1]', '[number-1]'],
        ['[name-1]', '[number-1]'],
        // The delivery note is sent too: it mentions handling.
        expect.arrayContaining(['[amount-1]']),
        expect.arrayContaining(['[name-1]', '[number-1]', '[amount-1]']),
      ]);
      expect(requests[0]!.body).toBe(requests[1]!.body); // both roles

      for (const { url, headers, body } of requests) {
        expect(url).toBe('http://model.test/v1/chat/completions');
        const { authorization, ...otherHeaders } = headers;
        expect(authorization).toBe(`Bearer ${API_KEY}`); // the model's, not the caller's
        const rest = JSON.stringify(otherHeaders) + body;
        expect(rest).not.toMatch(PROTECTED);
        expect(rest).not.toContain(API_KEY);
        for (const { userId, token } of USERS) {
          expect(rest).not.toContain(userId);
          expect(rest).not.toContain(token);
        }
        for (const id of [demo.delivery, demo.review]) expect(rest).not.toContain(id.replace('doc-', ''));
      }
    });
  });
});

describe('audit log: everything a real process prints', () => {
  const runId = z.string().regex(/^run-[0-9a-f-]{36}$/);
  const documentId = z.string().regex(/^doc-[0-9a-f-]{36}$/);
  const placeholder = z.string().regex(/^\[(name|number|amount|email)-\d+\]$/);
  const page = z.int().min(1);
  const count = z.int().min(0);
  /** SPEC §8. Strict, so that any other field fails. */
  const auditLine = z.union([
    z.strictObject({
      type: z.literal('audit'),
      runId,
      timestamp: z.iso.datetime(),
      userId: z.null(),
      outcome: z.literal('unauthorized'),
    }),
    z.strictObject({
      type: z.literal('audit'),
      runId,
      timestamp: z.iso.datetime(),
      userId: z.enum(['op-101', 'rev-201', 'rev-202']),
      role: z.enum(['operator', 'reviewer']),
      action: z.enum(['upload', 'answer']),
      accessDecision: z.enum(['allowed', 'denied', 'not_evaluated']),
      outcome: z.enum(['indexed', 'answered', 'needs_review', 'forbidden', 'not_found', 'bad_request', 'error']),
      durationMs: count,
      documentIds: z.array(documentId).optional(),
      citedPages: z.array(z.strictObject({ documentId, page })).optional(),
      restored: z
        .array(z.union([z.strictObject({ placeholder, documentId, page }), z.strictObject({ placeholder, source: z.literal('question') })]))
        .optional(),
      maskedCounts: z.strictObject({ name: count, number: count, amount: count, email: count }).optional(),
      modelCalled: z.boolean().optional(),
      discardedPages: count.optional(),
      reason: z.literal('too_many_protected_values').optional(),
    }),
  ]);
  const responsesSchema = z.array(
    z.object({ status: z.number(), body: z.object({ runId: z.string().optional(), documentId: z.string().optional() }) }),
  );

  test('is one valid audit line per request, and nothing protected', async () => {
    const child = fork(fileURLToPath(new URL('support/auditRun.ts', import.meta.url)), {
      silent: true,
      execArgv: ['--disable-warning=ExperimentalWarning'], // older Nodes warn about running TypeScript
      env: { OPENAI_LOG: 'debug' },
      timeout: 20_000,
    });
    let message: unknown;
    child.on('message', (received) => (message = received));
    const [stdout, stderr, exitCode] = await Promise.all([
      text(child.stdout!),
      text(child.stderr!),
      new Promise((resolve) => child.on('close', resolve)),
    ]);

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/\n$/);
    const lines = stdout.trimEnd().split('\n').map((line) => auditLine.parse(JSON.parse(line)));

    const responses = responsesSchema.parse(message);
    const rows = lines.map((line, i) => [
      responses[i]?.status,
      ...(line.userId === null ? [line.userId] : [line.userId, line.action, line.accessDecision]),
      line.outcome,
    ]);
    expect(rows).toEqual([
      [201, 'rev-201', 'upload', 'allowed', 'indexed'],
      [201, 'rev-201', 'upload', 'allowed', 'indexed'],
      [200, 'op-101', 'answer', 'allowed', 'answered'],
      [200, 'rev-201', 'answer', 'allowed', 'answered'],
      [200, 'rev-202', 'answer', 'allowed', 'answered'],
      [200, 'rev-201', 'answer', 'allowed', 'answered'],
      [200, 'rev-202', 'answer', 'allowed', 'needs_review'],
      [200, 'op-101', 'answer', 'allowed', 'needs_review'],
      [200, 'rev-201', 'answer', 'allowed', 'needs_review'],
      [200, 'op-101', 'answer', 'allowed', 'needs_review'],
      [404, 'rev-202', 'answer', 'denied', 'not_found'],
      [404, 'op-101', 'answer', 'denied', 'not_found'],
      [404, 'rev-201', 'answer', 'denied', 'not_found'],
      [403, 'op-101', 'upload', 'denied', 'forbidden'],
      [401, null, 'unauthorized'],
      [400, 'rev-201', 'answer', 'not_evaluated', 'bad_request'],
      [400, 'rev-201', 'answer', 'not_evaluated', 'bad_request'],
      [400, 'rev-201', 'upload', 'not_evaluated', 'bad_request'],
      [422, 'rev-201', 'upload', 'allowed', 'error'],
      [422, 'rev-201', 'upload', 'allowed', 'error'],
      ...(real ? [[422, 'rev-201', 'upload', 'allowed', 'error']] : []),
      [502, 'rev-201', 'answer', 'allowed', 'error'],
      [502, 'rev-201', 'answer', 'allowed', 'error'],
      [502, 'rev-201', 'answer', 'allowed', 'error'],
      [500, 'rev-201', 'answer', 'allowed', 'error'],
    ]);
    // The same run IDs, once each. A successful upload replies with its document ID instead.
    expect(responses).toHaveLength(lines.length);
    expect(new Set(lines.map((line) => line.runId)).size).toBe(lines.length);
    for (const [i, { body }] of responses.entries()) {
      const line = lines[i]!;
      if (body.runId !== undefined) expect(line.runId).toBe(body.runId);
      else expect(line).toMatchObject({ documentIds: [body.documentId] });
    }

    const [delivery, review] = responses.map(({ body }) => body.documentId);
    expect(lines[2]).not.toHaveProperty('restored');
    expect(lines[3]).toMatchObject({
      restored: [
        { placeholder: '[name-1]', documentId: delivery, page: 1 },
        { placeholder: '[number-1]', documentId: delivery, page: 1 },
      ],
    });
    expect(lines[5]).toMatchObject({ restored: [{ placeholder: '[amount-1]', documentId: review, page: 1 }] });
    expect(lines[9]).toMatchObject({ modelCalled: false, reason: 'too_many_protected_values' });
    expect(lines[10]).toMatchObject({ documentIds: [review], modelCalled: false });
    expect(lines[12]).not.toHaveProperty('documentIds');

    // Random IDs and times may contain any digits.
    const printed = stdout.replace(/(?:run|doc)-[0-9a-f-]{36}|"timestamp":"[^"]*"|"durationMs":\d+/g, '').toLowerCase();
    const documentLines = [...fixturePages('delivery-note'), ...fixturePages('review-note')].flatMap((page) =>
      page.text.split('\n').filter((line) => line !== ''),
    );
    const secrets = [
      ...USERS.map(({ token }) => token),
      API_KEY,
      CANARY,
      ...Object.values(QUESTIONS),
      ...documentLines,
      ...['Mara', 'Vale', '582931', '480'],
    ];
    for (const secret of secrets) expect(printed).not.toContain(secret.toLowerCase());
  }, 30_000);
});

test.each([
  ['an uncaught exception', `throw new TypeError('${CANARY}')`, 'uncaughtException: TypeError\n'],
  ['an unhandled rejection', `Promise.reject(new TypeError('${CANARY}'))`, 'unhandledRejection: TypeError\n'],
])('a crash of the real service by %s prints only the kind of error', async (_, crash, expected) => {
  const probe = createServer().listen(0);
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));

  // Crashes as soon as the service has installed its handlers.
  const script = `const t = setInterval(() => {
    if (process.listenerCount('unhandledRejection') === 0) return;
    clearInterval(t);
    ${crash};
  }, 5)`;
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', `data:text/javascript,${encodeURIComponent(script)}`, 'src/index.ts'],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        OPENAI_BASE_URL: 'http://model.test/v1',
        OPENAI_API_KEY: API_KEY,
        OPENAI_MODEL: 'model-1',
        OCR_MODEL: 'ocr-1',
        DEMO_USERS_JSON: JSON.stringify(USERS),
        PORT: String(port),
      },
      timeout: 20_000,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise((resolve) => child.on('close', resolve)),
  ]);
  expect({ stdout, stderr, exitCode }).toEqual({ stdout: '', stderr: expected, exitCode: 1 });
}, 30_000);
