import { describe, expect, test } from 'vitest';
import { countGuesses, digitWords } from '../../src/privacy/guessCap.ts';

const count = countGuesses;

describe('refused (more than 5)', () => {
  test.each([
    'Smith, Novak, Vale, Jones, Brown, mara vale, jan stone, eva brown, AB-11, AB-12, AB-13',
    'Smith. Novak. Vale. Jones. Brown. Stone.',
    'Did Smith or Novak or Vale or Jones or Brown or Stone sign?',
    `Which of ${Array.from({ length: 21 }, (_, i) => `N${'abcdefghijklmnopqrstu'[i]}`).join(' ')} signed?`,
    `Is it ${Array.from({ length: 24 }, () => 'Vale').join('-')}?`,
    'Is it 582931, 582932, 582933, 582934, 582935 or 582936?',
    'Is it 1799, 2101, 4801, 4802, 4803 or 4804?',
    'Is it EUR 1, EUR 2, EUR 3, EUR 4, EUR 5 or EUR 6?',
    'Is it EUR 480, EUR 48.0, EUR 4.80, USD 480, 480 CZK or $480?',
    'a@b.cz, b@b.cz, c@b.cz, d@b.cz, e@b.cz, f@b.cz',
    'Smith, 4801, EUR 480, a@b.cz, AB-12, ref x1',
    'Smi​th.\u0085Novak,Vale/Jones_Brown，Stone',
  ])('%s', (question) => {
    expect(count(question)).toBeGreaterThan(5);
  });
});

test.each([
  ['Which report covers 1894–1898?', 0],
  ['How many cartons were received, 18 or 180?', 0],
  ['What did the United States Department of Agriculture report in 1894?', 2],
  ['did mara vale approve it?', 0], // depends on the question alone, known or not
  ['Did Vale approve it?', 1],
  ['did vale approve ab-11?', 0], // not masked either
  ['did vale approve AB-12?', 1],
  ['What is ref X1?', 1], // masked
  ['Vale, Vale, VALE and vale', 1],
  ['Mara Vale, Mara\nVale', 1],
  ['EUR 480 or EUR  480', 1],
  ['Did Smith Novak Jones Brown sign?', 1],
  ['Did Smith Novak Jones Brown Stone sign?', 2],
  ["Did O'Neil sign? What about Smith-Jones?", 2],
  ['Jan van der Berg', 1],
  ['The end. Is it? Cartons', 2],
  ['', 0],
])('%j → %i', (question, expected) => {
  expect(count(question)).toBe(expected);
});

test('a question of the maximum length is fast', () => {
  for (const piece of ['. ', 'A ', 'A. ', '1234 ', "A'", 'Mara ', 'a@b.cz ']) {
    const startedAt = performance.now();
    count(piece.repeat(2000).slice(0, 2000));
    expect(performance.now() - startedAt).toBeLessThan(2000);
  }
});

test('words with digits are guess-like, years are not', () => {
  const text = 'Was AB-11, xk12 or 582931 used in 1894-1898 and 1897?';
  expect(digitWords(text).map(({ start, end }) => text.slice(start, end))).toEqual(['AB-11', 'xk12', '582931']);
});

test.each([
  ['ab/11', 'ab/11'], ['x.12.q', 'x.12.q'], ['a_77', 'a_77'], ['905 123 456', '905 123 456'],
  ['12 34', '12 34'], ['PO 7781', 'PO 7781'], ['po 7781', 'po 7781'], ['(202) 447-3224', '202) 447-3224'],
])('a code written as %j is one guess-like span', (code, covered) => {
  const text = `Was ${code} used?`;
  expect(digitWords(text).map(({ start, end }) => text.slice(start, end))).toEqual([covered]);
});
