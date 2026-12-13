// Compares BM25 with hybrid retrieval on the real PDFs in pdf/:
//   node --env-file=.env scripts/eval-retrieval.ts [--dry-run] [--max-calls=40] [--ner]
// --dry-run makes no call: it prints BM25 alone and how many calls a real run needs.
// Needs OPENAI_BASE_URL and OPENAI_API_KEY; EMBEDDING_MODEL defaults to bge-m3.
// Pages that need OCR stay empty, except where test/fixtures/ has their text (the demo notes).
// Vectors are cached in .cache/embeddings/<sha256 of model and masked text>.json, which holds only
// the vector: a re-run costs nothing. A run stops before it would exceed --max-calls requests.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Identity } from '../src/auth/registry.ts';
import { createExtractPages, type Page } from '../src/ingest/extractPages.ts';
import { createEmbedder } from '../src/llm/embeddings.ts';
import { normalizeText } from '../src/privacy/detector.ts';
import { createNer, noNames } from '../src/privacy/ner.ts';
import { createEmbeddingMasker, maskQuestionForEmbedding, type MaskedText } from '../src/privacy/pseudonymizer.ts';
import { tokenize } from '../src/search/bm25.ts';
import { hybridSearch } from '../src/search/hybrid.ts';
import { createDocumentStore } from '../src/store/documents.ts';

/** `synonym`: none of its words is on the expected page, only its meaning. */
const QUESTIONS = [
  { question: 'What were the agricultural imports and exports during 1894-1898?', file: 'agricultural-imports-exports-1894-1898', pages: [3] },
  { question: 'Who approved the delivery and what is their employee reference?', file: 'delivery-note', pages: [1] },
  { question: 'What is the internal handling cost?', file: 'review-note', pages: [1] },
  { question: 'How long should damaged cartons be held?', file: 'delivery-note', pages: [2] },
  { question: 'Can freight cost and war risk insurance be covered by payment guarantees?', file: 'export-credit-guarantees', pages: [3] },
  { question: 'How are cattle readied before being flown abroad?', file: 'export-inspection-facilities', pages: [3], synonym: true },
  { question: 'Why chill crops immediately when picked?', file: 'perishable-food-transport-handbook', pages: [20], synonym: true },
  { question: 'What share of overseas sales came from farming?', file: 'agricultural-imports-exports-1894-1898', pages: [3], synonym: true },
  { question: 'Which crops cannot survive sub-zero weather?', file: 'perishable-food-transport-handbook', pages: [21], synonym: true },
  { question: 'Can ocean shipping fees be insured by this scheme?', file: 'export-credit-guarantees', pages: [3], synonym: true },
];
const THRESHOLDS = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
const BATCH_SIZE = 64; // as in createEmbedder, so that one batch is one request
const reviewer: Identity = { userId: 'eval', role: 'reviewer' };

const flag = (name: string) => process.argv.find((arg) => arg.startsWith(`--${name}`));
const dryRun = flag('dry-run') !== undefined;
const maxCalls = Number(flag('max-calls=')?.split('=')[1] ?? 40);
const model = process.env.EMBEDDING_MODEL ?? 'bge-m3';
const pdfDir = new URL('../pdf/', import.meta.url);
const cacheDir = new URL('../.cache/embeddings/', import.meta.url);
if (!existsSync(pdfDir)) throw new Error('pdf/ is missing');

// Documents, as an upload stores them.
const detectNames = flag('ner')
  ? await createNer({ modelPath: process.env.NER_MODEL_PATH ?? 'models', threshold: Number(process.env.NER_THRESHOLD ?? 0.8) })
  : noNames;
const extractPages = createExtractPages({ ocr: async () => '' });
const store = createDocumentStore();
const fileOf = new Map<string, string>();
for (const name of readdirSync(pdfDir).filter((file) => file.endsWith('.pdf'))) {
  const file = name.slice(0, -4);
  let pages: Page[] = await extractPages(readFileSync(new URL(name, pdfDir)));
  const fixture = new URL(`../test/fixtures/${file}.pages.json`, import.meta.url);
  if (pages.some((page) => page.source === 'ocr') && existsSync(fixture)) {
    pages = (JSON.parse(readFileSync(fixture, 'utf8')) as Omit<Page, 'source'>[]).map((page) => ({ ...page, source: 'ocr' }));
  }
  const names = [];
  for (const page of pages) names.push(await detectNames(normalizeText(page.text)));
  const { documentId } = store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'eval' }, pages, names);
  fileOf.set(documentId, file);
}
const documents = store.listAccessible(reviewer);

