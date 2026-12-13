import type { Identity } from '../auth/registry.ts';
import {
  collapseSpace,
  createMatcher,
  createPageMatcher,
  detectQuestionNames,
  detectText,
  identifierKey,
  isSearchableName,
  mergeSpans,
  nameKey,
  namePartsOf,
  normalizeText,
  replaceSpans,
  type DetectedPage,
  type ProtectedType,
  type ProtectedValues,
  type Span,
} from './detector.ts';

declare const maskedBrand: unique symbol;
/** Safe to send to a hosted model. Only this module makes it. */
export type MaskedText = string & { readonly [maskedBrand]: true };

export interface Excerpt {
  /** The whole page, so that a value cut off at the edge of the excerpt is still recognized. */
  readonly page: DetectedPage;
  readonly start: number;
  readonly end: number;
}

export interface Pseudonymized {
  readonly question: MaskedText;
  /** In the order given. */
  readonly excerpts: readonly MaskedText[];
  /** Distinct values masked. */
  readonly counts: Readonly<Record<ProtectedType, number>>;
  /**
   * For answers only: one spelling of a value stands for all of them. Evidence goes through
   * `quote`. Reviewers only: placeholders of this request become their originals.
   */
  restore(text: string, user: Pick<Identity, 'role'>): string;
  /**
   * What the model quoted from excerpt number `excerpt`, in the user's view: for a reviewer the
   * original text of the chunk, for anyone else the masked text. A placeholder is quoted as a
   * whole or not at all. Undefined if the excerpt does not contain the quote.
   */
  quote(excerpt: number, quoted: string, user: Pick<Identity, 'role'>): Quote | undefined;
  /** The index of the excerpt to name in the audit log. `cited` is in citation order. */
  sourceOf(placeholder: string, cited: readonly number[]): number | 'question' | undefined;
}

export interface Quote {
  readonly text: string;
  /** The placeholders whose originals `text` shows, for the audit log. */
  readonly restored: readonly string[];
}

/** A placeholder in a masked excerpt and the part of the page it replaced. */
interface Replacement {
  readonly placeholder: string;
  readonly maskedStart: number;
  readonly maskedEnd: number;
  readonly start: number;
  readonly end: number;
}

/**
 * The normalized question, what to mask in it, and a search for the same values and all
 * `permitted` ones in a page. `nerNames` are offsets into `normalizeText(question)`.
 */
export function detectQuestion(question: string, permitted: readonly ProtectedValues[], nerNames: readonly Span[] = []) {
  const names = permitted.flatMap((values) => values.names);
  const text = normalizeText(question);
  const detected = detectText(text);
  const fullNamesIn = (spans: readonly Span[]) =>
    spans.map(({ start, end }) => text.slice(start, end)).filter((name) => /\s/.test(name));
  const known = {
    // Also the model's names, so that their parts are masked in pages too.
    names: [...names, ...nerNames.map(({ start, end }) => text.slice(start, end)).filter(isSearchableName)],
    identifiers: [...permitted.flatMap((values) => values.identifiers), ...detected.identifiers],
  };
  // A sequence such as "Will Mara Vale" must not hide that "Mara Vale" is a known name.
  const knownNames = createMatcher({ names: [], identifiers: [] }, [...names, ...detected.names])(text);
  const unknownNames = detectQuestionNames(text, knownNames);
  const questionNames = [...detected.names, ...fullNamesIn(unknownNames)];
  // In pages the whole sequence is looked for too, so that no word of it stays readable.
  const spansInPage = createPageMatcher(known, [...questionNames, ...fullNamesIn(detectQuestionNames(text))]);
  // A name part is an ordinary word here only if it is one in every document that has such a name.
  const parts = permitted.map((values) => ({ values, parts: new Set(values.names.flatMap(namePartsOf)) }));
  const commonWords = new Set(
    names
      .flatMap(namePartsOf)
      .filter((part) => parts.every((item) => !item.parts.has(part) || item.values.commonWords?.has(part))),
  );
  const findInQuestion = createMatcher(known, questionNames);
  const spans = mergeSpans([...detected.spans, ...unknownNames, ...nerNames, ...findInQuestion(text, commonWords)]);
  return { text, spans, spansInPage };
}

const typeToken = ({ type }: Span) => `[${type}]`;

/**
 * For the embedding service: a part of a page with every value replaced by its type (`[name]`),
 * never numbered, so there is no map. `known`: the values of every stored document.
 */
export function createEmbeddingMasker(known: ProtectedValues): (page: DetectedPage, start: number, end: number) => MaskedText {
  const spansInPage = createPageMatcher(known);
  return (page, start, end) => replaceSpans(page.text, spansInPage(page), start, end, typeToken) as MaskedText;
}

/**
 * The question for the embedding service: masked as for the answer model, with type tokens.
 * `extra` spans (offsets into `normalizeText(question)`) only add masking.
 */
export function maskQuestionForEmbedding(
  question: string,
  permitted: readonly ProtectedValues[],
  questionNames: readonly Span[],
  extra: readonly Span[] = [],
): MaskedText {
  const { text, spans } = detectQuestion(question, permitted, questionNames);
  return replaceSpans(text, mergeSpans([...spans, ...extra]), 0, text.length, typeToken) as MaskedText;
}

/**
 * Masks one request. Excerpts must be in rank order. `permitted` are the values of the
 * documents the caller may access and no others: masking a name reveals that it is known.
 * `questionNames` are what a local model found in `normalizeText(question)`.
 */
