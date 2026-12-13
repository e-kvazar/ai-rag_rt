import { randomUUID } from 'node:crypto';
import { canAccess, type AccessRule } from '../access/policy.ts';
import type { Identity } from '../auth/registry.ts';
import type { Page } from '../ingest/extractPages.ts';
import type { Embed } from '../llm/embeddings.ts';
import {
  createMatcher,
  detectDocument,
  normalizeText,
  type DetectedPage,
  type ProtectedValues,
  type Span,
} from '../privacy/detector.ts';
import { createEmbeddingMasker } from '../privacy/pseudonymizer.ts';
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
  /**
   * Without vectors, so only BM25 finds it: for tests and scripts.
   * `nerNames[i]`: the names a local model found in `normalizeText(pages[i].text)`.
   */
  add(meta: DocumentMeta, pages: readonly Page[], nerNames?: readonly (readonly Span[])[]): StoredDocument;
  /**
   * Stores the document once its chunks have vectors; rejects, storing nothing, if embedding fails.
   * Earlier chunks with a name or identifier that no earlier document had are masked differently
   * now: they lose their vector at once and are re-embedded in the background, after the reply.
   */
  addEmbedded(
    meta: DocumentMeta,
    pages: readonly Page[],
    nerNames: readonly (readonly Span[])[],
    embed: Embed,
  ): Promise<StoredDocument>;
  /** Undefined for both unknown and inaccessible documents, so callers cannot tell them apart. */
  getAccessible(user: Identity, documentId: string): StoredDocument | undefined;
  listAccessible(user: Identity): StoredDocument[];
  /** Only to decide whether a denied ID may be logged. Never an access check, and never shown to the caller. */
  exists(documentId: string): boolean;
}

export function createDocumentStore(): DocumentStore {
  const documents = new Map<string, StoredDocument>();
  // ponytail: one queue for the embedding stage of every upload, so each sees the values of the
  // ones before it. Uploads embed one at a time; per-document locking if that becomes slow.
  let queue: Promise<unknown> = Promise.resolve();
  /** Re-embedding, one batch after another, apart from uploads so that none waits behind it. */
  let reembedding: Promise<unknown> = Promise.resolve();
  /** Bumped each time a chunk's vector is invalidated. */
  const generations = new WeakMap<IndexedChunk, number>();

  function build(meta: DocumentMeta, rawPages: readonly Page[], nerNames?: readonly (readonly Span[])[]): StoredDocument {
    const { pages, values } = detectDocument(
      rawPages.map((page) => ({ ...page, text: normalizeText(page.text) })),
      nerNames,
    );
    const documentId = `doc-${randomUUID()}`;
    return {
      ...meta,
      allowedUserIds: [...meta.allowedUserIds], // a later change to the caller's array must not widen access
      documentId,
      pageCount: pages.length,
      createdAt: new Date().toISOString(),
      pages,
      protectedValues: values,
      chunks: indexDocument(documentId, pages),
    };
  }

  async function embedAndStore(document: StoredDocument, embed: Embed): Promise<StoredDocument> {
    const earlier = [...documents.values()];
    // All documents, whoever may read them: the embedding service is not a user.
    const mask = createEmbeddingMasker(valuesOf([...earlier, document]));
    const textOf = (owner: StoredDocument, chunk: IndexedChunk) => mask(pageOf(owner, chunk), chunk.start, chunk.end);

    const vectors = await embed(document.chunks.map((chunk) => textOf(document, chunk)));
    document.chunks.forEach((chunk, i) => (chunk.vector = vectors[i]));
    documents.set(document.documentId, document);

    const known = new Set(earlier.flatMap(({ protectedValues: { names, identifiers } }) => [...names, ...identifiers]));
    const findNew = createMatcher({
      names: document.protectedValues.names.filter((name) => !known.has(name)),
      identifiers: document.protectedValues.identifiers.filter((id) => !known.has(id)),
    });
    const stale = earlier.flatMap((owner) =>
      owner.chunks
        .filter((chunk) => findNew(pageOf(owner, chunk).text).some(({ start, end }) => start < chunk.end && end > chunk.start))
        .map((chunk) => ({ owner, chunk })),
    );
    // Removed now, before any await: an outdated vector is never used.
    for (const { chunk } of stale) {
      delete chunk.vector;
      generations.set(chunk, (generations.get(chunk) ?? 0) + 1);
    }
    if (stale.length > 0) {
      // In the background: the upload's reply must not take longer when a document the uploader
      // cannot read contains one of its values. On failure the chunks stay BM25 only.
      const started = stale.map(({ chunk }) => generations.get(chunk));
      reembedding = reembedding
        .then(() => new Promise((resolve) => setImmediate(resolve))) // after the reply has been sent
        .then(async () => {
          const fresh = await embed(stale.map(({ owner, chunk }) => textOf(owner, chunk)));
          // Not if a later upload has invalidated the chunk again in the meantime.
          stale.forEach(({ chunk }, i) => generations.get(chunk) === started[i] && (chunk.vector = fresh[i]));
        })
        .catch(() => undefined);
    }
    return document;
  }

  return {
    add(meta, pages, nerNames) {
      const document = build(meta, pages, nerNames);
      documents.set(document.documentId, document);
      return document;
    },
    addEmbedded(meta, pages, nerNames, embed) {
      const document = build(meta, pages, nerNames);
      const result = queue.then(() => embedAndStore(document, embed));
      queue = result.catch(() => undefined);
      return result;
    },
    getAccessible(user, documentId) {
      const document = documents.get(documentId);
      return document && canAccess(user, document) ? document : undefined;
    },
    listAccessible: (user) => [...documents.values()].filter((doc) => canAccess(user, doc)),
    exists: (documentId) => documents.has(documentId),
  };
}

function valuesOf(documents: readonly StoredDocument[]): ProtectedValues {
  return {
    names: documents.flatMap(({ protectedValues }) => protectedValues.names),
    identifiers: documents.flatMap(({ protectedValues }) => protectedValues.identifiers),
  };
}

function pageOf(document: StoredDocument, chunk: IndexedChunk): Page & DetectedPage {
  return document.pages.find((page) => page.pageNumber === chunk.page)!;
}
