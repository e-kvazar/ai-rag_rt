import { expect, test } from 'vitest';
import { createDocumentStore } from '../../src/store/documents.ts';

const meta = { visibility: 'shared', allowedUserIds: ['rev-201'], uploadedBy: 'rev-201' } as const;
const reviewer = { userId: 'rev-201', role: 'reviewer' } as const;
const pages = [
  { pageNumber: 1, text: 'one', source: 'text' },
  { pageNumber: 2, text: '', source: 'ocr' },
] as const;

test('add returns the stored document', () => {
  const store = createDocumentStore();
  const doc = store.add(meta, pages);
  expect(doc).toEqual({
    ...meta,
    documentId: expect.stringMatching(/^doc-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
    pageCount: 2,
    createdAt: expect.any(String),
    pages,
    chunks: [expect.objectContaining({ documentId: doc.documentId, page: 1, text: 'one' })],
  });
  expect(new Date(doc.createdAt).toISOString()).toBe(doc.createdAt);
  expect(store.getAccessible(reviewer, doc.documentId)).toBe(doc);
});

test('getAccessible returns undefined for an unknown id', () => {
  const store = createDocumentStore();
  store.add(meta, pages);
  for (const id of ['doc-1', '', '__proto__']) expect(store.getAccessible(reviewer, id)).toBeUndefined();
});

test('getAccessible returns undefined for an inaccessible document', () => {
  const store = createDocumentStore();
  const { documentId } = store.add(meta, pages);
  expect(store.getAccessible({ userId: 'rev-202', role: 'reviewer' }, documentId)).toBeUndefined();
});

test('changing the original allowlist later does not change access', () => {
  const store = createDocumentStore();
  const allowedUserIds = ['rev-201'];
  const { documentId } = store.add({ ...meta, allowedUserIds }, pages);
  allowedUserIds.length = 0;
  expect(store.getAccessible({ userId: 'rev-202', role: 'reviewer' }, documentId)).toBeUndefined();
});

test('ids are unique', () => {
  const store = createDocumentStore();
  const ids = Array.from({ length: 100 }, () => store.add(meta, pages).documentId);
  expect(new Set(ids).size).toBe(100);
});
