import { inspect } from 'node:util';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../../src/config.ts';

const users = [{ userId: 'rev-1', role: 'reviewer', token: 'token-1' }];
const validEnv = {
  OPENAI_BASE_URL: 'https://model.example/v1',
  OPENAI_API_KEY: 'key',
  OPENAI_MODEL: 'model',
  OCR_MODEL: 'ocr',
  DEMO_USERS_JSON: JSON.stringify(users),
};

function configError(env: Record<string, string | undefined>): Error {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error('expected loadConfig to throw an Error');
}

describe('loadConfig', () => {
  test('parses a valid environment', () => {
    expect(loadConfig({ ...validEnv, PORT: '8080' })).toEqual({
      ...validEnv,
      DEMO_USERS_JSON: users,
      PORT: 8080,
      NER_MODEL_PATH: 'models',
      NER_THRESHOLD: 0.8,
      EMBEDDING_MODEL: 'bge-m3',
      EMBEDDING_THRESHOLD: 0.5,
    });
  });

  test('reads the embedding settings and rejects a threshold outside 0–1', () => {
    expect(loadConfig({ ...validEnv, EMBEDDING_MODEL: 'qwen3-embedding-8b', EMBEDDING_THRESHOLD: '0.7' })).toMatchObject({
      EMBEDDING_MODEL: 'qwen3-embedding-8b',
      EMBEDDING_THRESHOLD: 0.7,
    });
    expect(() => loadConfig({ ...validEnv, EMBEDDING_THRESHOLD: '1.5' })).toThrow('EMBEDDING_THRESHOLD is invalid');
  });

  test('reads the NER settings', () => {
    expect(loadConfig({ ...validEnv, NER_MODEL_PATH: '/opt/ner', NER_THRESHOLD: '0.5' })).toMatchObject({
      NER_MODEL_PATH: '/opt/ner',
      NER_THRESHOLD: 0.5,
    });
  });

  test.each([undefined, ''])('PORT defaults to 3000 when it is %j', (PORT) => {
    expect(loadConfig({ ...validEnv, PORT }).PORT).toBe(3000);
  });

  describe.each(Object.keys(validEnv))('%s', (name) => {
    test.each([undefined, '', '  '])('is reported as missing when it is %j', (value) => {
      expect(configError({ ...validEnv, [name]: value }).message).toBe(
        `Invalid configuration: ${name} is missing`,
      );
    });
  });

  test('reports the registry detail next to other bad variables, without the token', () => {
    const error = configError({
      ...validEnv,
      OCR_MODEL: '',
      DEMO_USERS_JSON: '[{"userId":"rev-1","role":"SECRET","token":"SECRET"}]',
    });

    expect(error.message).toBe(
      'Invalid configuration: OCR_MODEL is missing, ' +
        'DEMO_USERS_JSON: entry 0 (rev-1): role must be reviewer or operator',
    );
    expect(error.cause).toBeUndefined();
    expect(inspect(error)).not.toContain('SECRET');
  });

  test('names every bad variable', () => {
    expect(configError({ ...validEnv, OCR_MODEL: '', PORT: 'x' }).message).toBe(
      'Invalid configuration: OCR_MODEL is missing, PORT is invalid',
    );
  });

  test.each([
    ['OPENAI_BASE_URL', 'SECRET'],
    ['PORT', 'SECRET'],
    ['PORT', '65536'],
    ['PORT', '0'],
    ['PORT', '1.5'],
    ['NER_THRESHOLD', 'SECRET'],
    ['NER_THRESHOLD', '1.5'],
    ['NER_THRESHOLD', '-0.1'],
  ])('rejects %s=%s without leaking the value', (name, value) => {
    const error = configError({ ...validEnv, [name]: value });

    expect(error.message).toBe(`Invalid configuration: ${name} is invalid`);
    expect(error.cause).toBeUndefined();
    // inspect() covers the stack and any attached property.
    expect(inspect(error)).not.toContain('SECRET');
  });
});
