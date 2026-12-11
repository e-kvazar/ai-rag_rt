import type { Identity } from '../auth/registry.ts';
import type { Page } from '../ingest/extractPages.ts';
import { replaceSpans, type Span } from '../privacy/detector.ts';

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
  readonly allTerms: Terms;
  /** With protected values replaced by their type. */
  readonly publicTerms: Terms;
}

export interface ProtectedPage extends Page {
  readonly spans: readonly Span[];
}

export interface SearchableDocument {
  readonly chunks: readonly IndexedChunk[];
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

export function indexDocument(documentId: string, pages: readonly ProtectedPage[]): IndexedChunk[] {
  return pages.flatMap((page) =>
    chunkDocument(documentId, [page]).map((chunk) => ({
      ...chunk,
      allTerms: countTerms(chunk.text),
      publicTerms: countTerms(replaceSpans(page.text, page.spans, chunk.start, chunk.end, ({ type }) => ` ${type} `)),
    })),
  );
}

function countTerms(text: string): Terms {
  const tokens = tokenize(text);
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return { counts, length: tokens.length };
}

/**
 * BM25 over exactly the documents given: the caller must already have filtered them by access.
 * Anyone but a reviewer searches a text without protected values: a hit or a score would
 * confirm a guessed value.
 */
export function search(
  question: string,
  documents: readonly SearchableDocument[],
  user: Pick<Identity, 'role'>,
  k = 6,
): Hit[] {
  const terms = user.role === 'reviewer' ? 'allTerms' : 'publicTerms';
  const chunks = documents.flatMap((document) => document.chunks);
  const averageLength = chunks.reduce((sum, chunk) => sum + chunk[terms].length, 0) / chunks.length;

  const weights = [...new Set(tokenize(question))].map((term) => {
    const df = chunks.filter((chunk) => chunk[terms].counts.has(term)).length;
    return { term, idf: Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5)) };
  });

  const hits = chunks.map((chunk) => {
    let score = 0;
    for (const { term, idf } of weights) {
      const tf = chunk[terms].counts.get(term);
      if (tf === undefined) continue;
      score += (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * chunk[terms].length) / averageLength));
    }
    return { chunk, score };
  });
  // sort() is stable, so ties keep document, page and chunk order.
  return hits.filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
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
