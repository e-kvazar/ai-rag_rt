import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { describe, expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { detectDocument, normalizeText, type Span, isSearchableName } from '../../src/privacy/detector.ts';
import { countGuesses } from '../../src/privacy/guessCap.ts';
import { createNer, detectNamesWith, personPieces, type DetectNames, type Token, limit } from '../../src/privacy/ner.ts';
import { pseudonymize, type Excerpt } from '../../src/privacy/pseudonymizer.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

const piece = (word: string, entity = 'O', score = 0.99): Token => ({ word, entity, score });

/**
 * Stands for the model: splits like BERT (punctuation apart, 3-letter pieces with ##) and labels
 * the pieces of `persons` as PER. Records the texts it was given.
 */
function fakeModel(persons: readonly string[], score = 0.99) {
  const calls: string[] = [];
  const classify = async (text: string) => {
    calls.push(text);
    return (text.match(/[\p{L}\p{M}\p{Nd}]+|[^\s\p{L}\p{M}\p{Nd}]/gu) ?? []).flatMap((word) => {
      const entity = persons.includes(word) ? 'I-PER' : 'O';
      return (word.match(/.{1,3}/gsu) ?? []).map((part, i) => piece(i === 0 ? part : `##${part}`, entity, score));
    });
  };
  return { calls, detect: detectNamesWith(classify, 0.8) };
}

const valuesOf = (text: string, spans: readonly Span[]) => spans.map(({ start, end }) => text.slice(start, end));
const namesIn = async (text: string, persons: readonly string[]) => valuesOf(text, await fakeModel(persons).detect(text));

describe('personPieces: offsets of pieces without offsets', () => {
  test('continuations, [UNK] and accents', () => {
    const text = 'Škoda ☃ Núñez';
    const found = [piece('Š', 'B-PER'), piece('##ko', 'I-PER'), piece('##da', 'I-PER'), piece('[UNK]'), piece('N', 'B-PER'), piece('##úñez', 'I-PER')];
    expect(personPieces(text, found, 0.8)).toEqual([0, 1, 3, 8, 9]);
  });

  test('a repeated word maps to the right occurrence', () => {
    const text = 'Vale saw Vale';
    expect(personPieces(text, [piece('Vale'), piece('saw'), piece('Vale', 'B-PER')], 0.8)).toEqual([9]);
  });

  test('a piece that is not in the text is skipped without moving on', () => {
    expect(personPieces('Jan Novak', [piece('Skoda', 'B-PER'), piece('Jan', 'B-PER')], 0.8)).toEqual([0]);
  });

  test('below the threshold, or not a person', () => {
    expect(personPieces('Jan Prague', [piece('Jan', 'B-PER', 0.79), piece('Prague', 'B-LOC')], 0.8)).toEqual([]);
  });
});

describe('detectNamesWith', () => {
  test('offsets stay right across calls of 150 words', async () => {
    const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
    const names = ['Ann', 'Bob', 'Cyd', 'Dan', 'Eve'];
    [0, 149, 150, 299, 399].forEach((at, i) => (words[at] = names[i]!));
    const text = words.join(' \n');
    const { calls, detect } = fakeModel(names);

    expect(valuesOf(text, await detect(text))).toEqual(names);
    expect(calls.map((call) => call.split(/\s+/).length)).toEqual([150, 150, 100]);
  });

  test('a word is a person if any of its pieces is', async () => {
    const text = 'Approver Novakova left';
    const detect = detectNamesWith(async () => [piece('Approver'), piece('Nov'), piece('##ak', 'I-PER'), piece('##ova'), piece('left')], 0.8);
    expect(valuesOf(text, await detect(text))).toEqual(['Novakova']);
  });

  test('empty text', async () => {
    const { calls, detect } = fakeModel([]);
    expect(await detect(' \n ')).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('model errors and malformed output never carry the text', async () => {
    const text = 'SECRET Mara Vale';
    const failing = detectNamesWith(async (input) => {
      throw new Error(input);
    }, 0.8);
    const malformed = detectNamesWith(async (input) => [{ word: input }], 0.8);
    for (const detect of [failing, malformed]) {
      const error = await detect(text).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(inspect(error)).not.toContain('SECRET');
    }
  });
});

describe('grouping words into names', () => {
  test.each([
    ['Thanks to Jan Novak for it.', ['Jan Novak']],
    ['Delivery approver: Mara Vale.\nMara Vale confirmed.', ['Mara Vale', 'Mara Vale']],
    ['It was Mara Vale. Jan Novak signed.', ['Mara Vale', 'Jan Novak']],
    ['Novak, Jan confirmed.', ['Novak', 'Jan']],
    ['Signed by R. Smith and G. L. Rygg', ['R. Smith', 'G. L. Rygg']],
    ['("Jan Novak")', ['Jan Novak']],
    ['Jan\nNovak', ['Jan', 'Novak']],
    ['Mara (Vale)', ['Mara', 'Vale']],
    ['A. Then Jo', ['Jo']], // a single letter alone is dropped
  ])('%j', async (text, expected) => {
    expect(await namesIn(text, ['Jan', 'Novak', 'Mara', 'Vale', 'R', 'Smith', 'G', 'L', 'Rygg', 'A', 'B', 'Jo'])).toEqual(expected);
  });
});

describe('NER only adds masking', () => {
  const pages = ['Delivery approver: Mara Vale.\nEmployee reference: 582931.\nCost EUR 480.', 'Signed by G. L. Rygg. Okra, Jan Novak and Okra.'];

  test('every rule span is still covered, whatever the model says', () => {
    const texts = pages.map(normalizeText);
    const without = detectDocument(texts.map((text) => ({ text }))).pages;
    for (let seed = 1; seed <= 50; seed++) {
      // Random spans, including ones that cut rule spans in half.
      const random = texts.map((text, i) =>
        Array.from({ length: 3 }, (_, k): Span => {
          const start = (seed * 7 + i * 13 + k * 29) % text.length;
          return { start, end: Math.min(text.length, start + 1 + ((seed + k) % 9)), type: 'name' };
        }),
      );
      const withNer = detectDocument(texts.map((text) => ({ text })), random).pages;
      without.forEach((page, i) => {
        for (const span of page.spans) {
          expect(withNer[i]!.spans.some((s) => s.start <= span.start && s.end >= span.end)).toBe(true);
        }
      });
    }
  });

  test('a found name is masked wherever it occurs: the same document, others, the question', async () => {
    const store = createDocumentStore();
    const text = 'Thanks to Zora Quill.\nZora Quill and zora quill left.';
    const names = [await fakeModel(['Zora', 'Quill']).detect(normalizeText(text))];
    const a = store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'r' }, [{ pageNumber: 1, text, source: 'text' }], names);
    const b = store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'r' }, [{ pageNumber: 1, text: 'Quill left early.', source: 'text' }]);
    expect(a.protectedValues.names).toContain('Zora Quill');

    const whole = (page: Excerpt['page']): Excerpt => ({ page, start: 0, end: page.text.length });
    const masked = pseudonymize('Did zora quill or Quill leave?', [whole(a.pages[0]!), whole(b.pages[0]!)], [a.protectedValues, b.protectedValues]);
    expect([masked.question, ...masked.excerpts].join('\n')).not.toMatch(/zora|quill/i);
  });

  test('a name the model found in the question is masked there and in the excerpts', async () => {
    const page = detectDocument([{ text: 'Zora Quill left. Quill came back.' }]).pages[0]!;
    const question = 'Did Quill leave?';
    const questionNames = await fakeModel(['Quill']).detect(normalizeText(question));
    const masked = pseudonymize(question, [{ page, start: 0, end: page.text.length }], [], questionNames);
    expect(masked.question).toBe('Did [name-1] leave?');
    expect(masked.excerpts[0]).toBe('Zora [name-1] left. [name-1] came back.');
  });

  test('a one-word name is not masked elsewhere where the document uses it as a word (D14)', () => {
    const text = 'Okra\nWe sold okra today. Okra prices rose.';
    const { pages } = detectDocument([{ text }], [[{ start: 0, end: 4, type: 'name' }]]);
    expect(valuesOf(text, pages[0]!.spans)).toEqual(['Okra']);
    expect(pages[0]!.spans[0]).toMatchObject({ start: 0 });
  });

  test('a one-word name is masked elsewhere when capitalized only', () => {
    const text = 'Novak\nThen Novak left. NOVAK too.';
    const { pages } = detectDocument([{ text }], [[{ start: 0, end: 5, type: 'name' }]]);
    expect(valuesOf(text, pages[0]!.spans)).toEqual(['Novak', 'Novak', 'NOVAK']);
  });

  test('the guess cap does not use the model', () => {
    // A pure function of the question: nothing to inject.
    expect(countGuesses.length).toBe(1);
    expect(countGuesses('who approved the delivery and what is their employee reference')).toBe(0);
  });
});

