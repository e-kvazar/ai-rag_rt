import { inspect } from 'node:util';
import { describe, expect, test } from 'vitest';
import { createRegistry, parseBearer, parseUsers } from '../../src/auth/registry.ts';

const op = { userId: 'op-101', role: 'operator', token: 'SECRET-op' } as const;
const rev = { userId: 'rev-201', role: 'reviewer', token: 'SECRET-rev' } as const;

function usersError(json: string): Error {
  try {
    parseUsers(json);
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error('expected parseUsers to throw an Error');
}

const ROLE = 'role must be reviewer or operator';
const TOKEN = 'token must be a non-empty string without whitespace or control characters';
const USER_ID = 'userId must be a non-empty string';
const without = (key: keyof typeof op) => ({ ...op, [key]: undefined });

describe('parseUsers', () => {
  test('returns the users, dropping unknown fields', () => {
    expect(parseUsers(JSON.stringify([op, { ...rev, extra: 1 }]))).toEqual([op, rev]);
  });

  test.each(['SECRET', '', '[{"token":"SECRET"'])('rejects invalid JSON %j', (json) => {
    const error = usersError(json);
    expect(error.message).toBe('DEMO_USERS_JSON: invalid JSON');
    expect(error.cause).toBeUndefined();
    expect(inspect(error)).not.toContain('SECRET');
  });

  test.each([{ token: 'SECRET' }, [], null, 'SECRET', 1])('rejects non-array or empty %j', (value) => {
    const error = usersError(JSON.stringify(value));
    expect(error.message).toBe('DEMO_USERS_JSON: must be a non-empty array');
    expect(inspect(error)).not.toContain('SECRET');
  });

  test.each<[unknown, string]>([
    ['SECRET', 'entry 1: must be an object'],
    [null, 'entry 1: must be an object'],
    [without('userId'), `entry 1: ${USER_ID}`],
    [{ ...op, userId: '' }, `entry 1: ${USER_ID}`],
    [{ ...op, userId: ' \t' }, `entry 1: ${USER_ID}`],
    [{ ...op, userId: 7 }, `entry 1: ${USER_ID}`],
    [without('token'), `entry 1 (op-101): ${TOKEN}`],
    [{ ...op, token: 7 }, `entry 1 (op-101): ${TOKEN}`],
    [without('role'), `entry 1 (op-101): ${ROLE}`],
    [{ ...op, role: 'SECRET-role' }, `entry 1 (op-101): ${ROLE}`],
    [{ ...op, role: 'Operator' }, `entry 1 (op-101): ${ROLE}`],
    [{ ...op, userId: 'rev-201' }, 'duplicate userId at entries 0 and 1 (rev-201, rev-201)'],
    [{ ...op, token: rev.token }, 'duplicate token at entries 0 and 1 (rev-201, op-101)'],
    // A userId equal to a token is still a token: it must not be printed.
    [{ ...op, userId: op.token, role: 'x' }, `entry 1: ${ROLE}`],
  ])('rejects entry %j without leaking a token', (entry, detail) => {
    const error = usersError(JSON.stringify([rev, entry]));
    expect(error.message).toBe(`DEMO_USERS_JSON: ${detail}`);
    expect(error.cause).toBeUndefined();
    expect(inspect(error)).not.toContain('SECRET');
  });

  test.each([
    '', ' ', ' SECRET', 'SECRET ', 'SEC RET', 'SECRET\tx', 'SECRET\n', 'SECRET\r',
    'SECRET\0', 'SECRET\x1b', 'SECRET\x7f', 'SECRET\x85', 'SECRET ', 'SECRET ', 'SECRET　',
  ])('rejects token %j', (token) => {
    const error = usersError(JSON.stringify([{ ...op, token }]));
    expect(error.message).toBe(`DEMO_USERS_JSON: entry 0 (op-101): ${TOKEN}`);
    expect(inspect(error)).not.toContain('SEC');
  });
});

describe('parseBearer', () => {
  test.each(['Bearer abc', 'bearer abc', 'BEARER abc'])('accepts %j', (header) => {
    expect(parseBearer(header)).toBe('abc');
  });

  // Node's HTTP parser strips whitespace around a header value before we see it, so over a real
  // socket ' Bearer abc' and 'Bearer abc ' arrive clean. app.inject() bypasses that parser.
  test.each([
    undefined, '', 'abc', 'Bearer', 'Bearer ', 'Bearer  abc', 'Bearer\tabc', 'Bearer abc def',
    'Bearer abc ', 'Bearer abc\n', ' Bearer abc', 'Basic abc', 'Bearerabc',
  ])('rejects %j', (header) => {
    expect(parseBearer(header)).toBeNull();
  });
});

describe('createRegistry', () => {
  const registry = createRegistry([op, rev]);

  test('resolves each token to an identity without the token', () => {
    expect(registry.resolve(op.token)).toEqual({ userId: 'op-101', role: 'operator' });
    expect(registry.resolve(rev.token)).toEqual({ userId: 'rev-201', role: 'reviewer' });
  });

  test.each(['', 'SECRET', 'SECRET-oP', 'SECRET-op2', 'op-101'])('does not resolve %j', (token) => {
    expect(registry.resolve(token)).toBeNull();
  });
});

test.each([
  ['its own token', [['SECRET', 'SECRET'], ['u', 't']], 0],
  ["another entry's token", [['u', 'SECRET'], ['SECRET', 't']], 1],
  ['a token plus whitespace', [[' SECRET', 'SECRET'], ['u', 't']], 0],
] as const)('rejects a userId equal to %s without printing it', (_name, pairs, index) => {
  const json = JSON.stringify(pairs.map(([userId, token]) => ({ userId, token, role: 'operator' })));
  expect(() => parseUsers(json)).toThrow(
    new Error(`DEMO_USERS_JSON: entry ${index}: userId must not equal a token`),
  );
});
