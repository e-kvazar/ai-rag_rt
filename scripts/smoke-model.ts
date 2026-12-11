// One real model call: node --env-file=.env scripts/smoke-model.ts
import { loadConfig } from '../src/config.ts';
import { ModelError } from '../src/llm/model.ts';
import { createOpenAIModel } from '../src/llm/openaiModel.ts';
import type { MaskedText } from '../src/privacy/pseudonymizer.ts';

try {
  const config = loadConfig(process.env);
  const model = createOpenAIModel({
    baseURL: config.OPENAI_BASE_URL,
    apiKey: config.OPENAI_API_KEY,
    model: config.OPENAI_MODEL,
  });
  const startedAt = performance.now();
  // Synthetic and already masked.
  const answer = await model.answer({
    question: 'Who inspected the forklift, what is their badge, and what did the repair cost?' as MaskedText,
    excerpts: [
      'Forklift inspection.\nInspector: [name-1]. Badge: [number-1].' as MaskedText,
      'The forklift repair cost [amount-1] and took four hours.' as MaskedText,
    ],
  });
  console.log(JSON.stringify(answer, null, 2));
  console.log(`${Math.round(performance.now() - startedAt)} ms`);
} catch (error) {
  console.error(error instanceof ModelError ? error.kind : 'unexpected error');
  process.exitCode = 1;
}
