import type { Identity } from '../auth/registry.ts';
import { search, type Chunk, type Hit, type SearchableDocument } from './bm25.ts';

export const DEFAULT_THRESHOLD = 0.5;
const LIST_SIZE = 20;
const RRF_K = 60;

/**
 * BM25 and, given the question's vector, the chunks closest to it (cosine ≥ `threshold`), over the
 * same permitted chunks, merged with Reciprocal Rank Fusion. Without a vector it is exactly `search`.
 * Chunk vectors come from masked text, so they are the same for both roles.
 */
export function hybridSearch(
  question: string,
  questionVector: Float32Array | undefined,
  permitted: readonly SearchableDocument[],
  user: Pick<Identity, 'role'>,
  { documentId, threshold = DEFAULT_THRESHOLD, k = 6 }: { documentId?: string | undefined; threshold?: number; k?: number } = {},
): Hit[] {
  if (!questionVector?.length) return search(question, permitted, user, { documentId, k });

  const keyword = search(question, permitted, user, { documentId, k: LIST_SIZE });
  const semantic = permitted
    .flatMap((document) => document.chunks)
    .filter((chunk) => documentId === undefined || chunk.documentId === documentId)
    .flatMap((chunk) =>
      // Another length: embedded by another model.
      chunk.vector?.length === questionVector.length ? [{ chunk, score: dot(chunk.vector, questionVector) }] : [],
    )
    .filter((hit) => hit.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, LIST_SIZE);
  return fuse([keyword, semantic].map((hits) => hits.map((hit) => hit.chunk))).slice(0, k);
}

/** Reciprocal Rank Fusion: a chunk scores 1 / (60 + rank) in each list it is in. Ties keep list order. */
export function fuse(lists: readonly (readonly Chunk[])[]): Hit[] {
  const scores = new Map<Chunk, number>();
  for (const list of lists) {
    list.forEach((chunk, i) => scores.set(chunk, (scores.get(chunk) ?? 0) + 1 / (RRF_K + i + 1)));
  }
  return [...scores].map(([chunk, score]) => ({ chunk, score })).sort((a, b) => b.score - a.score);
}

/** The cosine, as both vectors have unit length. */
function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}
