import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, expect, test } from 'vitest';
import { detectDocument, normalizeText } from '../../src/privacy/detector.ts';
import { pseudonymize, type Excerpt } from '../../src/privacy/pseudonymizer.ts';
import { search } from '../../src/search/bm25.ts';
import { createDocumentStore } from '../../src/store/documents.ts';

const REV = { role: 'reviewer' } as const;
const OP = { role: 'operator' } as const;

const load = (...texts: string[]) => detectDocument(texts.map((text) => ({ text: normalizeText(text) })));
const whole = (page: Excerpt['page']): Excerpt => ({ page, start: 0, end: page.text.length });
/** One document whose pages are all sent. `extra` are values of other permitted documents. */
const run = (question: string, texts: string[], names: string[] = [], identifiers: string[] = []) => {
  const { pages, values } = load(...texts);
  return pseudonymize(question, pages.map(whole), [values, { names, identifiers }]);
};

describe('masking', () => {
  test('the fixtures', () => {
    const pages = ['delivery-note', 'review-note'].flatMap((name) =>
      (JSON.parse(readFileSync(new URL(`../fixtures/${name}.pages.json`, import.meta.url), 'utf8')) as { text: string }[]).map(({ text }) => text),
    );
    const result = run('Did Mara Vale (582931) approve EUR 480?', pages);
    const sent = [result.question, ...result.excerpts].join('\n');

    expect(sent).not.toMatch(/mara|vale|582931|480/i);
    expect(sent).toContain('Delivery approver: [name-1].\nEmployee reference: [number-1].\nCartons received: 18.\n[name-1] confirmed');
    expect(sent).toContain('2 business days');
    expect(sent).toContain('Internal handling cost: [amount-1].');
    expect(result.question).toBe('Did [name-1] ([number-1]) approve [amount-1]?');
    expect(result.counts).toEqual({ name: 1, number: 1, amount: 1, email: 0 });
  });

  test.each(['Did Vale approve it?', 'did mara vale approve it?', 'Did Mara\nVale approve it?', 'Did MaraVale approve it?', 'Did Ma\u200Bra Vale approve it?'])(
    '%j uses the placeholder of the known name',
    (question) => {
      const { question: masked } = run(question, ['Approver: Jan Stone'], ['Mara Vale']);
      expect(masked).toMatch(/^[Dd]id \[name-2\] approve it\?$/);
    },
  );

  test.each(['did vale approve it?', 'Did Al approve it?'])('%j: part is lowercase or short', (question) => {
    expect(run(question, [], ['Al Vale']).question).toBe(question);
  });

  test('a joined name in a document is masked when another document has it with a space', () => {
    expect(run('q', ['Then Mara\u200BVale left. Mara Vale too.'], ['Mara Vale']).excerpts).toEqual([
      'Then [name-1] left. [name-1] too.',
    ]);
  });

  test('a name only in the question is masked in excerpts, but not its parts', () => {
    const result = run('Did Mara Vale approve it?', ['mara\nvale and Vale']);
    expect(result.excerpts).toEqual(['[name-1] and Vale']);
    expect(result.question).toBe('Did [name-1] approve it?');
  });

  test('a labelled identifier in the question is masked in excerpts', () => {
    expect(run('What is ref AB-12?', ['Box AB-12']).excerpts).toEqual(['Box [number-1]']);
  });

  test('an identifier of another permitted document', () => {
    expect(run('Where is AB-12?', ['Box AB-12'], [], ['AB-12'])).toMatchObject({
      question: 'Where is [number-1]?',
      excerpts: ['Box [number-1]'],
    });
  });

  test('a name part shared by two names gets its own placeholder', () => {
    const result = run('Did Vale or Mara sign?', ['Approver: Mara Vale\nContact: Jan Vale']);
    expect(result.question).toBe('Did [name-3] or [name-1] sign?');
    expect(result.restore('[name-3]', REV)).toBe('Vale');
  });

  test('a part seen before the full name of its document restores to the full name', () => {
    const result = run('q', ['Vale left', 'mara vale'], ['Mara Vale']);
    expect(result.excerpts).toEqual(['[name-1] left', '[name-1]']);
    expect(result.restore('[name-1]', REV)).toBe('Mara Vale');
  });

  test('a part is linked when the full name is on a page that is not sent', () => {
    const { pages, values } = load('Vale left', 'Approver: Mara Vale');
    const result = pseudonymize('q', [whole(pages[0]!)], [values]);
    expect(result.restore(result.excerpts[0]!, REV)).toBe('Mara Vale left');
  });

  test('a part is not linked to a name of another document, but still masked', () => {
    const a = load('Approver: Mara Vale');
    const b = load('Vale and VALE left');
    const c = load('Then Vale');
    const result = pseudonymize(
      'Did Vale sign?',
      [a, b, c].map(({ pages }) => whole(pages[0]!)),
      [a, b, c].map(({ values }) => values),
    );
    expect(result.excerpts).toEqual(['Approver: [name-1]', '[name-2] and [name-3] left', 'Then [name-2]']);
    expect(result.question).toBe('Did [name-1] sign?');
    expect(result.restore('[name-2]', REV)).toBe('Vale');
  });

  test('a part of two names is linked to the only one in its document', () => {
    const a = load('Approver: Mara Vale. Vale left');
    const b = load('Approver: Jan Vale');
    const result = pseudonymize('Did Vale sign?', [whole(a.pages[0]!)], [a.values, b.values]);
    expect(result.excerpts).toEqual(['Approver: [name-1]. [name-1] left']);
    expect(result.question).toBe('Did [name-2] sign?');
  });

  test('names with particles in the question', () => {
    const result = run('Did Jan de Vries approve it?', ['jan de vries left']);
    expect(result).toMatchObject({ question: 'Did [name-1] approve it?', excerpts: ['[name-1] left'] });
    expect(run('Did Mara Vale de Groot sign?', ['Approver: Mara Vale']).question).toBe('Did [name-1] [name-2] sign?');
  });

  test('excerpts are numbered in rank order, before the question', () => {
    const result = run('Is it EUR 1, EUR 480 or EUR 2?', ['costs EUR 5', 'costs EUR 480']);
    expect(result.excerpts).toEqual(['costs [amount-1]', 'costs [amount-2]']);
    expect(result.question).toBe('Is it [amount-3], [amount-2] or [amount-4]?');
  });

  test('whitespace does not matter, other types and emails have their own numbers', () => {
    expect(run('q', ['EUR 480, EUR\n480, a@b.cz, 582931']).excerpts).toEqual([
      '[amount-1], [amount-1], [email-1], [number-1]',
    ]);
  });

  test('spaced and compact spellings of an IBAN share a placeholder', () => {
    const texts = ['GB29 NWBK 6016 1331 9268 19, gb29nwbk60161331926819'];
    expect(run('q', texts).excerpts).toEqual(['[number-1], [number-1]']);
    // not a valid checksum, but labelled
    expect(run('q', ['IBAN: XX29 NWBK 6016 1331 9268 18\nthen xx29nwbk60161331926818']).excerpts).toEqual([
      'IBAN: [number-1]\nthen [number-1]',
    ]);
  });

  test.each([
    ['Is Employee Mara Vale the approver?', 'Is Employee [name-1] the approver?'],
    ['Will Mara Vale sign?', 'Will [name-1] sign?'],
    ['Did Dr Mara Vale sign?', 'Did Dr [name-1] sign?'],
    ['Did Mara Vale Stone sign?', 'Did [name-1] [name-2] sign?'],
    ['Did Jan Mara Vale sign?', 'Did [name-2] [name-1] sign?'],
    ['Did Mara Vale-Stone sign?', 'Did [name-2] sign?'],
    ['Did Mara Stone sign?', 'Did [name-2] sign?'],
  ])('a known name inside a capitalized sequence: %s', (question, expected) => {
    const result = run(question, ['Approver: Mara Vale']);
    expect(result).toMatchObject({ question: expected, excerpts: ['Approver: [name-1]'] });
  });

  test('a longer name in the question is fully masked in excerpts', () => {
    const result = run('Did Mara Vale Stone sign?', ['Mara Vale Stone'], ['Mara Vale']);
    expect(result.excerpts[0]).not.toMatch(/Mara|Vale|Stone/);
  });

  test('no excerpts', () => {
    expect(run('What is EUR 480.', []).question).toBe('What is [amount-1].');
  });
});

