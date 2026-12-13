import { STOPWORDS } from '../search/bm25.ts';
import { collapseSpace, mergeSpans, normalizeText, OPENERS, YEAR, type Span } from './detector.ts';
import { detectQuestion } from './pseudonymizer.ts';

const IS_OPENER = new RegExp(`^(?:${OPENERS})$`, 'i');

/**
 * How many distinct protected values a question may be guessing (SPEC §7), right or wrong.
 * Never looks at stored values: otherwise being refused would confirm a guess.
 */
export function countGuesses(question: string): number {
  const text = normalizeText(question);
  const counts = new Map<string, number>(); // value → candidates
  for (const { start, end } of guessSpans(question)) {
    const value = text.slice(start, end);
    const words = value.match(/(?<![\p{L}\p{M}\p{Nd}])\p{Lu}/gu)?.length ?? 0;
    counts.set(collapseSpace(value).toLowerCase(), Math.max(1, Math.ceil(words / 4))); // a name has at most 4 words
  }
  return [...counts.values()].reduce((sum, count) => sum + count, 0);
}

/**
 * Everything in a question that could be a guessed value, right or wrong: offsets into
 * `normalizeText(question)`. Never looks at stored values.
 */
export function guessSpans(question: string): Span[] {
  const { text, spans } = detectQuestion(question, []); // also all amounts and emails
  const digitRuns = [...text.matchAll(/\p{Nd}{4,}/gu)].flatMap(({ 0: run, index: start }): Span[] =>
    YEAR.test(run) ? [] : [{ start, end: start + run.length, type: 'number' }],
  );
  return mergeSpans([...spans, ...digitRuns, ...capitalizedSequences(text)]);
}

/**
 * Every word with a digit in it, with its hyphenated pieces ("AB-11", "xk12"), as a number:
 * whether or not one is a known identifier. Offsets into `normalizeText(question)`.
 */
export function digitWords(question: string): Span[] {
  const text = normalizeText(question);
  const spans: { start: number; end: number; type: 'number' }[] = [];
  // The characters identifiers are made of (ID_TOKEN in detector.ts), without trailing punctuation.
  for (const { 0: raw, index } of text.matchAll(/[\p{L}\p{M}\p{Nd}_/.-]+/gu)) {
    const word = raw.replace(/[_/.-]+$/u, '');
    // Years stay readable, as everywhere else: they are not protected, and questions ask about them.
    if (!/\p{Nd}/u.test(word) || YEAR.test(word)) continue;
    let start = index;
    // A short prefix belongs to the code: "PO 7781", "po 7781".
    const prefix = /(?<![\p{L}\p{M}\p{Nd}])\p{L}{1,4}[ \t]+$/u.exec(text.slice(Math.max(0, start - 8), start));
    if (prefix && !STOPWORDS.has(prefix[0].trim().toLowerCase()) && !IS_OPENER.test(prefix[0].trim())) {
      start -= prefix[0].length;
    }
    const last = spans.at(-1);
    // Groups of one number written apart are one value: "905 123 456", "(202) 447-3224".
    if (last && /^[\s#()+=/.-]{0,3}$/u.test(text.slice(last.end, start))) last.end = index + word.length;
    else spans.push({ start, end: index + word.length, type: 'number' });
  }
  return spans;
}

function capitalizedSequences(text: string): Span[] {
  const found: { start: number; end: number; type: 'name' }[] = [];
  let previousEnd = 0;
  for (const { 0: word, index: start } of text.matchAll(/[\p{L}\p{M}\p{Nd}]+/gu)) {
    const gap = text.slice(previousEnd, start);
    const isOpener = (previousEnd === 0 || /[.?!:]/.test(gap)) && IS_OPENER.test(word);
    const end = start + word.length;
    if (!isOpener && /^\p{Lu}[\p{L}\p{M}]*$/u.test(word)) {
      const last = found.at(-1);
      if (last?.end === previousEnd && /^(?:\s+|['-])$/.test(gap)) last.end = end;
      else found.push({ start, end, type: 'name' });
    }
    previousEnd = end;
  }
  return found;
}
