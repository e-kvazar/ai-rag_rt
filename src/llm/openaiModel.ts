import OpenAI from 'openai';
import { ModelError, type AnswerModel, type ModelErrorKind } from './model.ts';
import { buildMessages, parseReply } from './prompt.ts';

const TIMEOUT_MS = 60_000;
const DEFAULT_RETRY_AFTER_MS = 2_000;

interface Options {
  baseURL: string;
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
}

export function createOpenAIModel({ baseURL, apiKey, model, fetch }: Options): AnswerModel {
  const client = new OpenAI({
    baseURL,
    apiKey,
    fetch,
    maxRetries: 0, // retried below
    fetchOptions: { redirect: 'manual' }, // following one would send the prompt to another host
    logLevel: 'off', // OPENAI_LOG=debug would print prompts
    // Otherwise taken from the environment. (OPENAI_CUSTOM_HEADERS still is: no option turns it off.)
    organization: null,
    project: null,
  });

  return {
    async answer(input) {
      const messages = buildMessages(input);
      const deadline = Date.now() + TIMEOUT_MS; // for retries after a 429
      let retries = 1;
      let rateLimitRetries = 2;
      let timeout = TIMEOUT_MS;

      for (;;) {
        // Not the SDK's timeout, which does not cover reading the body of an error.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        let error: unknown;
        try {
          const completion = await client.chat.completions.create(
            { model, messages, temperature: 0, max_tokens: 4096 },
            { signal: controller.signal },
          );
          return parseCompletion(completion);
        } catch (caught) {
          error = caught;
        } finally {
          clearTimeout(timer);
        }

        const kind = controller.signal.aborted ? 'timeout' : errorKind(error);
        if (kind === 'rate_limited') {
          const wait = retryAfterMs(error);
          if (rateLimitRetries-- === 0 || Date.now() + wait >= deadline) throw new ModelError(kind);
          await new Promise((resolve) => setTimeout(resolve, wait));
          timeout = deadline - Date.now();
        } else {
          const retryable = !kind.startsWith('http_') || kind.startsWith('http_5');
          if (!retryable || retries-- === 0) throw new ModelError(kind);
          timeout = TIMEOUT_MS;
        }
      }
    },
  };
}

/** The SDK does not check that a reply has the type it claims. */
function parseCompletion(completion: OpenAI.ChatCompletion | undefined) {
  const choice = completion?.choices?.[0];
  const content: unknown = choice?.message?.content;
  if (choice?.finish_reason === 'length' || typeof content !== 'string') throw new ModelError('invalid_reply');
  return parseReply(content);
}

function errorKind(error: unknown): ModelErrorKind {
  if (error instanceof ModelError) return error.kind;
  if (error instanceof SyntaxError) return 'invalid_reply'; // the body is not JSON
  if (error instanceof OpenAI.APIConnectionTimeoutError) return 'timeout';
  if (error instanceof OpenAI.APIError && error.status) {
    return error.status === 429 ? 'rate_limited' : `http_${Number(error.status)}`;
  }
  return 'network';
}

function retryAfterMs(error: unknown): number {
  const header = (error instanceof OpenAI.APIError && error.headers?.get('retry-after')) || '';
  let ms = NaN;
  if (/^\d+(?:\.\d+)?$/.test(header)) ms = Number(header) * 1000;
  // Only a real HTTP date: Date.parse also accepts "7," or "-5" and makes a past date of it.
  else if (header.endsWith('GMT')) ms = Date.parse(header) - Date.now();
  return Number.isNaN(ms) ? DEFAULT_RETRY_AFTER_MS : Math.max(0, ms);
}