describe('chunk boundaries', () => {
  const split = (text: string, at: number, names: string[] = []) => {
    const { pages, values } = load(text);
    const page = pages[0]!;
    return pseudonymize('q', [{ page, start: 0, end: at }, { page, start: at + 1, end: text.length }], [values, { names, identifiers: [] }]);
  };

  test('EUR | 480', () => {
    const result = split('Cost: EUR 480.', 9);
    expect(result.excerpts).toEqual(['Cost: [amount-1]', '[amount-1].']);
    expect(result.restore('[amount-1]', REV)).toBe('EUR 480');
  });

  test('Mara | Vale, labelled', () => {
    expect(split('Approver: Mara Vale.', 14).excerpts).toEqual(['Approver: [name-1]', '[name-1].']);
  });

  test('Mara | Vale, known from elsewhere', () => {
    expect(split('Then mara vale left', 9, ['Mara Vale']).excerpts).toEqual(['Then [name-1]', '[name-1] left']);
  });

  test('a label outside the chunk', () => {
    expect(split('Ref: AB-12', 4).excerpts).toEqual(['Ref:', '[number-1]']);
  });
});

test('a name in a forbidden document has no effect', () => {
  const store = createDocumentStore();
  const op = { userId: 'op-101', role: 'operator' } as const;
  store.add({ visibility: 'reviewer', allowedUserIds: [], uploadedBy: 'r' }, [{ pageNumber: 1, text: 'Approver: Mara Vale', source: 'text' }]);
  store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'r' }, [{ pageNumber: 1, text: 'mara vale left', source: 'text' }]);
  const masked = (user: typeof op | { userId: string; role: 'reviewer' }) => {
    const documents = store.listAccessible(user);
    const page = documents.at(-1)!.pages[0]!;
    return pseudonymize('did mara vale leave', [whole(page)], documents.map((doc) => doc.protectedValues));
  };
  expect(masked(op)).toMatchObject({ question: 'did mara vale leave', excerpts: ['mara vale left'] });
  expect(masked({ userId: 'rev-201', role: 'reviewer' }).excerpts).toEqual(['[name-1] left']); // the setup can fail
});

