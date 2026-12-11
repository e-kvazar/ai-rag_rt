import { expect, test } from 'vitest';
import { canAccess, canUpload } from '../../src/access/policy.ts';
import { createDocumentStore } from '../../src/store/documents.ts';

const users = [
  { userId: 'op-101', role: 'operator' },
  { userId: 'rev-201', role: 'reviewer' },
  { userId: 'rev-202', role: 'reviewer' },
] as const;

// SPEC §2; the last three columns are op-101, rev-201, rev-202.
const matrix = [
  ['shared', [], true, true, true],
  ['reviewer', [], false, true, true],
  ['reviewer', ['rev-201'], false, true, false],
  ['reviewer', ['op-101'], false, false, false],
  ['shared', ['rev-201'], false, true, false],
  ['shared', ['op-101', 'rev-202'], true, false, true],
] as const;

test.each(matrix)('canAccess: %s document with allowlist %j', (visibility, allowedUserIds, ...expected) => {
  expect(users.map((user) => canAccess(user, { visibility, allowedUserIds }))).toEqual(expected);
});

test('only reviewers can upload', () => {
  expect(users.map(canUpload)).toEqual([false, true, true]);
});

test('listAccessible matches the matrix', () => {
  const store = createDocumentStore();
  const ids = matrix.map(
    ([visibility, allowedUserIds]) =>
      store.add({ visibility, allowedUserIds, uploadedBy: 'rev-201' }, []).documentId,
  );
  for (const [column, user] of users.entries()) {
    expect(store.listAccessible(user).map((doc) => doc.documentId)).toEqual(
      ids.filter((_, row) => matrix[row]?.[column + 2]),
    );
  }
});
