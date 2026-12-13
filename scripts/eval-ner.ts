// Measures how well names are detected: node scripts/eval-ner.ts [--ner]
// --ner adds the local model (NER_MODEL_PATH, default models/; NER_THRESHOLD, default 0.8).
// Recall: share of the expected names with no letter or digit left readable.
// Precision: share of the masked name spans that overlap an expected name.
import { readFileSync } from 'node:fs';
import { detectDocument, normalizeText } from '../src/privacy/detector.ts';
import { createNer, noNames } from '../src/privacy/ner.ts';

interface Case { group: string; text: string; names: string[] }
const cases = JSON.parse(readFileSync(new URL('../test/fixtures/ner-eval.json', import.meta.url), 'utf8')) as Case[];

const detectNames = process.argv.includes('--ner')
  ? await createNer({ modelPath: process.env.NER_MODEL_PATH ?? 'models', threshold: Number(process.env.NER_THRESHOLD ?? 0.8) })
  : noNames;

let expected = 0, found = 0, masked = 0, correct = 0;
const byGroup = new Map<string, { expected: number; found: number; wrong: number }>();
const misses: string[] = [], wrongs: string[] = [];

for (const { group, text, names } of cases) {
  const normalized = normalizeText(text);
  const page = detectDocument([{ text: normalized }], [await detectNames(normalized)]).pages[0]!;
  const nameSpans = page.spans.filter((span) => span.type === 'name');
  // Fully hidden: no letter or digit of the name stays readable, even if it is split over spans.
  const covered = (start: number, end: number) =>
    [...page.text.slice(start, end)].every(
      (char, i) => !/[\p{L}\p{N}]/u.test(char) || page.spans.some((span) => span.start <= start + i && span.end > start + i),
    );
  const row = byGroup.get(group) ?? { expected: 0, found: 0, wrong: 0 };
  const targets = names.map((name) => {
    const start = page.text.indexOf(normalizeText(name));
    return { name, start, end: start + normalizeText(name).length };
  });
  for (const { name, start, end } of targets) {
    expected++; row.expected++;
    if (start >= 0 && covered(start, end)) { found++; row.found++; } else misses.push(`${group}: ${name}`);
  }
  for (const span of nameSpans) {
    masked++;
    if (targets.some(({ start, end }) => span.start < end && span.end > start)) correct++;
    else { row.wrong++; wrongs.push(`${group}: ${page.text.slice(span.start, span.end)}`); }
  }
  byGroup.set(group, row);
}

const pct = (a: number, b: number) => (b === 0 ? '–' : `${Math.round((a / b) * 100)} %`);
console.log(`recall    ${pct(found, expected)}  (${found} of ${expected} names masked)`);
console.log(`precision ${pct(correct, masked)}  (${correct} of ${masked} masked spans are names)\n`);
console.table(Object.fromEntries([...byGroup].map(([g, r]) => [g, { names: r.expected, masked: r.found, recall: pct(r.found, r.expected), 'false names': r.wrong }])));
console.log('missed:', misses.join(' | '));
console.log('wrongly masked:', wrongs.join(' | ') || 'none');
