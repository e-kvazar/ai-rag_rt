import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Span } from './detector.ts';

/** Person names found by a local model. Offsets are into exactly the text given. */
export type DetectNames = (text: string) => Promise<Span[]>;

/** Finds nothing: for tests, which must stay fast and need no model. */
export const noNames: DetectNames = async () => [];

/** One word piece as the token-classification pipeline returns it. It has no offsets. */
const tokens = z.array(z.object({ entity: z.string(), score: z.number(), word: z.string() }));
export type Token = z.infer<typeof tokens>[number];
export type Classify = (text: string) => Promise<unknown>;

/** The model reads at most 512 pieces; 150 words stay well below that. */
const WORDS_PER_CALL = 150;
/** Long tokens (tables, URLs, other scripts) make many pieces per word: the characters are capped too. */
const CHARS_PER_CALL = 1_000;
/** The model reads 512 pieces, two of them markers. */
const MAX_PIECES = 510;
/** At most this many model runs at once, across all uploads and questions. */
const MAX_CONCURRENT = 2;

const MODEL = 'Xenova/bert-base-NER';

/** Loads the model from `modelPath` once, never from the network. Its errors contain no text. */
export async function createNer({ modelPath, threshold }: { modelPath: string; threshold: number }): Promise<DetectNames> {
  try {
    await access(join(modelPath, MODEL, 'onnx', 'model_quantized.onnx'));
    const { env, LogLevel, pipeline } = await import('@huggingface/transformers');
    env.logLevel = LogLevel.NONE; // on a failed run it would print the input, which can be decoded to text
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = modelPath;
    env.useFSCache = false; // nothing is downloaded, so nothing is cached
    const ner = await pipeline('token-classification', MODEL, { dtype: 'q8' });
    const count = (text: string) => ner.tokenizer.encode(text).length;
    return limit(detectNamesWith((text) => ner(text, { ignore_labels: [] }), threshold, count), MAX_CONCURRENT);
  } catch {
    // The original can contain the path; the caller prints only the name.
    throw new Error('NER model failed to load');
  }
}

/** `classify` stands for the model. Words are PER if any of their pieces is, with `score` ≥ `threshold`. */
export function detectNamesWith(
  classify: Classify,
  threshold: number,
  count: (text: string) => number = () => 0, // the model's pieces in a text; tests need no tokenizer
): DetectNames {
  return async (text) => {
    try {
      const words = [...text.matchAll(/\S+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
      const isPerson = new Array<boolean>(words.length).fill(false);
      for (let first = 0; first < words.length; ) {
        // As many words as fit, so that the model never cuts off the end of a batch unseen.
        let size = 1;
        while (
          size < WORDS_PER_CALL &&
          first + size < words.length &&
          words[first + size]!.end - words[first]!.start <= CHARS_PER_CALL
        ) size++;
        while (size > 1 && count(text.slice(words[first]!.start, words[first + size - 1]!.end)) > MAX_PIECES) {
          size = Math.ceil(size / 2);
        }
        const batch = words.slice(first, first + size);
        first += size;
        const from = batch[0]!.start;
        const piece = text.slice(from, batch.at(-1)!.end);
        const found = personPieces(piece, tokens.parse(await classify(piece)), threshold);
        // Words and found offsets are both in text order.
        let w = 0;
        for (const offset of found) {
          while (w + 1 < batch.length && batch[w + 1]!.start - from <= offset) w++;
          isPerson[first - size + w] = true;
        }
      }
      return groupNames(text, words, isPerson);
    } catch {
      // The original could quote the text.
      throw new Error('name detection failed');
    }
  };
}

/**
 * Where in `piece` the PER pieces start. The pipeline gives no offsets, so each piece is looked
 * for after the previous one. A piece that cannot be found ([UNK], changed accents) is skipped.
 */
export function personPieces(piece: string, found: readonly Token[], threshold: number): number[] {
  const starts: number[] = [];
  let cursor = 0;
  for (const { entity, score, word } of found) {
    const value = word.startsWith('##') ? word.slice(2) : word;
    if (value === '' || value === '[UNK]') continue;
    const at = piece.indexOf(value, cursor);
    if (at < 0) continue;
    cursor = at + value.length;
    if (entity.endsWith('PER') && score >= threshold) starts.push(at);
  }
  return starts;
}

/**
 * Consecutive person words become one name. A name never crosses a line break, a comma or the
 * end of a sentence; punctuation around it is left out, except the dot of an initial ("R.").
 */
export function groupNames(
  text: string,
  words: readonly { start: number; end: number }[],
  isPerson: readonly boolean[],
): Span[] {
  const names: Span[] = [];
  let open: { start: number; end: number } | undefined; // a name that the next word may continue
  words.forEach((word, i) => {
    const value = text.slice(word.start, word.end);
    const lead = /^[^\p{L}]*/u.exec(value)![0].length;
    let core = value.slice(lead).replace(/[^\p{L}\p{M}]+$/u, '');
    if (/^\p{Lu}$/u.test(core) && value[lead + 1] === '.') core += '.'; // an initial
    const start = word.start + lead;
    const end = start + core.length;
    const person = isPerson[i] === true && core !== '';

    const joins = person && open && lead === 0 && !/\n/.test(text.slice(open.end, start));
    if (joins && open) open.end = end;
    else {
      if (open) names.push({ ...open, type: 'name' });
      open = person ? { start, end } : undefined;
    }
    if (open && end < word.end) {
      // Trailing punctuation (other than an initial's dot) ends the name.
      names.push({ ...open, type: 'name' });
      open = undefined;
    }
  });
  if (open) names.push({ ...open, type: 'name' });
  return names.filter(({ start, end }) => (text.slice(start, end).match(/\p{L}/gu)?.length ?? 0) >= 2);
}

/** Runs at most `max` detections at once; the rest wait in order. */
export function limit(detect: DetectNames, max: number): DetectNames {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (text) => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      return await detect(text);
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}
