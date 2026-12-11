import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ModelError } from '../../src/llm/model.ts';
import { createOcr } from '../../src/llm/ocr.ts';

const KEY = 'key-canary';
const PNG = Buffer.from('png-bytes-canary');
type Step = () => Response | Promise<Response>;
const reply = (content: unknown, finish_reason = 'stop'): Step => () =>
  Response.json({ choices: [{ message: { content }, finish_reason }] });
const fail = (status: number): Step => () => Response.json({ error: { message: 'reply-canary' } }, { status });

async function run(...steps: Step[]) {
  const requests: { url: string; init: RequestInit }[] = [];
  const ocr = createOcr({
    baseURL: 'http://ocr.test/v1',
    apiKey: KEY,
    model: 'ocr-1',
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init });
      const step = steps[requests.length - 1];
      if (!step) throw new Error('unexpected request');
      return step();
    },
  });
  const settled = ocr(PNG).then(
    (text) => ({ text, error: undefined }),
    (error: unknown) => ({ text: undefined, error }),
  );
  await vi.advanceTimersByTimeAsync(300_000);
  return { ...(await settled), requests };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

test('the request', async () => {
  const { text, requests } = await run(reply('page text'));
  expect(text).toBe('page text');
  expect(requests).toHaveLength(1);
  const { url, init } = requests[0]!;
  expect(url).toBe('http://ocr.test/v1/chat/completions');
  expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${KEY}`);
  expect(init.redirect).toBe('manual');
  expect(JSON.parse(String(init.body))).toEqual({
    model: 'ocr-1',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } },
          { type: 'text', text: 'OCR:' },
        ],
      },
    ],
    temperature: 0,
    max_tokens: 4096,
  });
});

test.each([['empty', ''], ['null', null]])('%s content is an empty page', async (_, content) => {
  const result = await run(reply(content));
  expect(result).toMatchObject({ text: '', error: undefined });
  expect(result.requests).toHaveLength(1);
});

test('a reply cut off at max_tokens is discarded', async () => {
  expect((await run(reply('endless', 'length'))).text).toBeUndefined();
});

test.each<[string, Step, string]>([
  ['500', fail(500), 'http_500'],
  ['no choices', () => Response.json({}), 'invalid_reply'],
  ['non-text content', reply([1]), 'invalid_reply'],
  ['network', () => Promise.reject(new TypeError('reply-canary')), 'network'],
])('retried once: %s', async (_, step, kind) => {
  const recovered = await run(step, reply('ok'));
  expect(recovered).toMatchObject({ text: 'ok' });
  expect(recovered.requests).toHaveLength(2);
  const failed = await run(step, step);
  expect(failed.error).toMatchObject({ kind });
  expect(failed.requests).toHaveLength(2);
});

test('not retried: 400; and the error carries nothing', async () => {
  const { error, requests } = await run(fail(400));
  expect(requests).toHaveLength(1);
  expect(error).toBeInstanceOf(ModelError);
  expect(error).toMatchObject({ kind: 'http_400' });
  const shown = inspect(error, { depth: 10, showHidden: true }) + String(error);
  for (const secret of ['reply-canary', KEY, PNG.toString('base64'), 'png-bytes-canary']) expect(shown).not.toContain(secret);
});
