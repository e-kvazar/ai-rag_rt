import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ModelError } from '../../src/llm/model.ts';
import { createOpenAIModel } from '../../src/llm/openaiModel.ts';
import { buildMessages } from '../../src/llm/prompt.ts';
import type { MaskedText } from '../../src/privacy/pseudonymizer.ts';

const KEY = 'key-canary';
const INPUT = { question: 'question-canary' as MaskedText, excerpts: ['excerpt-canary' as MaskedText] };
const REPLY = { supported: true, answers: ['18'], citations: [{ excerpt: 'E1', quote: 'q' }] };

type Step = (init: RequestInit) => Response | Promise<Response>;

const json = (body: unknown, status = 200, headers = {}): Step => () => Response.json(body, { status, headers });
const reply = (content: unknown, finish_reason = 'stop') => json({ choices: [{ message: { content }, finish_reason }] });
const ok = reply(JSON.stringify(REPLY));
const fail = (status: number, headers = {}) => json({ error: { message: 'reply-canary' } }, status, headers);
const limited = (retryAfter?: string) => fail(429, retryAfter === undefined ? {} : { 'retry-after': retryAfter });
const offline: Step = () => Promise.reject(new TypeError('reply-canary'));
const aborted = ({ signal }: RequestInit) =>
  new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
const hang: Step = aborted;
/** The headers arrive, the body never does. */
const hangBody = (status: number): Step => (init) =>
  new Response(
    new ReadableStream({ start: (stream) => void aborted(init).catch((error: unknown) => stream.error(error)) }),
    { status, headers: { 'content-type': 'application/json' } },
  );

