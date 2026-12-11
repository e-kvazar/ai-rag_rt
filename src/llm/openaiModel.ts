import type OpenAI from 'openai';
import { ModelError, type AnswerModel } from './model.ts';
import { buildMessages, parseReply } from './prompt.ts';
import { createClient, withRetry, type ClientOptions } from './retry.ts';

interface Options extends ClientOptions {
  model: string;
}

export function createOpenAIModel({ model, ...options }: Options): AnswerModel {
  const client = createClient(options);

  return {
    async answer(input) {
      const messages = buildMessages(input);
      return withRetry(async (signal) =>
        parseCompletion(await client.chat.completions.create({ model, messages, temperature: 0, max_tokens: 4096 }, { signal })),
      );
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