describe('restore', () => {
  const result = run('q', ['Approver: Mara Vale, EUR 480']);

  test('reviewer', () => {
    expect(result.restore('[name-1], [name-9], [amount-1], [name-1]', REV)).toBe('Mara Vale, [name-9], EUR 480, Mara Vale');
  });

  test('operator', () => {
    expect(result.restore('[name-1] [amount-1]', OP)).toBe('[name-1] [amount-1]');
  });

  test('a restored value is not expanded again, and $ has no special meaning', () => {
    const page = {
      text: 'X [amount-1] $& EUR 480',
      document: { names: [], texts: [], unprotected: [] },
      spans: [{ start: 0, end: 15, type: 'name' }, { start: 16, end: 23, type: 'amount' }],
    } as const;
    const masked = pseudonymize('q', [whole(page)], []);
    expect(masked.restore('[name-1]', REV)).toBe('X [amount-1] $&');
  });

  test('a placeholder typed into a page or a question is not restored', () => {
    const typed = run('Is [amount-1] right?', ['[amount-1] then EUR 480']);
    expect(typed.excerpts).toEqual(['(amount-1) then [amount-1]']);
    expect(typed.question).toBe('Is (amount-1) right?');
    expect(typed.restore(typed.excerpts[0]!, REV)).toBe('(amount-1) then EUR 480');
  });

  test('originals are not visible on the result', () => {
    const shown = JSON.stringify(result) + inspect(result, { depth: null, showHidden: true });
    expect(shown).not.toMatch(/Mara|480/);
  });
});

