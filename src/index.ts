import { createAuditLogger } from './audit/logger.ts';
import { createRegistry } from './auth/registry.ts';
import { loadConfig, type Config } from './config.ts';
import { createExtractPages } from './ingest/extractPages.ts';
import { createEmbedder } from './llm/embeddings.ts';
import { createOcr } from './llm/ocr.ts';
import { createOpenAIModel } from './llm/openaiModel.ts';
import { createNer } from './privacy/ner.ts';
import { buildServer } from './server.ts';
import { createDocumentStore } from './store/documents.ts';

for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  // Without the message and stack: they can quote a question, a document or a model reply.
  process.on(event, (error: unknown) => {
    const code = error instanceof Error && 'code' in error ? ` ${String(error.code)}` : '';
    console.error(`${event}: ${error instanceof Error ? error.name : 'not an Error'}${code}`);
    process.exit(1);
  });
}

function loadConfigOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid configuration');
    process.exit(1);
  }
}

const config = loadConfigOrExit();
// Fail closed: without the model, names that only it finds would reach the hosted model.
const detectNames = await createNer({ modelPath: config.NER_MODEL_PATH, threshold: config.NER_THRESHOLD }).catch(
  (error: unknown) => {
    console.error(`Name detection unavailable: ${error instanceof Error ? error.name : 'not an Error'}`);
    process.exit(1);
  },
);
const server = buildServer({
  registry: createRegistry(config.DEMO_USERS_JSON),
  audit: createAuditLogger(),
  store: createDocumentStore(),
  extractPages: createExtractPages({
    ocr: createOcr({ baseURL: config.OPENAI_BASE_URL, apiKey: config.OPENAI_API_KEY, model: config.OCR_MODEL }),
  }),
  model: createOpenAIModel({
    baseURL: config.OPENAI_BASE_URL,
    apiKey: config.OPENAI_API_KEY,
    model: config.OPENAI_MODEL,
  }),
  detectNames,
  embed: createEmbedder({ baseURL: config.OPENAI_BASE_URL, apiKey: config.OPENAI_API_KEY, model: config.EMBEDDING_MODEL }),
  embeddingThreshold: config.EMBEDDING_THRESHOLD,
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void server.close());
}

await server.listen({ host: '0.0.0.0', port: config.PORT });
