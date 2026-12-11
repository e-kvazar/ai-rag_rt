import type { Identity } from '../auth/registry.ts';
import type { Page } from '../ingest/extractPages.ts';
import { createMatcher, mergeSpans, replaceSpans, type ProtectedValues, type Span } from '../privacy/detector.ts';

const CHUNK_WORDS = 120;
const OVERLAP_WORDS = 30;
const K1 = 1.2;
const B = 0.75;

export interface Chunk {
  readonly chunkId: string;
  readonly documentId: string;
  readonly page: number;
  /** Offsets into the page text: text === pageText.slice(start, end). */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Terms {
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
}

export interface IndexedChunk extends Chunk {
  readonly terms: Terms;
}

export interface ProtectedPage extends Page {
  readonly spans: readonly Span[];
}

export interface SearchableDocument {
  readonly pages: readonly ProtectedPage[];
  readonly chunks: readonly IndexedChunk[];
  readonly protectedValues: ProtectedValues;
}

export interface Hit {
  readonly chunk: Chunk;
  readonly score: number;
}

export function chunkDocument(documentId: string, pages: readonly Page[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const { pageNumber: page, text } of pages) {
    // Capped at 64 characters: an unspaced run would otherwise be one unbounded chunk, and
    // normalizing a long run of combining marks takes quadratic time.
    const words = [...text.matchAll(/\S{1,64}/gu)];
    // The bound also skips a last chunk that would hold only the previous chunk's overlap.
    for (let i = 0; i === 0 || i + OVERLAP_WORDS < words.length; i += CHUNK_WORDS - OVERLAP_WORDS) {
      const first = words[i];
      const last = words[Math.min(i + CHUNK_WORDS, words.length) - 1];
      if (!first || !last) break; // blank page
      const start = first.index;
      const end = last.index + last[0].length;
      const chunkId = `${documentId}-p${page}-${start}`;
      chunks.push({ chunkId, documentId, page, start, end, text: text.slice(start, end) });
    }
  }
  return chunks;
}

export function indexDocument(documentId: string, pages: readonly Page[]): IndexedChunk[] {
  return chunkDocument(documentId, pages).map((chunk) => ({ ...chunk, terms: countTerms(chunk.text) }));
}

function countTerms(text: string): Terms {
  const tokens = tokenize(text);
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return { counts, length: tokens.length };
}

/**
 * BM25 over `permitted`, all the documents the user may access, or over only one of them.
 * Anyone but a reviewer searches only what they could read: a hit or a score would confirm a
 * guessed value. No term is dropped from the question, since that would confirm it too.
 */
export function search(
  question: string,
  permitted: readonly SearchableDocument[],
  user: Pick<Identity, 'role'>,
  { documentId, k = 6 }: { documentId?: string | undefined; k?: number } = {},
): Hit[] {
  const publicTerms = user.role === 'reviewer' ? undefined : createPublicTerms(permitted);
  const chunks = permitted
    .flatMap((document) => document.chunks)
    .filter((chunk) => documentId === undefined || chunk.documentId === documentId)
    .map((chunk) => ({ chunk, terms: publicTerms ? publicTerms(chunk) : chunk.terms }));
  const averageLength = chunks.reduce((sum, { terms }) => sum + terms.length, 0) / chunks.length;

  const weights = [...new Set(tokenize(question))].map((term) => {
    const df = chunks.filter(({ terms }) => terms.counts.has(term)).length;
    return { term, idf: Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5)) };
  });

  const hits = chunks.map(({ chunk, terms }) => {
    let score = 0;
    for (const { term, idf } of weights) {
      const tf = terms.counts.get(term);
      if (tf === undefined) continue;
      score += (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * terms.length) / averageLength));
    }
    return { chunk, score };
  });
  // sort() is stable, so ties keep document, page and chunk order.
  return hits.filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
}

/** The terms of chunks with the values of all `permitted` documents replaced by their type. */
function createPublicTerms(permitted: readonly SearchableDocument[]): (chunk: IndexedChunk) => Terms {
  const findKnown = createMatcher({
    names: permitted.flatMap(({ protectedValues }) => protectedValues.names),
    identifiers: permitted.flatMap(({ protectedValues }) => protectedValues.identifiers),
  });
  const pages = new Map(
    permitted.flatMap((document) =>
      document.chunks.map((chunk) => [chunk, document.pages.find((page) => page.pageNumber === chunk.page)!] as const),
    ),
  );
  const pageSpans = new Map<ProtectedPage, Span[]>();
  return (chunk) => {
    const page = pages.get(chunk)!;
    // As in pseudonymize, so that only what stays readable in an excerpt can be found.
    const spans = pageSpans.get(page) ?? mergeSpans([...page.spans, ...findKnown(page.text)]);
    pageSpans.set(page, spans);
    return countTerms(replaceSpans(page.text, spans, chunk.start, chunk.end, ({ type }) => ` ${type} `));
  };
}

export const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have how if in into is it ' +
    'its many much of on or s should that the their them then there these they this those to was were ' +
    'what when where which who whom whose why will with would'
  ).split(' '),
);

export function tokenize(text: string): string[] {
  // Combining marks (\p{M}) stay inside their word.
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  return words.filter((word) => !STOPWORDS.has(word)).map(stem);
}

/** Light English suffix stripping. Stems need not be words, only consistent. */
function stem(word: string): string {
  if (/\p{N}/u.test(word)) return word;
  return word
    .replace(/(?<=..)ie[sd]$/, 'y') // deliveries → delivery
    .replace(/(?<=x|ch|sh|ss)es$/, '') // boxes → box
    .replace(/(?<=..[^sui])s$/, '') // cartons → carton, but not status, analysis, business
    .replace(/(?<=[aeiouy].{1,20})(?<=...)(?:ing|(?<!e)ed)$/, '') // handling → handl, approved → approv
    .replace(/(?<=.....)er$/, '') // approver → approv, but not number, paper
    .replace(/(?<=..)([^aeioulsz])\1$/, '$1') // shipp(ed) → ship
    .replace(/(?<=....)e$/, ''); // handle → handl
}