describe('the server', () => {
  const REVIEWER = { userId: 'rev-201', role: 'reviewer', token: 'TOKEN-rev' } as const;
  const OPERATOR = { userId: 'op-101', role: 'operator', token: 'TOKEN-op' } as const;
  const TEXT = 'SECRET: delivery approved by the warehouse team.';

  function setup(detectNames: DetectNames) {
    const lines: string[] = [];
    const store = createDocumentStore();
    const model = new StubAnswerModel();
    const server = buildServer({
      embed: noEmbeddings,
      registry: createRegistry([REVIEWER, OPERATOR]),
      audit: createAuditLogger((line) => lines.push(line)),
      store,
      extractPages: async () => [{ pageNumber: 1, text: TEXT, source: 'text' }],
      model,
      detectNames,
    });
    const upload = () =>
      server.inject({
        method: 'POST',
        url: '/documents?visibility=shared',
        headers: { authorization: `Bearer ${REVIEWER.token}`, 'content-type': 'application/pdf' },
        body: Buffer.from('%PDF-1.7'),
      });
    const ask = (question: string) =>
      server.inject({ method: 'POST', url: '/answer', headers: { authorization: `Bearer ${OPERATOR.token}` }, payload: { question } });
    return { lines, store, model, upload, ask };
  }
  const failing: DetectNames = async (text) => {
    throw new Error(text);
  };

  test('a failure during upload is a 422 without the text', async () => {
    const { lines, upload } = setup(failing);
    const response = await upload();
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: 'ingestion_failed' });
    expect(response.body + lines.join('\n')).not.toContain('SECRET');
  });

  test('a failure during a question is a 500, audited, without a model call', async () => {
    let fail = false;
    const { lines, model, upload, ask } = setup(async (text) => (fail ? failing(text) : []));
    await upload();
    fail = true;
    const response = await ask('SECRET who approved the delivery?');
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: 'internal_error' });
    expect(model.calls).toHaveLength(0);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ outcome: 'error', modelCalled: false });
    expect(response.body + lines.join('\n')).not.toContain('SECRET');
  });

  test('names found in the question are masked before the model sees them; the guess cap ignores them', async () => {
    // Every word of the question is a "name"; nothing in the document is.
    const { model, upload, ask } = setup(async (text) =>
      text.startsWith('who') ? [...text.matchAll(/\S+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, type: 'name' })) : [],
    );
    await upload();
    // The cap would refuse this if it counted them.
    await ask('who approved the delivery warehouse team');
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]!.question).not.toMatch(/approved|delivery|warehouse/);
  });
});

