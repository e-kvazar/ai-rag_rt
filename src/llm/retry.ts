import OpenAI from 'openai';
import { ModelError, type ModelErrorKind } from './model.ts';

const TIMEOUT_MS = 60_000;
const DEFAULT_RETRY_AFTER_MS = 2_000;

export interface ClientOptions {
  baseURL: string;
  apiKey: string;
  fetch?: typeof fetch;
}

export function createClient({ baseURL, apiKey, fetch }: ClientOptions): OpenAI {
  return new OpenAI({
    baseURL,
    apiKey,
    fetch,
    maxRetries: 0, // retried in withRetry
    fetchOptions: { redirect: 'manual' }, // following one would send the prompt or image to another host
    logLevel: 'off', // OPENAI_LOG=debug would print prompts
    // Otherwise taken from the environment. (OPENAI_CUSTOM_HEADERS still is: no option turns it off.)
    organization: null,
    project: null,
  });
}

/**
 * SPEC §7: 60 s per attempt, 1 retry on network/5xx/invalid reply, up to 2 on 429 within 60 s
 * of the first attempt, none on other 4xx. `attempt` may throw a ModelError of its own.
 * Rejects with a ModelError that carries only the kind.
 */
export async function withRetry<T>(attempt: (signal: AbortSignal) => Promise<T>): Promise<T> {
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
      return await attempt(controller.signal);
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
