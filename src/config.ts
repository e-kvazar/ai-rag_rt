import { z } from 'zod';
import { parseUsers } from './auth/registry.ts';
import { DEFAULT_THRESHOLD } from './search/hybrid.ts';

const nonEmpty = z.string().trim().min(1);

const envSchema = z.object({
  OPENAI_BASE_URL: z.url({ protocol: /^https?$/ }),
  OPENAI_API_KEY: nonEmpty,
  OPENAI_MODEL: nonEmpty,
  OCR_MODEL: nonEmpty,
  DEMO_USERS_JSON: z.string().transform((raw, ctx) => {
    try {
      return parseUsers(raw);
    } catch (error) {
      // `custom` marks a message that is safe to print.
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'invalid' });
      return z.NEVER;
    }
  }),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NER_MODEL_PATH: nonEmpty.default('models'),
  NER_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  EMBEDDING_MODEL: nonEmpty.default('bge-m3'),
  EMBEDDING_THRESHOLD: z.coerce.number().min(0).max(1).default(DEFAULT_THRESHOLD),
});

export type Config = z.infer<typeof envSchema>;

/** Throws an error naming every bad variable. It never includes a secret value. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value?.trim()));
  const result = envSchema.safeParse(present);
  if (result.success) return result.data;

  // Other than parseUsers', messages from zod can quote input: use only the variable name.
  const problems = result.error.issues.map(({ code, message, path }) => {
    if (code === 'custom') return message;
    const name = String(path[0]);
    return `${name} is ${name in present ? 'invalid' : 'missing'}`;
  });
  // A variable can fail several checks at once.
  throw new Error(`Invalid configuration: ${[...new Set(problems)].join(', ')}`);
}