describe('createNer', () => {
  test('a missing model fails without the path', async () => {
    const error = await createNer({ modelPath: '/SECRET/none', threshold: 0.8 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error)).not.toContain('SECRET');
  });

  test('the service refuses to start without it, printing only the error name', async () => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/index.ts'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: {
        OPENAI_BASE_URL: 'http://model.test/v1',
        OPENAI_API_KEY: 'key',
        OPENAI_MODEL: 'model',
        OCR_MODEL: 'ocr',
        DEMO_USERS_JSON: JSON.stringify([{ userId: 'rev-1', role: 'reviewer', token: 'token-1' }]),
        PORT: '1',
        NER_MODEL_PATH: '/SECRET/none',
      },
      timeout: 20_000,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    expect({ exitCode, stderr }).toEqual({ exitCode: 1, stderr: 'Name detection unavailable: Error\n' });
  }, 30_000);

  const modelPath = process.env.NER_MODEL_PATH ?? 'models';
  test.skipIf(!existsSync(join(modelPath, 'Xenova', 'bert-base-NER')))('the real model', async () => {
    const detect = await createNer({ modelPath, threshold: 0.8 });
    const text = 'Delivery approver: Mara Vale.\nThanks to Jan Novak for the delivery of 18 cartons.';
    const found = valuesOf(text, await detect(text));
    expect(found).toContain('Jan Novak');
    expect(found.every((name) => !name.includes('\n'))).toBe(true);
  }, 60_000);
});

