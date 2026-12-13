import type { RequestEntry } from '../audit/logger.ts';
import type { Identity } from '../auth/registry.ts';
import type { Embed } from '../llm/embeddings.ts';
import { ModelError, type AnswerModel } from '../llm/model.ts';
import { normalizeText, type Span } from '../privacy/detector.ts';
import { countGuesses, digitWords, guessSpans } from '../privacy/guessCap.ts';
import type { DetectNames } from '../privacy/ner.ts';
import { maskQuestionForEmbedding, pseudonymize } from '../privacy/pseudonymizer.ts';
import { hybridSearch } from '../search/hybrid.ts';
import type { DocumentStore } from '../store/documents.ts';

const MAX_GUESSES = 5;
/** A slow embedding service must not hold up the answer: BM25 alone answers after this. */
const QUESTION_EMBEDDING_MS = 10_000;
const PLACEHOLDER = /\[(?:name|number|amount|email)-\d+\]/g;

type Audit = Pick<RequestEntry, 'documentIds' | 'citedPages' | 'restored' | 'maskedCounts' | 'modelCalled' | 'reason'>;

export interface Evidence {
  readonly documentId: string;
  readonly page: number;
  readonly quote: string;
}

/** `audit` is safe to log. */
export type AnswerResult =
  | { readonly status: 'not_found'; readonly audit: Audit }
  | { readonly status: 'model_error'; readonly audit: Audit }
  | { readonly status: 'error'; readonly audit: Audit }
  | {
      readonly status: 'answered' | 'needs_review';
      readonly answers: readonly string[];
      readonly evidence: readonly Evidence[];
      readonly audit: Audit;
    };

const needsReview = (audit: Audit): AnswerResult => ({ status: 'needs_review', answers: [], evidence: [], audit });

export async function answerQuestion(
  {
    store,
    model,
    detectNames,
    embed,
    embeddingThreshold,
  }: { store: DocumentStore; model: AnswerModel; detectNames: DetectNames; embed: Embed; embeddingThreshold?: number | undefined },
  user: Identity,
  { question, documentId }: { question: string; documentId?: string | undefined },
): Promise<AnswerResult> {
  const requested: Audit = documentId === undefined ? {} : { documentIds: [documentId] };
  if (documentId !== undefined && !store.getAccessible(user, documentId)) {
    // An ID that matches no document can contain anything, so it is never logged.
    return { status: 'not_found', audit: { ...(store.exists(documentId) && requested), modelCalled: false } };
  }

  // All of them even for one document: their values are protected everywhere.
  const permitted = store.listAccessible(user);
  const values = permitted.map((document) => document.protectedValues);
  if (user.role !== 'reviewer' && countGuesses(question) > MAX_GUESSES) {
    return needsReview({ ...requested, modelCalled: false, reason: 'too_many_protected_values' });
  }

  let questionNames: Span[];
  try {
    questionNames = await detectNames(normalizeText(question));
  } catch {
    return { status: 'error', audit: { ...requested, modelCalled: false } };
  }

  let questionVector: Float32Array | undefined;
  try {
    // For an operator, everything that could be a guess is masked, right or wrong: otherwise
    // the ranking would differ when a guessed name is known (and masked) and when it is not.
    const guesses = user.role === 'reviewer' ? [] : [...guessSpans(question), ...digitWords(question)];
    const masked = maskQuestionForEmbedding(question, values, questionNames, guesses);
    [questionVector] = await withTimeout(embed([masked]), QUESTION_EMBEDDING_MS);
  } catch {
    // BM25 alone still answers.
  }

  const hits = hybridSearch(question, questionVector, permitted, user, { documentId, threshold: embeddingThreshold });
  if (hits.length === 0) return needsReview({ ...requested, modelCalled: false });

  const sent = hits.map(({ chunk }) => chunk);
  const pages = new Map(
    permitted.flatMap((document) =>
      document.pages.map((page) => [`${document.documentId} ${page.pageNumber}`, page] as const),
    ),
  );
  const masked = pseudonymize(
    question,
    // Not chunk.text: a value cut off at its edge would not be recognized.
    sent.map(({ documentId, page, start, end }) => ({ page: pages.get(`${documentId} ${page}`)!, start, end })),
    values,
    questionNames,
  );
  const audit: Audit = {
    documentIds: unique(sent.map((chunk) => chunk.documentId)), // only the requested one, if any
    maskedCounts: masked.counts,
    modelCalled: true,
  };

  try {
    // Never `masked` itself: it can restore the originals.
    const reply = await model.answer({ question: masked.question, excerpts: masked.excerpts });

    const cited = reply.citations.flatMap(({ excerpt, quote }) => {
      const index = sent.findIndex((_, i) => excerpt === `E${i + 1}`);
      const chunk = sent[index];
      const found = isTrivial(quote) ? undefined : masked.quote(index, quote, user);
      return chunk && found ? [{ index, documentId: chunk.documentId, page: chunk.page, ...found }] : [];
    });
    const answers = reply.answers.filter((answer) => answer.trim() !== '');
    if (!reply.supported || answers.length === 0 || cited.length === 0) return needsReview(audit);

    const shown = [...answers.flatMap((answer) => answer.match(PLACEHOLDER) ?? []), ...cited.flatMap((item) => item.restored)];
    const restored = unique(user.role === 'reviewer' ? shown : []).flatMap((placeholder) => {
      const source = masked.sourceOf(placeholder, cited.map((item) => item.index));
      if (source === undefined) return []; // made up by the model
      const chunk = source === 'question' ? undefined : sent[source];
      return [chunk ? { placeholder, documentId: chunk.documentId, page: chunk.page } : { placeholder, source: 'question' as const }];
    });

    return {
      status: 'answered',
      answers: answers.map((answer) => masked.restore(answer, user)),
      evidence: unique(cited.map(({ documentId, page, text }) => ({ documentId, page, quote: text }))),
      audit: {
        ...audit,
        citedPages: unique(cited.map(({ documentId, page }) => ({ documentId, page }))),
        ...(restored.length > 0 && { restored }),
      },
    };
  } catch (error) {
    // Dropped: it could quote the request or the reply.
    return { status: error instanceof ModelError ? 'model_error' : 'error', audit };
  }
}

/** ponytail: the abandoned call runs on until its own 60 s timeout; pass an AbortSignal if that matters. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), ms)));
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function isTrivial(quote: string): boolean {
  const words = quote.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  return words.length < 2 && !quote.match(PLACEHOLDER);
}

/** The first of each group of items that look the same as JSON. */
function unique<T>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
}
