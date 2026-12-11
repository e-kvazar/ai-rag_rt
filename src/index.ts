import { createAuditLogger } from './audit/logger.ts';
import { createRegistry } from './auth/registry.ts';
import { loadConfig, type Config } from './config.ts';
import { extractPages } from './ingest/extractPages.ts';
import { buildServer } from './server.ts';
import { createDocumentStore } from './store/documents.ts';

function loadConfigOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid configuration');
    process.exit(1);
  }
}

const config = loadConfigOrExit();
const server = buildServer({
  registry: createRegistry(config.DEMO_USERS_JSON),
  audit: createAuditLogger((line) => process.stdout.write(`${line}\n`)),
  store: createDocumentStore(),
  extractPages,
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void server.close());
}

await server.listen({ host: '0.0.0.0', port: config.PORT });