test('initials found by the model are masked where found, but not looked for elsewhere', () => {
  const text = 'Hardenburg, R.E. and others. The re-icing step; re the cartons.';
  const at = text.indexOf('R.E');
  const page = detectDocument([{ text }], [[{ start: at, end: at + 3, type: 'name' }]]).pages[0]!;
  const masked = page.spans.map(({ start, end }) => text.slice(start, end));
  expect(masked).toContain('R.E');
  expect(masked).not.toContain('re');
  expect(isSearchableName('R.E')).toBe(false);
  expect(isSearchableName('C. J')).toBe(false);
  expect(isSearchableName('Jan Novak')).toBe(true);
  expect(isSearchableName('Ito')).toBe(true);
});

describe('review fixes', () => {
  test('a joined name with a combining mark is still a full name, found in any case', () => {
    const text = 'Approved by Ma̱Vale today. Later ma̱vale and MA̱VALE. We ma̱vale often.';
    const page = detectDocument([{ text: normalizeText(text) }]).pages[0]!;
    const masked = page.spans.map(({ start, end }) => page.text.slice(start, end).toLowerCase());
    expect(masked.filter((value) => value === 'ma̱vale')).toHaveLength(4);
  });

  test('a batch never reaches the model longer than it can read', async () => {
    const seen: number[] = [];
    const classify = async (text: string) => (seen.push(text.split(' ').length * 10), []);
    const words = Array.from({ length: 140 }, (_, i) => `w${i}`).join(' ');
    await detectNamesWith(classify, 0.8, (text) => text.split(' ').length * 10)(words);
    expect(Math.max(...seen)).toBeLessThanOrEqual(510);
    expect(seen.reduce((sum, pieces) => sum + pieces / 10, 0)).toBe(140); // every word was read
  });

  test('a name after many long words is still found', async () => {
    const filler = Array.from({ length: 140 }, () => 'x'.repeat(32)).join(' ');
    const text = `${filler} written by Konrad Knudson`;
    const classify = async (piece: string) =>
      piece.split(' ').map((word) => ({ entity: ['Konrad', 'Knudson'].includes(word) ? 'B-PER' : 'O', score: 0.99, word }));
    const names = (await detectNamesWith(classify, 0.8)(text)).map(({ start, end }) => text.slice(start, end));
    expect(names).toEqual(['Konrad Knudson']);
  });

  test('at most two detections run at once, the rest wait their turn', async () => {
    let running = 0;
    let most = 0;
    const slow: DetectNames = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      return [];
    };
    const limited = limit(slow, 2);
    await Promise.all(Array.from({ length: 6 }, () => limited('x')));
    expect(most).toBe(2);
  });

  test('two-letter names are still looked for elsewhere; initials are not', () => {
    expect(isSearchableName('Bo Li')).toBe(true);
    expect(isSearchableName('R.E')).toBe(false);
  });
});
