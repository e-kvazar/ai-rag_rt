import { collapseSpace, mergeSpans, OPENERS, YEAR, type Span } from './detector.ts';
import { detectQuestion } from './pseudonymizer.ts';

const IS_OPENER = new RegExp(`^(?:${OPENERS})$`, 'i');

/**
 * How many distinct protected values a question may be guessing (SPEC §7), right or wrong.
 * Never looks at stored values: otherwise being refused would confirm a guess.
 */
export function countGuesses(question: string): number {
  const { text, spans } = detectQuestion(question, []); // also all amounts and emails
  const digitRuns = [...text.matchAll(/\p{Nd}{4,}/gu)].flatMap(({ 0: run, index: start }): Span[] =>
    YEAR.test(run) ? [] : [{ start, end: start + run.length, type: 'number' }],
  );
  const counts = new Map<string, number>(); // value → candidates
  for (const { start, end } of mergeSpans([...spans, ...digitRuns, ...capitalizedSequences(text)])) {
    const value = text.slice(start, end);
    const words = value.match(/(?<![\p{L}\p{M}\p{Nd}])\p{Lu}/gu)?.length ?? 0;
    counts.set(collapseSpace(value).toLowerCase(), Math.max(1, Math.ceil(words / 4))); // a name has at most 4 words
  }
  return [...counts.values()].reduce((sum, count) => sum + count, 0);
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