describe('quote', () => {
  const result = run('q', ['Approver:  Mara Vale.\nRef 582931, cost EUR 480 (net).']);

  test.each<[string, string, string, string[]]>([
    ['Approver: [name-1].', 'Approver:  Mara Vale.', 'Approver:  [name-1].', ['[name-1]']],
    [' Approver:\n[name-1].  Ref\t[number-1] ', 'Approver:  Mara Vale.\nRef 582931', 'Approver:  [name-1].\nRef [number-1]', ['[name-1]', '[number-1]']],
    ['Ref [number-1], cost [amount-1] (net)', 'Ref 582931, cost EUR 480 (net)', 'Ref [number-1], cost [amount-1] (net)', ['[number-1]', '[amount-1]']],
    ['cost', 'cost', 'cost', []],
    ['me-1]. Ref [num', 'Mara Vale.\nRef 582931', '[name-1].\nRef [number-1]', ['[name-1]', '[number-1]']],
    ['name', 'Mara Vale', '[name-1]', ['[name-1]']],
    ['Ref ', 'Ref', 'Ref', []],
  ])('%j', (quoted, reviewer, operator, restored) => {
    expect(result.quote(0, quoted, REV)).toEqual({ text: reviewer, restored });
    expect(result.quote(0, quoted, OP)).toEqual({ text: operator, restored: [] });
  });

  test.each(['', ' \n', 'Mara Vale', '582931', '[name-2]', 'approver:', '.*', 'Approver:[name-1]'])('%j is not in the excerpt', (quoted) => {
    expect(result.quote(0, quoted, REV)).toBeUndefined();
  });

  test.each([1, -1, 0.5, NaN])('no excerpt %s', (index) => {
    expect(result.quote(index, 'cost', REV)).toBeUndefined();
  });

  test('an unknown role gets the masked text', () => {
    const role = 'admin' as string as 'operator';
    expect(result.quote(0, 'Ref [number-1]', { role })).toEqual({ text: 'Ref [number-1]', restored: [] });
  });

  test('the original does not go beyond the chunk', () => {
    const { pages, values } = load('Approver: Mara Vale. Then EUR 480');
    const cut = pseudonymize('q', [{ page: pages[0]!, start: 15, end: 29 }], [values]);
    expect(cut.excerpts).toEqual(['[name-1]. Then [amount-1]']);
    expect(cut.quote(0, '[name-1]. Then [amount-1]', REV)?.text).toBe('Vale. Then EUR');
    expect(cut.quote(0, 'Then', REV)?.text).toBe('Then');
  });

  test('a name part in another document is quoted as written', () => {
    const store = createDocumentStore();
    const reviewer = { userId: 'rev-201', role: 'reviewer' } as const;
    const operator = { userId: 'op-101', role: 'operator' } as const;
    const add = (text: string) =>
      store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'r' }, [{ pageNumber: 1, text, source: 'text' }]).documentId;
    add('Delivery approver: Mara Vale.');
    const b = add('Vale');
    const c = add('The delivery came to Vale.');
    for (const user of [reviewer, operator]) {
      const documents = store.listAccessible(user);
      const hits = search('Vale delivery name', documents, reviewer); // an operator's finds no names
      const excerpts = hits.map(({ chunk }) => {
        const page = documents.find((doc) => doc.documentId === chunk.documentId)!.pages[chunk.page - 1]!;
        return { page, start: chunk.start, end: chunk.end };
      });
      const masked = pseudonymize('Vale delivery name', excerpts, documents.map((doc) => doc.protectedValues));
      expect(hits).toHaveLength(3);
      for (const id of [b, c]) {
        const index = hits.findIndex(({ chunk }) => chunk.documentId === id);
        const placeholder = /\[name-\d\]/.exec(masked.excerpts[index]!)![0];
        expect(masked.quote(index, placeholder, user)?.text).toBe(user === reviewer ? 'Vale' : placeholder);
      }
    }
  });
});

test('sourceOf: a cited excerpt, then any excerpt, then the question', () => {
  const result = run('Is EUR 480 from EUR 7?', ['none', 'EUR 480', 'EUR 480']);
  expect(result.sourceOf('[amount-1]', [0, 2, 1])).toBe(2);
  expect(result.sourceOf('[amount-1]', [0])).toBe(1);
  expect(result.sourceOf('[amount-2]', [0, 1, 2])).toBe('question');
  expect(result.sourceOf('[amount-9]', [0])).toBeUndefined();
});

test('a quote longer than its excerpt is refused, not thrown as an error', () => {
  const page = detectDocument([{ text: 'Mara Vale' }]).pages[0]!;
  const result = pseudonymize('', [{ page, start: 0, end: 9 }], []);
  expect(result.quote(0, 'word '.repeat(50_000), { role: 'reviewer' })).toBeUndefined();
});

describe('ordinary words (D14)', () => {
  const ask = (question: string, ...texts: string[]) => {
    const documents = texts.map((text) => load(text));
    return pseudonymize(question, documents.map(({ pages }) => whole(pages[0]!)), documents.map(({ values }) => values));
  };

  test('only the document that uses the word in lowercase shows it', () => {
    const { excerpts } = ask('q', 'by G. L. Vale', 'Vale left the vale', 'Vale left');
    expect(excerpts.slice(1)).toEqual(['Vale left the vale', '[name-2] left']);
  });

  test('a lowercase full name that only another document has identified is no evidence', () => {
    expect(ask('q', 'by G. L. Vale', 'Vale left. g. l. vale').excerpts[1]).toBe('[name-1] left. [name-1]');
  });

  test('in a question it is readable only if it is an ordinary word in every document with such a name', () => {
    expect(ask('Did Vale leave?', 'by G. L. Vale in the vale').question).toBe('Did Vale leave?');
    expect(ask('Did Vale leave?', 'by G. L. Vale in the vale', 'by T. Vale').question).toMatch(/^Did \[name-\d\] leave\?$/);
    expect(ask('Did Mara Vale leave?', 'Approver: Mara Vale in the vale').question).toBe('Did [name-1] leave?');
    expect(ask('Did Vale leave?', 'Approver: Mara Vale in the vale').question).toBe('Did [name-1] leave?');
  });
});
