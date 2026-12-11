import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { expect, test } from 'vitest';
import { loadConfig } from '../../src/config.ts';

// SPEC §1 registry shape: .env.example must be loadable once the secret key is filled in.
test('.env.example defines every variable and its non-secret values are valid', () => {
  const env = parseEnv(readFileSync('.env.example', 'utf8'));
  expect(env.OPENAI_API_KEY).toBe(''); // no real secret committed
  const config = loadConfig({ ...env, OPENAI_API_KEY: 'dummy' });

  expect(config.PORT).toBe(3000);
  expect(config.DEMO_USERS_JSON.map((u) => [u.userId, u.role])).toEqual([
    ['op-101', 'operator'],
    ['rev-201', 'reviewer'],
    ['rev-202', 'reviewer'],
  ]);
  expect(new Set(config.DEMO_USERS_JSON.map((u) => u.token)).size).toBe(3);
});
