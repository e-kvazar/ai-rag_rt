import { STOPWORDS } from '../search/bm25.ts';

export type ProtectedType = 'name' | 'number' | 'amount' | 'email';

export interface Span {
  /** Offsets into the normalized text. */
  readonly start: number;
  readonly end: number;
  readonly type: ProtectedType;
}

/** Values to look for beyond the places where a rule found them. */
export interface ProtectedValues {
  readonly names: readonly string[];
  readonly identifiers: readonly string[];
  /** The words that the document also uses in lowercase: a surname among them is an ordinary word. */
  readonly commonWords?: ReadonlySet<string>;
}

export interface Detection extends ProtectedValues {
  readonly spans: readonly Span[];
}

/** Every offset is computed on the output of this function, never on its input. */
export function normalizeText(text: string): string {
  return (
    text
      .replace(/\u0085/g, '\n')
      .replace(/(?<=\p{Nd})(?:\p{DI}|[^\P{Cc}\s])+(?=\p{Nd})/gu, '')
      .replace(/[^\P{Cc}\s]/gu, ' ')
      // Invisible characters: removed, except where that would glue a long number to a word.
      .replace(/(?<=\p{Nd}{5})\p{DI}+(?=\p{L})|(?<=[\p{L}\p{M}])(?<!\p{DI})\p{DI}+(?=\p{Nd}{5})/gu, ' ')
      .replace(/\p{DI}/gu, '')
      .replace(/[‘’‚‛ʼ′´`｀]/g, "'")
      .replace(/[“”„‟″«»]/g, '"')
      // Not numbers and symbols: NFKC would turn 40½ into 401⁄2 and №5 into No5. And in bounded
      // pieces: normalizing a long run of combining marks takes quadratic time.
      .replace(/[^\p{M}\p{No}\p{So}\p{Sc}]{0,1000}\p{M}{0,64}/gu, (piece) => piece.normalize('NFKC'))
      .replace(/[\p{Pd}−⁃]/gu, '-')
      // Text that looks like a placeholder must not be restored as one.
      .replace(/\[((?:name|number|amount|email)-\d+)\]/gi, '($1)')
  );
}

// Regex building blocks. Every repetition that could be rescanned is bounded, which keeps
// matching linear. \b is ASCII-only, hence the explicit word boundaries.
const HS = '[^\\S\\r\\n]'; // whitespace within a line
const WORD_START = '(?<![\\p{L}\\p{M}\\p{Nd}])';
const WORD_END = '(?![\\p{L}\\p{M}\\p{Nd}])';
/** A capitalized word, also O'Neil and Smith-Jones, without a possessive 's. */
const CAPITALIZED = `\\p{Lu}[\\p{L}\\p{M}]{0,40}(?:['-](?![sS]${WORD_END})\\p{L}[\\p{L}\\p{M}]{0,40}){0,3}`;

const PARTICLE = 'van|de|von|der|da';
/** Lowercase particles, each followed by whitespace. */
const PARTICLES = `(?:(?:${PARTICLE})\\s{1,10}){0,3}`;
const IS_PARTICLE = new RegExp(`^(?:${PARTICLE})$`, 'i');

/** Two names in one word: MaraVale. */
const JOINED_NAME = `\\p{Lu}[\\p{Ll}\\p{M}]{1,40}\\p{Lu}[\\p{L}\\p{M}]{1,40}${WORD_END}`;

const EMAIL =
  /(?<![\p{L}\p{M}\p{N}._%+'-])[\p{L}\p{M}\p{N}._%+'-]+@[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)+/gu;

const DIGIT_RUN = new RegExp(`${WORD_START}\\p{Nd}{5,}${WORD_END}`, 'gu');
/** A year or a range of years. */
export const YEAR = /^(?:1[89]\d\d|20\d\d|2100)(?:-(?:1[89]\d\d|20\d\d|2100))?$/;

const CODES = 'EUR|USD|CZK|GBP|PLN|HUF|CHF|SEK|NOK|DKK|RON|JPY|CNY|CAD|AUD|NZD|Kč|euros?';
const code = (codes: string) => `(?<![\\p{L}\\p{M}])(?:${codes})(?![\\p{L}\\p{M}])`;
const CURRENCY_BEFORE = `(?:\\p{Sc}|${code(CODES)})`;
// Not "pounds" (a weight) or "cent" ("per cent").
const CURRENCY_AFTER = `(?:U\\.?${HS}?S\\.?${HS}{0,3})?(?:\\p{Sc}|(?:${CODES}|dollars?|cents)(?![\\p{L}\\p{M}]))`;
const NUMBER = `\\p{Nd}{1,30}(?:[.,']\\p{Nd}{1,30}|${HS}\\p{Nd}{3}(?!\\p{Nd})){0,8}[¼-¾⅐-⅞]?`;
const QUANTITY =
  `${NUMBER}(?:${HS}?-${HS}?\\p{Sc}?${NUMBER})?` +
  `(?:${HS}?(?:k|mn?|bn|thousand|million|billion)${WORD_END})?`;
const AMOUNTS = [
  // EUR 480. A line break is allowed unless the currency belongs to a number before it.
  `${CURRENCY_BEFORE}(?:${HS}|[:=~()+-]){0,6}[.,]?${QUANTITY}`,
  `(?<!\\p{Nd}${HS}{0,5})${CURRENCY_BEFORE}\\s{1,6}${QUANTITY}`,
  // 480 EUR. In "1894 $530" the symbol belongs to the number after it.
  `(?<!\\p{Nd})${QUANTITY}(?:,-)?(?:${HS}{1,5}(?!(?:US)?\\p{Sc}[.,]?\\p{Nd}))?${CURRENCY_AFTER}`,
  `(?<!\\p{Nd})${QUANTITY}\\s{1,5}${CURRENCY_AFTER}(?!\\s{0,5}\\p{Nd})`,
].map((source) => new RegExp(source, 'giu'));

// Labels ignore case but names must not, so the text after a label is matched separately.
const NAME_LABEL = new RegExp(
  `${WORD_START}(?:approvers?|by|signed|names?|employees?|contacts?)${WORD_END}`,
  'giu',
);
const TITLES = ['Dr', 'Mr', 'Mrs', 'Ms', 'Miss', 'Prof', 'Doc', 'Ing', 'Mgr', 'Bc', 'MUDr', 'JUDr', 'PhDr', 'RNDr']
  .flatMap((title) => [title, title.toLowerCase(), title.toUpperCase()])
  .join('|');
// Two to four capitalized words, particles not counted.
const NAME_PARTICLES = PARTICLES.replace('\\s', HS);
const AND = `(?:and|And|AND)${WORD_END}`;
const NAME_WORD = `(?!${AND})${CAPITALIZED}`;
const NAME =
  `(?:(?:${TITLES})(?:\\.${HS}{0,10}|${HS}{1,10})){0,3}` +
  `(${NAME_PARTICLES}(?:(?:\\p{Lu}[.,]${HS}{0,10}|${NAME_WORD}${HS}{1,10})${NAME_PARTICLES}){1,3}` +
  `${NAME_WORD}${WORD_END}|${JOINED_NAME})`;
/** A list item of one word is not masked, but must not hide the names after it: Mara, Jan Vale. */
const SINGLE_WORD = `(${NAME_WORD})${WORD_END}(?=${HS}{0,10}(?:[,&]|${AND}))`;
// A name may sit below its label (OCR separates blocks with blank lines) only if the label ends with a colon.
const LABEL_GAP = `^(?:${HS}{0,40}(?::${HS}{0,40}(?:\\r?\\n${HS}{0,10}){0,3}|-|${HS}(?:is|was)${WORD_END}))?${HS}{0,40}`;
const LIST_GAP = `^${HS}{0,10}(?:,${HS}{0,10}(?:${AND}|&)?|${AND}|&)${HS}{0,10}(?:\\r?\\n${HS}{0,10})?`;
const FIRST_ITEM = { name: new RegExp(LABEL_GAP + NAME, 'u'), single: new RegExp(LABEL_GAP + SINGLE_WORD, 'u') };
const NEXT_ITEM = { name: new RegExp(LIST_GAP + NAME, 'u'), single: new RegExp(LIST_GAP + SINGLE_WORD, 'u') };
const IS_JOINED_NAME = new RegExp(`^${JOINED_NAME}`, 'u');
/** G. L. Rygg, E. M, Harvey (an OCR error), John B. Smith. */
const NAME_WITH_INITIALS = new RegExp(
  `${WORD_START}(?:${CAPITALIZED}${HS}{1,3})?\\p{Lu}\\.(?:${HS}{0,3}\\p{Lu}[.,]){0,2}` +
    `${HS}{0,3}${NAME_PARTICLES}(?=\\p{Lu}[\\p{L}\\p{M}])${CAPITALIZED}${WORD_END}`,
  'gu',
);
/** Looks like initials and a surname, but never is. */
const US_AGENCY = /^(?:the\s+)?U\.\s?S\.\s*(?:department|dept|government|agriculture)$/iu;
/** Where a name ends when the next label follows on the same line. */
const LABEL_WORD = new RegExp(
  `${WORD_START}(?:approvers?|approved|by|signed|names?|employees?|contacts?|prepared|reviewed|` +
    `reference|ref|id|number|account|iban|phone|telephone|tel)${WORD_END}`,
  'iu',
);

const NOT_A_NAME = new RegExp(`^(?:${TITLES})$|^${LABEL_WORD.source}$`, 'iu');

/** Common first words of a question, which are not names. */
export const OPENERS =
  'who|what|when|where|why|how|which|whose|whom|did|does|do|is|are|was|were|has|have|had|can|could|should|would';
const LEADING_OPENERS = new RegExp(`^(?:(?:${OPENERS})\\s+)+`, 'iu');
const LEADING_NON_NAME = new RegExp(`^(?:${OPENERS}|${TITLES}|approver|approved|by|signed|names?|employee|contact)\\s+`, 'iu');
const CAPITALIZED_SEQUENCE = new RegExp(
  `${WORD_START}${CAPITALIZED}(?:\\s{1,10}${PARTICLES}${CAPITALIZED})+${WORD_END}`,
  'gu',
);
const SENTENCE_START = /(?:^|[.?!:])[^\p{L}\p{Nd}]*$/u;

const ID_PUNCTUATION = `(?:${HS}|[#()+=-]){0,40}`;
const AFTER_ID_LABEL = new RegExp(
  `^(?:${HS}{0,3}(?:no|nr|num|number|code)${WORD_END}\\.?)?(?:${HS}{1,3}(?:is|was)${WORD_END})?` +
    `${ID_PUNCTUATION}(?::${HS}{0,40}(?:\\r?\\n${HS}{0,10}){0,3}${ID_PUNCTUATION})?`,
  'iu',
);
const ID_TOKEN =
  `(?:\\p{Lu}{1,4}${HS})?(?=[\\p{L}\\p{M}\\p{Nd}_/.-]{0,64}\\p{Nd})` +
  `[\\p{L}\\p{Nd}](?:[\\p{L}\\p{M}\\p{Nd}_/.-]*[\\p{L}\\p{Nd}])?`;
// [label, value]: IBANs, phones and accounts are often written in spaced groups.
const ID_RULES = (
  [
    ['references?|refs?|ids?|employee\\s{1,5}(?:no|nr|number)', ID_TOKEN],
    ['accounts?|(?:tele)?phones?|tel|mobile', `${ID_TOKEN}(?:(?:[-/.]|[ ()]{1,3})\\p{Nd}{2,}${WORD_END}){0,9}`],
    ['iban', `${ID_TOKEN}(?:${HS}[A-Z\\p{Nd}]{1,4}${WORD_END}){0,9}`],
  ] as const
).map(([label, value]) => ({
  label: new RegExp(`${WORD_START}(?:${label})(?:(?<=refs?|tel|no|nr)\\.|${WORD_END})`, 'giu'),
  value: new RegExp(`^${value}`, 'u'),
}));

// Groups of four, or no spaces. Case-insensitive, so the last groups may be ordinary words.
const IBAN = `[A-Z]{2}\\d{2}(?:${HS}{0,3}[A-Z\\d]{4}){2,7}(?:${HS}{0,3}[A-Z\\d]{1,4})?${WORD_END}`;
const IBAN_AT_START = new RegExp(`^${IBAN}`, 'iu');
/** A lookahead, so that a false start does not consume the beginning of a real one. */
const IBAN_ANYWHERE = new RegExp(`${WORD_START}(?=(${IBAN}))`, 'giu');
const IBAN_LABEL = new RegExp(`${WORD_START}(?:accounts?|iban)${WORD_END}`, 'giu');
const IBAN_SHAPE = /^[A-Z]{2}\d{2}[A-Z\d]{11,30}$/i;

/** The longest run of whole groups that has IBAN length and a correct checksum. */
function validIban(candidate: string): string | undefined {
  for (let iban = candidate; iban !== ''; iban = iban.replace(/(?:^|\s+)\S+$/, '')) {
    const compact = iban.replace(/\s/g, '').toUpperCase();
    if (IBAN_SHAPE.test(compact) && mod97(compact.slice(4) + compact.slice(0, 4)) === 1) return iban;
  }
  return undefined;
}

function mod97(iban: string): number {
  return [...iban].reduce((rest, char) => {
    const value = parseInt(char, 36);
    return (rest * (value > 9 ? 100 : 10) + value) % 97;
  }, 0);
}

/** Longer than any name rule or a plausible identifier can match. */
const LOOKAHEAD = 400;

/** The rules that need no knowledge of other text (SPEC §6). `text` must be normalized. */
export function detectText(text: string): Detection {
  const spans: Span[] = [];
  const names: string[] = [];
  const identifiers: string[] = [];
  const add = (type: ProtectedType, start: number, value: string) => {
    spans.push({ start, end: start + value.length, type });
  };
  const addName = (start: number, value: string) => {
    add('name', start, value);
    names.push(value);
  };

  for (const rule of AMOUNTS) for (const m of text.matchAll(rule)) add('amount', m.index, m[0]);
  for (const m of text.matchAll(EMAIL)) {
    const email = m[0].replace(/^'+/, ''); // an opening quote
    add('email', m.index + m[0].length - email.length, email);
  }
  for (const m of text.matchAll(DIGIT_RUN)) add('number', m.index, m[0]);

  for (const { label, value } of ID_RULES) {
    for (const m of text.matchAll(label)) {
      const labelEnd = m.index + m[0].length;
      const rest = text.slice(labelEnd, labelEnd + LOOKAHEAD);
      const gap = AFTER_ID_LABEL.exec(rest)?.[0] ?? '';
      const found = value.exec(rest.slice(gap.length))?.[0];
      if (found === undefined) continue;
      add('number', labelEnd + gap.length, found);
      if (found.length >= 4 && !YEAR.test(found)) identifiers.push(found);
    }
  }

  for (const m of text.matchAll(IBAN_ANYWHERE)) {
    const iban = validIban(m[1] ?? '');
    if (iban !== undefined) add('number', m.index, iban);
  }
  for (const m of text.matchAll(IBAN_LABEL)) {
    const labelEnd = m.index + m[0].length;
    const rest = text.slice(labelEnd, labelEnd + LOOKAHEAD);
    const gap = AFTER_ID_LABEL.exec(rest)?.[0] ?? '';
    const candidate = IBAN_AT_START.exec(rest.slice(gap.length))?.[0];
    if (candidate === undefined) continue;
    // After a label a wrong checksum is masked too, up to the last group with a digit.
    const iban = validIban(candidate) ?? candidate.replace(/(?:\s+\p{L}+)+$/u, '');
    add('number', labelEnd + gap.length, iban);
    identifiers.push(iban);
  }

  for (const m of text.matchAll(NAME_LABEL)) {
    let position = m.index + m[0].length;
    // The name after the label, then the rest of a list. A label ends both, which also means
    // that no text is scanned for more than one label.
    for (let item = FIRST_ITEM; ; item = NEXT_ITEM) {
      const rest = text.slice(position, position + LOOKAHEAD);
      const found = item.name.exec(rest);
      if (found?.[1] === undefined) {
        const single = item.single.exec(rest);
        if (single?.[1] === undefined || LABEL_WORD.test(single[1])) break;
        position += single[0].length;
        continue;
      }
      const name = beforeLabel(found[1]);
      const isName = wordsOf(name).length > 1 || IS_JOINED_NAME.test(name);
      position += found[0].length;
      if (isName) {
        addName(position - found[1].length, name);
        names.push(...shorterNames(name));
      }
      if (name !== found[1]) break;
    }
  }
  for (const m of text.matchAll(NAME_WITH_INITIALS)) {
    if (US_AGENCY.test(m[0])) continue;
    const skipped = LEADING_NON_NAME.exec(m[0])?.[0].length ?? 0;
    addName(m.index + skipped, m[0].slice(skipped));
  }
  return { spans, names, identifiers };
}

/**
 * Question only: any capitalized sequence of 2+ words, without labels, titles and the `known`
 * names in it. A single word is returned only if it was left over from a sequence.
 */
export function detectQuestionNames(text: string, known: readonly Span[] = []): Span[] {
  return [...text.matchAll(CAPITALIZED_SEQUENCE)].flatMap((m) => {
    const openers = SENTENCE_START.test(text.slice(0, m.index)) ? LEADING_OPENERS.exec(m[0]) : null;
    const end = m.index + m[0].length;
    const start = m.index + (openers?.[0].length ?? 0);
    if (!/\s/.test(text.slice(start, end))) return [];

    const names: { start: number; end: number; type: 'name' }[] = [];
    let previousEnd: number | undefined; // of a word that the next one can continue
    for (const { 0: word, index } of text.slice(start, end).matchAll(/\S+/g)) {
      const wordStart = start + index;
      const wordEnd = wordStart + word.length;
      const skip = NOT_A_NAME.test(word) || known.some((span) => span.start <= wordStart && span.end >= wordEnd);
      const last = names.at(-1);
      if (!skip && last && previousEnd !== undefined) last.end = wordEnd;
      else if (!skip) names.push({ start: wordStart, end: wordEnd, type: 'name' });
      previousEnd = skip ? undefined : wordEnd;
    }
    return names.filter((name) => {
      const value = text.slice(name.start, name.end);
      return /\p{Lu}/u.test(value) && (/\s/.test(value) || !STOPWORDS.has(value.toLowerCase()));
    });
  });
}

export interface DetectedPage {
  readonly text: string;
  readonly spans: readonly Span[];
  /** The document the page belongs to, shared by all its pages. */
  readonly document: {
    readonly names: readonly string[];
    readonly texts: readonly string[];
    /** The texts without the values that were found in them. */
    readonly unprotected: readonly string[];
  };
}

/**
 * Whether a name found by the model is also looked for elsewhere. Initials alone ("R.E", "C.J",
 * from "Hardenburg, R.E.") would mask every "re" or "cj": they stay masked only where found.
 * "Bo Li" has words of two letters, so it is still looked for.
 */
export function isSearchableName(name: string): boolean {
  return (name.match(/\p{L}+/gu) ?? []).some((word) => word.length >= 2);
}

/**
 * Detects on whole pages, then finds every other occurrence of the document's own values.
 * `nerNames[i]` are the names a local model found in page i: they only add to the rules.
 */
export function detectDocument<P extends { readonly text: string }>(
  pages: readonly P[],
  nerNames: readonly (readonly Span[])[] = [],
): { pages: (P & DetectedPage)[]; values: ProtectedValues } {
  const found = pages.map(({ text }, i) => {
    const rules = detectText(text);
    const ner = nerNames[i] ?? [];
    return {
      ...rules,
      spans: [...rules.spans, ...ner],
      names: [...rules.names, ...ner.map(({ start, end }) => text.slice(start, end)).filter(isSearchableName)],
    };
  });
  const names = [...new Set(found.flatMap((page) => page.names))];
  const identifiers = [...new Set(found.flatMap((page) => page.identifiers))];
  const findFull = createMatcher({ names: [], identifiers }, names);
  const unprotected = pages.map(({ text }, i) =>
    withoutSpans(text, mergeSpans([...(found[i]?.spans ?? []), ...findFull(text)])),
  );
  const commonWords = lowercaseWords(unprotected);
  const values = { names, identifiers, commonWords };
  const findKnown = createMatcher(values);
  const document = { names, texts: pages.map((page) => page.text), unprotected };
  return {
    pages: pages.map((page, i) => ({
      ...page,
      spans: mergeSpans([...(found[i]?.spans ?? []), ...findKnown(page.text, commonWords)]),
      document,
    })),
    values,
  };
}

/**
 * Everything to mask in a page: what its own document's rules found, and the `known` values of
 * other documents. Used for both what the model reads and what an operator's search reads, so
 * that they never differ.
 */
export function createPageMatcher(
  known: ProtectedValues,
  fullNamesOnly: readonly string[] = [],
): (page: DetectedPage) => Span[] {
  const findKnown = createMatcher(known, fullNamesOnly);
  const findFullNames = createMatcher({ names: [], identifiers: [] }, [...known.names, ...fullNamesOnly]);
  const commonWords = new Map<DetectedPage['document'], ReadonlySet<string>>();
  const pageSpans = new Map<DetectedPage, Span[]>();

  return (page) => {
    let spans = pageSpans.get(page);
    if (!spans) {
      const { document } = page;
      let common = commonWords.get(document);
      if (!common) {
        // Again, as "mara vale" may be a name that only another document has identified.
        common = lowercaseWords(document.unprotected.map((text) => withoutSpans(text, mergeSpans(findFullNames(text)))));
        commonWords.set(document, common);
      }
      spans = mergeSpans([...page.spans, ...findKnown(page.text, common)]);
      pageSpans.set(page, spans);
    }
    return spans;
  };
}

function withoutSpans(text: string, spans: readonly Span[]): string {
  return replaceSpans(text, spans, 0, text.length, () => ' ');
}

function lowercaseWords(texts: readonly string[]): Set<string> {
  return new Set(texts.flatMap((text) => text.match(LOWERCASE_WORD) ?? []));
}

/** A trie over the letters and digits of the values, so a space inside a name is optional. */
interface Node {
  readonly next: Map<string, Node>;
  isName?: boolean;
  isNamePart?: boolean;
  /** Part of a name with several parts, such as Mara in Mara Vale. */
  isAlwaysMasked?: boolean;
  identifiers?: Set<string>;
}

/**
 * Finds every occurrence of known values, however many there are, in one pass over the text.
 * `fullNamesOnly` are names whose single words are not matched. Nor is a single word among the
 * `commonWords` of the document that the text is from.
 */
export function createMatcher(
  values: ProtectedValues,
  fullNamesOnly: readonly string[] = [],
): (text: string, commonWords?: ReadonlySet<string>) => Span[] {
  const root: Node = { next: new Map() };
  const nodeFor = (value: string): Node => {
    let node = root;
    for (const char of nameKey(value)) {
      let next = node.next.get(char);
      if (!next) node.next.set(char, (next = { next: new Map() }));
      node = next;
    }
    return node;
  };
  // A name of one word (only the local model finds those) is matched like a name part:
  // capitalized only, and not where the document uses it as an ordinary word (D14).
  for (const name of [...values.names, ...fullNamesOnly]) {
    if (wordsOf(name.replace(/(?<=[\p{Ll}\p{M}])(?=\p{Lu})/gu, ' ')).length > 1 || IS_JOINED_NAME.test(name)) {
      nodeFor(name).isName = true;
    }
  }
  for (const name of values.names) {
    // Words other than initials and particles: "Ed Brown" has two, "B. Oranges" one. With two,
    // "Brown, Ed" would show a full name if the document also had both in lowercase.
    const words = wordsOf(name.replace(/(?<=[\p{Ll}\p{M}])(?=\p{Lu})/gu, ' ')).filter((word) => word.length > 1 && !IS_PARTICLE.test(word));
    for (const part of new Set(namePartsOf(name))) {
      const node = nodeFor(part);
      node.isNamePart = true;
      if (words.length > 1) node.isAlwaysMasked = true;
    }
  }
  for (const id of values.identifiers) (nodeFor(id).identifiers ??= new Set()).add(looseForm(id));

  const typeOf = (node: Node, value: string, commonWords?: ReadonlySet<string>): ProtectedType | undefined => {
    if (node.identifiers?.has(looseForm(value))) return 'number';
    if (node.isName && /^[\p{L}\p{M}\p{Nd}\s.,'-]+$/u.test(value)) return 'name';
    const isCommon = !node.isAlwaysMasked && commonWords?.has(value.toLowerCase());
    if (node.isNamePart && !isCommon && /^\p{Lu}[\p{L}\p{M}\p{Nd}]*$/u.test(value)) return 'name';
    return undefined;
  };

  return (text, commonWords) => {
    const spans: Span[] = [];
    let partial: { node: Node; start: number }[] = [];
    for (const { 0: word, index } of text.matchAll(WORD)) {
      const lower = word.toLowerCase();
      const end = index + word.length;
      partial = [...partial, { node: root, start: index }].flatMap(({ node, start }) => {
        const next = walk(node, lower);
        if (!next) return [];
        const type = typeOf(next, text.slice(start, end), commonWords);
        if (type) spans.push({ start, end, type });
        return [{ node: next, start }];
      });
    }
    return spans;
  };
}

function walk(node: Node, word: string): Node | undefined {
  let current: Node | undefined = node;
  for (const char of word) {
    current = current.next.get(char);
    if (!current) return undefined;
  }
  return current;
}

/**
 * Sorted and non-overlapping. Of overlapping spans the longest one decides the type, and the
 * result covers all of them, so nothing at the edge of a losing span is left readable.
 */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const merged: { start: number; end: number; type: ProtectedType; longest: number }[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const length = span.end - span.start;
    const last = merged.at(-1);
    if (!last || span.start >= last.end) {
      merged.push({ ...span, longest: length });
      continue;
    }
    if (length > last.longest) Object.assign(last, { type: span.type, longest: length });
    last.end = Math.max(last.end, span.end);
  }
  return merged.map(({ start, end, type }) => ({ start, end, type }));
}

/** text.slice(start, end) with every (even partly) overlapping span replaced. Spans: mergeSpans order. */
export function replaceSpans(
  text: string,
  spans: readonly Span[],
  start: number,
  end: number,
  replacement: (span: Span) => string,
): string {
  // Binary search for the first span that ends after `start`.
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle]!.end <= start) low = middle + 1;
    else high = middle;
  }
  let result = '';
  let position = start;
  for (let i = low; i < spans.length && spans[i]!.start < end; i++) {
    const span = spans[i]!;
    result += text.slice(position, Math.max(span.start, start)) + replacement(span);
    position = Math.min(span.end, end);
  }
  return result + text.slice(position, end);
}

/** Not part of an address (vale.example.com, /vale/) or the rest of a hyphenated word (inter-⏎vale). */
const LOWERCASE_WORD = /(?<!-\s{1,3})(?<![\p{L}\p{M}\p{Nd}@/_.-])\p{Ll}[\p{Ll}\p{M}]+(?![\p{L}\p{M}\p{Nd}@/_-]|\.[\p{L}\p{Nd}])/gu;

const WORD = /[\p{L}\p{M}\p{Nd}]+/gu;

/** Lowercase words, without the punctuation between them. */
function wordsOf(value: string): string[] {
  return (value.match(WORD) ?? []).map((word) => word.toLowerCase());
}

/** Equal for all spellings of one name: `E. M, Harvey`, `e.m. harvey`; `Mara Vale`, `MaraVale`. */
export function nameKey(name: string): string {
  return wordsOf(name).join('');
}

/** The lowercase words of a name that may be masked on their own. */
export function namePartsOf(name: string): string[] {
  const split = name.replace(/(?<=[\p{Ll}\p{M}])(?=\p{Lu})/gu, ' '); // MaraVale → Mara Vale
  return wordsOf(`${name} ${split}`).filter((word) =>
    /^\P{L}*(?:\p{L}\P{L}*){3}/u.test(word) && !STOPWORDS.has(word) && !IS_PARTICLE.test(word),
  );
}

export function collapseSpace(value: string): string {
  return value.replace(/\s+/g, ' ');
}

/** Equal for all spellings of one value: spaces do not matter in an IBAN, nor does case. */
export function identifierKey(value: string): string {
  const compact = value.replace(/\s+/g, '');
  return IBAN_SHAPE.test(compact) ? compact.toUpperCase() : collapseSpace(value);
}

function looseForm(value: string): string {
  return identifierKey(value).toLowerCase();
}

function beforeLabel(name: string): string {
  const label = name.search(LABEL_WORD);
  if (label < 0) return name;
  return name.slice(0, label).trimEnd().replace(new RegExp(`(?:\\s+(?:${PARTICLE}))+$`), '');
}

/**
 * The first two and three words of a longer name: the words after them may be the next column
 * or heading, and the name must be found elsewhere too.
 */
function shorterNames(name: string): string[] {
  const shorter: string[] = [];
  let count = 0;
  for (const { 0: word, index } of name.matchAll(/\S+/g)) {
    if (IS_PARTICLE.test(word) && !/^\p{Lu}/u.test(word)) continue;
    if (!/^\p{Lu}[\p{L}\p{M}'-]+$/u.test(word)) break;
    const end = index + word.length;
    if (++count > 1 && end < name.length) shorter.push(name.slice(0, end));
  }
  return shorter;
}
