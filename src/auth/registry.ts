import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const userSchema = z.object({
  userId: z.string().refine((value) => value.trim() !== ''),
  token: z.string().regex(/^[^\s\p{Cc}]+$/u),
  role: z.enum(['reviewer', 'operator']),
});

export type User = z.infer<typeof userSchema>;
export type Identity = Pick<User, 'userId' | 'role'>;

const RULES: Record<string, string> = {
  userId: 'userId must be a non-empty string',
  token: 'token must be a non-empty string without whitespace or control characters',
  role: 'role must be reviewer or operator',
};

/** Every error message is safe to print: it identifies entries by index and userId only. */
export function parseUsers(json: string): User[] {
  const entries = parseArray(json);
  // userIds are logged, so one that repeats any token would leak it.
  const tokens = new Set(entries.map((entry) => trimmed(field(entry, 'token'))));
  const printableId = (entry: unknown): string | undefined => {
    const parsed = userSchema.shape.userId.safeParse(field(entry, 'userId'));
    return parsed.success && !tokens.has(parsed.data.trim()) ? parsed.data : undefined;
  };

  const users = entries.map((entry, index) => {
    const result = userSchema.safeParse(entry);
    if (result.success) {
      if (tokens.has(result.data.userId.trim())) {
        throw registryError(`entry ${index}: userId must not equal a token`);
      }
      return result.data;
    }
    const rule = RULES[String(result.error.issues[0]?.path[0])] ?? 'must be an object';
    const id = printableId(entry);
    throw registryError(`entry ${index}${id === undefined ? '' : ` (${id})`}: ${rule}`);
  });

  for (const key of ['token', 'userId'] as const) {
    const firstIndex = new Map<string, number>();
    for (const [index, user] of users.entries()) {
      const first = firstIndex.get(user[key]);
      if (first !== undefined) {
        const ids = [users[first], user].map(printableId).filter((id) => id !== undefined);
        const suffix = ids.length > 0 ? ` (${ids.join(', ')})` : '';
        throw registryError(`duplicate ${key} at entries ${first} and ${index}${suffix}`);
      }
      firstIndex.set(user[key], index);
    }
  }
  return users;
}

/** Returns the token, or null unless the header is exactly `Bearer <token>`. */
export function parseBearer(header: string | undefined): string | null {
  return header?.match(/^bearer (\S+)$/i)?.[1] ?? null;
}

export interface Registry {
  resolve(token: string): Identity | null;
}

export function createRegistry(users: readonly User[]): Registry {
  const entries = users.map(({ userId, role, token }) => ({
    identity: { userId, role },
    token: Buffer.from(token),
  }));

  return {
    resolve(token) {
      const candidate = Buffer.from(token);
      let match: Identity | null = null;
      // No early exit: the time taken must not reveal which entry matched.
      for (const entry of entries) {
        if (entry.token.length === candidate.length && timingSafeEqual(entry.token, candidate)) {
          match = entry.identity;
        }
      }
      return match;
    },
  };
}

function parseArray(json: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw registryError('invalid JSON'); // no `cause`: JSON.parse messages quote the input
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw registryError('must be a non-empty array');
  }
  return parsed;
}

function field(entry: unknown, key: string): unknown {
  return typeof entry === 'object' && entry !== null ? Reflect.get(entry, key) : undefined;
}

function trimmed(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

function registryError(detail: string): Error {
  return new Error(`DEMO_USERS_JSON: ${detail}`);
}