// What the embedding service would get.
const values = documents.map((document) => document.protectedValues);
const mask = createEmbeddingMasker({ names: values.flatMap((v) => v.names), identifiers: values.flatMap((v) => v.identifiers) });
const chunks = documents.flatMap((document) =>
  document.chunks.map((chunk) => ({ chunk, text: mask(document.pages.find((page) => page.pageNumber === chunk.page)!, chunk.start, chunk.end) })),
);
const questions: MaskedText[] = [];
for (const { question } of QUESTIONS) {
  questions.push(maskQuestionForEmbedding(question, values, await detectNames(normalizeText(question))));
}

// Vectors: from the cache, or from the service within the budget.
const keyOf = (text: string) => createHash('sha256').update(`${model}\n${text}`).digest('hex');
const cached = (text: string) => new URL(`${keyOf(text)}.json`, cacheDir);
const missing = [...new Set([...chunks.map(({ text }) => text), ...questions])].filter((text) => !existsSync(cached(text)));
const needed = Math.ceil(missing.length / BATCH_SIZE);
console.log(`${chunks.length} chunks, ${QUESTIONS.length} questions; ${missing.length} texts not cached: ${needed} calls (limit ${maxCalls})`);

let calls = 0;
if (!dryRun && missing.length > 0) {
  const embed = createEmbedder({
    baseURL: process.env.OPENAI_BASE_URL ?? '',
    apiKey: process.env.OPENAI_API_KEY ?? '',
    model,
    fetch: (url, init) => {
      // Retries count too: the hard limit, whatever happens.
      if (++calls > maxCalls) throw new Error('call limit reached');
      return fetch(url, init);
    },
  });
  mkdirSync(cacheDir, { recursive: true });
  for (let first = 0; first < missing.length; first += BATCH_SIZE) {
    if (calls + 1 > maxCalls) {
      console.log(`stopped at the limit of ${maxCalls} calls; run again to continue from the cache`);
      process.exit(1);
    }
    const batch = missing.slice(first, first + BATCH_SIZE) as MaskedText[];
    const vectors = await embed(batch);
    batch.forEach((text, i) => writeFileSync(cached(text), JSON.stringify([...vectors[i]!])));
  }
}
const vectorOf = (text: string) =>
  existsSync(cached(text)) ? Float32Array.from(JSON.parse(readFileSync(cached(text), 'utf8')) as number[]) : undefined;
for (const { chunk, text } of chunks) chunk.vector = vectorOf(text);

// Ranks.
const columns = ['bm25', ...(dryRun ? [] : THRESHOLDS.map(String))];
const totals = Object.fromEntries(columns.map((column) => [column, { at1: 0, at6: 0 }]));
const rows = QUESTIONS.map(({ question, file, pages, synonym }, i) => {
  const row: Record<string, string> = { question: question.slice(0, 50) };
  for (const column of columns) {
    const vector = column === 'bm25' ? undefined : vectorOf(questions[i]!);
    const hits = hybridSearch(question, vector, documents, reviewer, { threshold: Number(column) });
    const rank = hits.findIndex(({ chunk }) => fileOf.get(chunk.documentId) === file && pages.includes(chunk.page)) + 1;
    row[column] = rank === 0 ? '-' : String(rank);
    if (rank === 1) totals[column]!.at1++;
    if (rank > 0) totals[column]!.at6++;
  }
  if (synonym) {
    // A check of the question itself: shared words would make it a keyword question.
    const document = documents.find((doc) => fileOf.get(doc.documentId) === file);
    const pageTerms = new Set(document?.pages.filter((page) => pages.includes(page.pageNumber)).flatMap((page) => tokenize(page.text)));
    row.shared = tokenize(question).filter((term) => pageTerms.has(term)).join(' ') || 'none';
  }
  return row;
});
console.log('rank of the first chunk from the expected page (- = not in the top 6); columns: BM25, then hybrid by threshold');
console.table(rows);
console.table(Object.fromEntries(columns.map((column) => [column, { 'hit@1': totals[column]!.at1, 'hit@6': totals[column]!.at6 }])));
console.log(`${calls} embedding calls made`);
