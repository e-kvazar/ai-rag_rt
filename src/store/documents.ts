import { randomUUID } from 'node:crypto';
import { canAccess, type AccessRule } from '../access/policy.ts';
import type { Identity } from '../auth/registry.ts';
import type { Page } from '../ingest/extractPages.ts';
import { detectDocument, normalizeText, type DetectedPage, type ProtectedValues, type Span } from '../privacy/detector.ts';
import { indexDocument, type IndexedChunk } from '../search/bm25.ts';

export interface DocumentMeta extends AccessRule {
  readonly uploadedBy: string;
}

export interface StoredDocument extends DocumentMeta {
  readonly documentId: string;
  readonly pageCount: number;
  readonly createdAt: string;
  /** Normalized text with its protected spans. Never logged or returned. */
  readonly pages: readonly (Page & DetectedPage)[];
  /** Never logged or returned. */
  readonly protectedValues: ProtectedValues;
  /** Indexed once at upload, so a question does not re-tokenize its documents. */
  readonly chunks: readonly IndexedChunk[];
}

export interface DocumentStore {
  /** `nerNames[i]`: the names a local model found in `normalizeText(pages[i].text)`. */
  add(meta: DocumentMeta, pages: readonly Page[], nerNames?: readonly (readonly Span[])[]): StoredDocument;
  /** Undefined for both unknown and inaccessible documents, so callers cannot tell them apart. */
  getAccessible(user: Identity, documentId: string): StoredDocument | undefined;
  listAccessible(user: Identity): StoredDocument[];
  /** Only to decide whether a denied ID may be logged. Never an access check, and never shown to the caller. */
  exists(documentId: string): boolean;
}

export function createDocumentStore(): DocumentStore {
  const documents = new Map<string, StoredDocument>();

  return {
    add(meta, rawPages, nerNames) {
      const { pages, values } = detectDocument(
        rawPages.map((page) => ({ ...page, text: normalizeText(page.text) })),
        nerNames,
      );
      const documentId = `doc-${randomUUID()}`;
      const document = {
        ...meta,
        allowedUserIds: [...meta.allowedUserIds], // a later change to the caller's array must not widen access
        documentId,
        pageCount: pages.length,
        createdAt: new Date().toISOString(),
        pages,
        protectedValues: values,
        chunks: indexDocument(documentId, pages),
      };
      documents.set(documentId, document);
      return document;
    },
    getAccessible(user, documentId) {
      const document = documents.get(documentId);
      return document && canAccess(user, document) ? document : undefined;
    },
    listAccessible: (user) => [...documents.values()].filter((doc) => canAccess(user, doc)),
    exists: (documentId) => documents.has(documentId),
  };
}