export function pseudonymize(
  question: string,
  excerpts: readonly Excerpt[],
  permitted: readonly ProtectedValues[],
  questionNames: readonly Span[] = [],
): Pseudonymized {
  // Private to this call. Only the returned functions can reach them.
  const entries = new Map<string, { original: string; excerpts: Set<number> }>();
  const placeholders = new Map<string, string>();
  const counts = { name: 0, number: 0, amount: 0, email: 0 };

  const fullNames = new Map<string, string>(); // name key → as written
  const partOwners = new Map<string, Set<string>>(); // name part → keys of the names containing it
  const names = permitted.flatMap((values) => values.names);
  for (const name of names) {
    const key = nameKey(name);
    if (!fullNames.has(key)) fullNames.set(key, name);
    for (const part of namePartsOf(name)) {
      partOwners.set(part, (partOwners.get(part) ?? new Set()).add(key));
    }
  }

  const findFullNames = createMatcher({ names: [], identifiers: [] }, names);
  const namesByDocument = new Map<DetectedPage['document'], Set<string>>();
  /** The keys of the known names that appear anywhere in a document. */
  function namesIn(document: DetectedPage['document']): Set<string> {
    let keys = namesByDocument.get(document);
    if (!keys) {
      keys = new Set(document.names.map(nameKey));
      for (const text of document.texts) {
        for (const { start, end } of findFullNames(text)) keys.add(nameKey(text.slice(start, end)));
      }
      namesByDocument.set(document, keys);
    }
    return keys;
  }

  /** A part of a name stands for the whole name only if it is clear which one is meant. */
  function identifyName(value: string, document?: DetectedPage['document']) {
    const key = nameKey(value);
    const owners = fullNames.has(key) ? undefined : partOwners.get(key);
    if (!owners) return { key, original: value };
    const [owner, ...others] = document ? [...owners].filter((name) => namesIn(document).has(name)) : owners;
    if (owner === undefined || others.length > 0) return { key: `part:${value}`, original: value };
    return { key: owner, original: fullNames.get(owner) ?? value };
  }

  function mask(
    text: string,
    spans: readonly Span[],
    start: number,
    end: number,
    source?: { excerpt: number; document: DetectedPage['document'] },
  ) {
    const replacements: Replacement[] = [];
    let position = start;
    let maskedPosition = 0;
    const masked = replaceSpans(text, spans, start, end, (span) => {
      const value = text.slice(span.start, span.end); // all of it, also beyond start and end
      const { key, original } =
        span.type === 'name'
          ? identifyName(value, source?.document)
          : { key: span.type === 'number' ? identifierKey(value) : collapseSpace(value), original: value };
      const typedKey = `${span.type}:${key}`;
      let placeholder = placeholders.get(typedKey);
      if (placeholder === undefined) {
        placeholder = `[${span.type}-${++counts[span.type]}]`;
        placeholders.set(typedKey, placeholder);
        entries.set(placeholder, { original, excerpts: new Set() });
      }
      if (source) entries.get(placeholder)?.excerpts.add(source.excerpt);

      const from = Math.max(span.start, start);
      const maskedStart = maskedPosition + from - position;
      maskedPosition = maskedStart + placeholder.length;
      position = Math.min(span.end, end);
      replacements.push({ placeholder, maskedStart, maskedEnd: maskedPosition, start: from, end: position });
      return placeholder;
    });
    return { masked: masked as MaskedText, replacements };
  }

  const { text: asked, spans: questionSpans, spansInPage } = detectQuestion(question, permitted, questionNames);

  // Excerpts come first: otherwise the numbers would reveal which guess in a question matched.
  const maskedExcerpts = excerpts.map(({ page, start, end }, i) => ({
    ...mask(page.text, spansInPage(page), start, end, { excerpt: i, document: page.document }),
    page,
    start,
  }));
  const maskedQuestion = mask(asked, questionSpans, 0, asked.length).masked;

  return {
    question: maskedQuestion,
    excerpts: maskedExcerpts.map(({ masked }) => masked),
    counts,
    restore(text, user) {
      if (user.role !== 'reviewer') return text;
      return text.replace(
        /\[(?:name|number|amount|email)-\d+\]/g,
        (placeholder) => entries.get(placeholder)?.original ?? placeholder,
      );
    },
    quote(excerpt, quoted, user) {
      const source = maskedExcerpts[excerpt];
      const words = quoted.split(/\s+/).filter((word) => word !== '');
      if (!source || words.length === 0) return undefined;
      const { masked, replacements, page, start } = source;
      // It cannot match, and a huge pattern makes RegExp throw an error that contains the quote.
      if (words.length > masked.split(/\s+/).length || words.join(' ').length > masked.length) return undefined;
      const pattern = words.map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('\\s+');
      const match = new RegExp(pattern).exec(masked);
      if (!match) return undefined;

      let from = match.index;
      let to = from + match[0].length;
      const covered = replacements.filter((item) => item.maskedStart < to && item.maskedEnd > from);
      from = Math.min(from, covered[0]?.maskedStart ?? from);
      to = Math.max(to, covered.at(-1)?.maskedEnd ?? to);
      if (user.role !== 'reviewer') return { text: masked.slice(from, to), restored: [] };

      const originalOffset = (offset: number) => {
        const previous = replacements.findLast((item) => item.maskedEnd <= offset);
        return previous ? previous.end + offset - previous.maskedEnd : start + offset;
      };
      return {
        text: page.text.slice(originalOffset(from), originalOffset(to)),
        restored: [...new Set(covered.map((item) => item.placeholder))],
      };
    },
    sourceOf(placeholder, cited) {
      const entry = entries.get(placeholder);
      if (!entry) return undefined;
      return cited.find((i) => entry.excerpts.has(i)) ?? [...entry.excerpts][0] ?? 'question';
    },
  };
}
