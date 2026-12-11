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
    pages: pages.map((page) => ({ ...page, spans: [], document: { names: [], texts: ['one', ''], unprotected: ['one', ''] } })),
    protectedValues: { names: [], identifiers: [], commonWords: new Set(['one']) },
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

test('exists ignores access', () => {
  const store = createDocumentStore();
  const { documentId } = store.add(meta, pages);
  expect(['doc-1', '__proto__', documentId].map((id) => store.exists(id))).toEqual([false, false, true]);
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

test('page text is normalized, then spans and values are stored', () => {
  const doc = createDocumentStore().add(meta, [
    { pageNumber: 1, text: 'Approver: Mara\u00A0Griﬃn', source: 'text' },
    { pageNumber: 2, text: 'Mara\u200BGriffin, ref AB-12', source: 'ocr' },
  ]);
  const document = { names: ['Mara Griffin'], texts: ['Approver: Mara Griffin', 'MaraGriffin, ref AB-12'], unprotected: ['Approver:  ', ' , ref  '] };
  expect(doc.pages).toEqual([
    { pageNumber: 1, source: 'text', text: 'Approver: Mara Griffin', spans: [{ start: 10, end: 22, type: 'name' }], document },
    {
      pageNumber: 2,
      source: 'ocr',
      text: 'MaraGriffin, ref AB-12',
      spans: [{ start: 0, end: 11, type: 'name' }, { start: 17, end: 22, type: 'number' }],
      document,
    },
  ]);
  expect(doc.protectedValues).toEqual({ names: ['Mara Griffin'], identifiers: ['AB-12'], commonWords: new Set(['ref']) });
  expect(doc.chunks[0]?.text).toBe('Approver: Mara Griffin');
});