/** Runs one answer() against the given replies. `at` is when each request was sent, in ms. */
async function run(...steps: Step[]) {
  const requests: { url: string; init: RequestInit; at: number }[] = [];
  const start = Date.now();
  const model = createOpenAIModel({
    baseURL: 'http://model.test/v1',
    apiKey: KEY,
    model: 'model-1',
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init, at: Date.now() - start });
      const step = steps[requests.length - 1];
      if (!step) throw new Error('unexpected request');
      return step(init);
    },
  });
  const settled = model.answer(INPUT).then(
    (answer) => ({ answer, error: undefined, end: Date.now() - start }),
    (error: unknown) => ({ answer: undefined, error, end: Date.now() - start }),
  );
  await vi.advanceTimersByTimeAsync(300_000);
  return { ...(await settled), requests, at: requests.map((request) => request.at) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('the request', async () => {
  vi.stubEnv('OPENAI_BASE_URL', 'http://wrong.test');
  vi.stubEnv('OPENAI_API_KEY', 'wrong');
  vi.stubEnv('OPENAI_ORG_ID', 'wrong');
  vi.stubEnv('OPENAI_PROJECT_ID', 'wrong');
  const { answer, requests } = await run(ok);

  expect(answer).toEqual(REPLY);
  expect(requests).toHaveLength(1);
  const { url, init } = requests[0]!;
  expect(url).toBe('http://model.test/v1/chat/completions');
  const headers = Object.fromEntries(new Headers(init.headers));
  expect(headers.authorization).toBe(`Bearer ${KEY}`);
  expect(Object.values(headers)).not.toContain('wrong');
  // Exactly this and nothing else.
  expect(JSON.parse(String(init.body))).toEqual({
    model: 'model-1',
    messages: buildMessages(INPUT),
    temperature: 0,
    max_tokens: 4096,
  });
});

describe('retried once', () => {
  test.each<[string, Step, string]>([
    ['network error', offline, 'network'],
    ['500', fail(500), 'http_500'],
    ['503', fail(503), 'http_503'],
    ['invalid reply', reply('reply-canary'), 'invalid_reply'],
    ['truncated reply', reply(JSON.stringify(REPLY), 'length'), 'invalid_reply'],
    ['empty content', reply(''), 'invalid_reply'],
    ['null content', reply(null), 'invalid_reply'],
    ['non-text content', reply([1]), 'invalid_reply'],
    ['no choices', json({}), 'invalid_reply'],
    ['null body', json(null), 'invalid_reply'],
    ['HTML', () => new Response('<p>reply-canary'), 'invalid_reply'],
    ['broken JSON', () => new Response('{reply-canary', { headers: { 'content-type': 'application/json' } }), 'invalid_reply'],
  ])('%s', async (_, step, kind) => {
    const recovered = await run(step, ok);
    expect(recovered.answer).toEqual(REPLY);
    expect(recovered.requests).toHaveLength(2);

    const failed = await run(step, step);
    expect(failed.error).toMatchObject({ kind });
    expect(failed.requests).toHaveLength(2);
  });

  test.each<[string, Step]>([
    ['no response', hang],
    ['no body', hangBody(200)],
    ['no error body', hangBody(500)],
  ])('timeout of 60 s: %s', async (_, step) => {
    expect(await run(step, ok)).toMatchObject({ answer: REPLY, at: [0, 60_000] });
    expect(await run(step, step)).toMatchObject({ error: { kind: 'timeout' }, at: [0, 60_000], end: 120_000 });
  });
});

test.each([400, 401, 403, 404, 408, 409, 422])('%i is not retried', async (status) => {
  const { error, requests } = await run(fail(status));
  expect(error).toMatchObject({ kind: `http_${status}` });
  expect(requests).toHaveLength(1);
});

describe('429', () => {
  test.each<[string, string | undefined, number]>([
    ['seconds', '7', 7_000],
    ['zero', '0', 0],
    ['a date', 'Thu, 01 Jan 2026 00:00:09 GMT', 9_000],
    ['a past date', 'Wed, 31 Dec 2025 00:00:00 GMT', 0],
    ['missing', undefined, 2_000],
    ['unreadable', 'soon', 2_000],
    ['almost too long', '59', 59_000],
  ])('Retry-After %s', async (_, header, wait) => {
    expect(await run(limited(header), ok)).toMatchObject({ answer: REPLY, at: [0, wait] });
  });

  test.each(['60', '999999999999', 'Thu, 01 Jan 2026 00:01:00 GMT'])('Retry-After %s is too long', async (header) => {
    expect(await run(limited(header))).toMatchObject({ error: { kind: 'rate_limited' }, at: [0], end: 0 });
  });

  test('two retries at most', async () => {
    expect(await run(limited('1'), limited('1'), limited('1'))).toMatchObject({
      error: { kind: 'rate_limited' },
      at: [0, 1_000, 2_000],
    });
  });

  test('the waits share the 60 s', async () => {
    expect(await run(limited('40'), limited('20'))).toMatchObject({ error: { kind: 'rate_limited' }, at: [0, 40_000] });
  });

  test('the attempt after a wait ends 60 s after the first', async () => {
    expect(await run(limited('50'), hang, ok)).toMatchObject({ answer: REPLY, at: [0, 50_000, 60_000] });
  });

  test('after a retry that took 60 s', async () => {
    expect(await run(hang, limited('0'))).toMatchObject({ error: { kind: 'rate_limited' }, at: [0, 60_000] });
  });
});

test.each<[Step[], string]>([
  [[limited('1'), fail(500), limited('1'), fail(502)], 'http_502'],
  [[offline, limited('1'), limited('1'), limited('1')], 'rate_limited'],
])('mixed failures: one general and two rate-limit retries', async (steps, kind) => {
  const { error, requests } = await run(...steps);
  expect(error).toMatchObject({ kind });
  expect(requests).toHaveLength(4);
});

test('a 4xx after a retry is final', async () => {
  expect(await run(fail(500), fail(400))).toMatchObject({ error: { kind: 'http_400' }, at: [0, 0] });
});

test('errors and logs contain no request, reply or key', async () => {
  vi.stubEnv('OPENAI_LOG', 'debug');
  const spies = [
    ...(['debug', 'info', 'log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level)),
    vi.spyOn(process.stdout, 'write'),
    vi.spyOn(process.stderr, 'write'),
  ];
  const results = [];
  for (const step of [fail(400), fail(500), limited('0'), offline, hang, hangBody(200), reply('reply-canary')]) {
    results.push(await run(step, step, step));
  }
  const printed = spies.flatMap((spy) => spy.mock.calls).length;
  vi.restoreAllMocks();

  expect(printed).toBe(0);
  for (const { error } of results) {
    expect(error).toBeInstanceOf(ModelError);
    expect(Object.keys(error as object).sort()).toEqual(['kind', 'name']);
    const shown = inspect(error, { depth: null, showHidden: true });
    expect(shown).not.toMatch(/canary|model\.test|cause/);
  }
});

test('a redirect is not followed: it would send the prompt to another host', async () => {
  vi.useRealTimers();
  let followed = 0;
  const server = createServer((request, response) => {
    if (request.url === '/elsewhere') followed++;
    response.writeHead(307, { location: '/elsewhere' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const model = createOpenAIModel({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' });
    const call = model.answer({ question: 'q' as MaskedText, excerpts: [] });
    await expect(call).rejects.toMatchObject({ kind: 'http_307' });
    expect(followed).toBe(0);
  } finally {
    server.close();
    vi.useFakeTimers(); // afterEach expects them
  }
});
