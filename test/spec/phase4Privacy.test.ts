import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { pseudonymize, type Excerpt } from '../../src/privacy/pseudonymizer.ts';
import { search } from '../../src/search/bm25.ts';
import { createDocumentStore, type StoredDocument } from '../../src/store/documents.ts';

const OP = { userId: 'op-101', role: 'operator' } as const;
const REV = { userId: 'rev-201', role: 'reviewer' } as const;
const shared = { visibility: 'shared', allowedUserIds: [], uploadedBy: 'x' } as const;
const revOnly = { visibility: 'reviewer', allowedUserIds: [], uploadedBy: 'x' } as const;
const fixture = (n: string) =>
  (JSON.parse(readFileSync(new URL(`../fixtures/${n}.pages.json`, import.meta.url), 'utf8')) as { pageNumber: number; text: string }[]).map((p) => ({ ...p, source: 'text' as const }));
const pg = (...t: string[]) => t.map((text, i) => ({ pageNumber: i + 1, text, source: 'text' as const }));

/** The pipeline Phase 6 will run: access -> search -> pseudonymize. */
function pipeline(store: ReturnType<typeof createDocumentStore>, user: typeof OP | typeof REV, question: string) {
  const docs: StoredDocument[] = store.listAccessible(user);
  const hits = search(question, docs, user);
  const byId = new Map(docs.map((d) => [d.documentId, d]));
  const excerpts: Excerpt[] = hits.map(({ chunk }) => ({
    page: byId.get(chunk.documentId)!.pages[chunk.page - 1]!,
    start: chunk.start,
    end: chunk.end,
  }));
  return { hits, result: pseudonymize(question, excerpts, docs.map((d) => d.protectedValues)) };
}

const SECRET = /mara|vale|582931|480|jan\.novak@acme\.com|acme/i;

describe('SPEC 6 end to end: no protected value survives at any chunk position', () => {
  const sentence = 'Delivery approver: Mara Vale. Employee reference: 582931. Handling cost EUR 480. Contact: jan.novak@acme.com.';
  const cases = [] as number[];
  for (let p = 0; p <= 300; p += 7) cases.push(p);
  test.each(cases)('value inserted after %i filler words', (p) => {
    const filler = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? 'cartons' : 'shelf')).join(' ');
    const text = `${filler(p)} ${sentence} ${filler(250 - p)}`;
    const store = createDocumentStore();
    store.add(shared, pg(text));
    for (const user of [OP, REV]) {
      const { hits, result } = pipeline(store, user, 'Did Mara Vale approve cartons shelf EUR 480 for 582931?');
      expect(hits.length).toBeGreaterThan(0);
      expect([result.question, ...result.excerpts].join('\n')).not.toMatch(SECRET);
      // same value -> same placeholder, everywhere
      expect(result.question).toBe('Did [name-1] approve cartons shelf [amount-1] for [number-1]?');
      // readable things stay
      expect(result.excerpts.join('\n')).toMatch(/cartons/);
      // reviewer restore(mask(x)) == original; operator no-op
      const joined = result.excerpts.join('\n');
      const restored = result.restore(joined, user);
      if (user.role === 'reviewer') {
        expect(restored).not.toMatch(/\[(name|number|amount|email)-\d+\]/);
        expect(restored).toMatch(/Mara Vale|Mara|Vale/);
        expect(result.restore(result.question, user)).toBe('Did Mara Vale approve cartons shelf EUR 480 for 582931?');
      } else {
        expect(restored).toBe(joined);
      }
    }
  });

  test('restore(mask(page)) reproduces the original page text for a reviewer (whole page as excerpt)', () => {
    const text = `Intro 2024.\n${sentence}\nFollow 18 cartons within 2 business days, 15% off on 2024-05-01, page 3.`;
    const store = createDocumentStore();
    const d = store.add(shared, pg(text));
    const r = pseudonymize('q', [{ page: d.pages[0]!, start: 0, end: d.pages[0]!.text.length }], [d.protectedValues]);
    expect(r.restore(r.excerpts[0]!, REV)).toBe(text);
    expect(r.restore(r.excerpts[0]!, OP)).toBe(r.excerpts[0]);
    for (const keep of ['18 cartons', '2 business days', '2024', '15%', '2024-05-01', 'page 3']) expect(r.excerpts[0]).toContain(keep);
  });
});

describe('SPEC 6 fixtures through the whole pipeline', () => {
  const build = () => {
    const store = createDocumentStore();
    const delivery = store.add(shared, fixture('delivery-note'));
    const review = store.add(revOnly, fixture('review-note'));
    return { store, delivery, review };
  };

  test('operator: forbidden review note is not searched; delivery values masked, 18 cartons and 2 business days stay', () => {
    const { store } = build();
    const { hits, result } = pipeline(store, OP, 'Who approved the delivery? How many cartons, how long to hold?');
    expect(hits.every((h) => h.chunk.page >= 1)).toBe(true);
    const all = result.excerpts.join('\n');
    expect(all).not.toMatch(/mara|vale|582931|480/i);
    expect(all).toContain('Cartons received: 18.');
    expect(all).toContain('2 business days');
    expect(all).not.toMatch(/Internal handling cost/); // forbidden doc never sent
  });

  test('reviewer sees both; EUR 480 keeps its full stop; numbering by first appearance in excerpts', () => {
    const { store } = build();
    const { result } = pipeline(store, REV, 'handling cost delivery approver Mara Vale');
    const all = result.excerpts.join('\n');
    expect(all).toMatch(/Internal handling cost: \[amount-\d\]\./);
    expect(all).not.toMatch(/mara|vale|480|582931/i);
  });

  test('a name only in a forbidden document does not affect an operator (unlabelled occurrence stays)', () => {
    const store = createDocumentStore();
    store.add(revOnly, pg('Delivery approver: Zora Quill.'));
    store.add(shared, pg('Carton audit: Zora Quill counted cartons.'));
    const op = pipeline(store, OP, 'who counted cartons');
    expect(op.result.excerpts.join('')).toContain('Zora Quill');
    const rev = pipeline(store, REV, 'who counted cartons');
    expect(rev.result.excerpts.join('')).not.toMatch(/Zora|Quill/);
  });

  test('operator question guess: question masked, a forbidden-document name in the question is still generically masked', () => {
    const { store } = build();
    const { result } = pipeline(store, OP, 'Did Mara Vale approve the 582931 delivery for EUR 480 and mail a.b@c.io?');
    expect(result.question).toBe('Did [name-1] approve the [number-1] delivery for [amount-1] and mail [email-1]?');
  });
});

describe('SPEC 5 two token streams: guessing a protected value gives no hit for an operator', () => {
  test.each(['Mara', 'Vale', '582931', '480', 'jan.novak@acme.com'])('operator search for %s', (guess) => {
    const store = createDocumentStore();
    store.add(shared, pg('Delivery approver: Mara Vale. Employee reference: 582931. Cost EUR 480. Contact: jan.novak@acme.com.'));
    expect(search(guess, store.listAccessible(OP), OP)).toEqual([]);
    expect(search(guess, store.listAccessible(REV), REV).length).toBe(1);
  });
});

describe('SPEC 6 sourceOf and counts', () => {
  test('cited excerpt, then first sent excerpt, then question; unknown placeholder undefined', () => {
    const store = createDocumentStore();
    const a = store.add(shared, pg('Approver: Mara Vale.'));
    const b = store.add(shared, pg('Mara Vale again.'));
    const ex = (d: StoredDocument): Excerpt => ({ page: d.pages[0]!, start: 0, end: d.pages[0]!.text.length });
    const r = pseudonymize('Did Mara Vale and Jan Stone sign?', [ex(a), ex(b)], [a.protectedValues, b.protectedValues]);
    expect(r.sourceOf('[name-1]', [])).toBe(0);
    expect(r.sourceOf('[name-1]', [1])).toBe(1);
    expect(r.sourceOf('[name-1]', [5, 1, 0])).toBe(1);
    expect(r.sourceOf('[name-2]', [0, 1])).toBe('question');
    expect(r.sourceOf('[name-9]', [0])).toBeUndefined();
    expect(r.restore('[name-9] and [name-1]', REV)).toBe('[name-9] and Mara Vale');
    expect(r.counts).toEqual({ name: 2, number: 0, amount: 0, email: 0 });
  });
});

describe('SPEC 6 names in lists and with particles; parts linked within one document only (D10)', () => {
  const whole = (d: StoredDocument, i = 0): Excerpt => ({ page: d.pages[i]!, start: 0, end: d.pages[i]!.text.length });

  test.each([
    ['Approver: Mara Vale and Jan Stone, Eva Novak & Karl Berg.', ['Mara', 'Vale', 'Stone', 'Novak', 'Berg']],
    ['Approved by Jan van der Berg today.', ['Berg']],
    ['Signed: Anna Maria Kovac Novotna.', ['Kovac', 'Novotna']],
  ])('%j: every listed name masked', (text, secrets) => {
    const store = createDocumentStore();
    const d = store.add(shared, pg(text));
    const r = pseudonymize('q', [whole(d)], [d.protectedValues]);
    for (const s of secrets) expect(r.excerpts[0]).not.toContain(s);
    expect(r.restore(r.excerpts[0]!, REV)).toBe(text);
  });

  test('acceptance: doc A "Mara Vale", doc B only "Vale", both retrieved: B quote for a reviewer reads "Vale"', () => {
    const store = createDocumentStore();
    const a = store.add(shared, pg('Delivery approver: Mara Vale confirmed the pallet.'));
    const b = store.add(shared, pg('The courier Vale left the pallet at the gate.'));
    const r = pseudonymize('Who left the pallet?', [whole(a), whole(b)], [a.protectedValues, b.protectedValues]);
    const ph = /\[name-\d+\]/.exec(r.excerpts[1]!)![0];
    expect(r.quote(1, `courier ${ph} left`, REV)?.text).toBe('courier Vale left');
    const full = r.quote(1, r.excerpts[1]!, REV);
    expect(full?.text).toBe('The courier Vale left the pallet at the gate.');
    expect(full?.text).not.toMatch(/Mara/);
    expect(r.quote(0, r.excerpts[0]!, REV)?.text).toBe('Delivery approver: Mara Vale confirmed the pallet.');
    // operator gets masked text
    expect(r.quote(1, r.excerpts[1]!, OP)?.text).toBe(r.excerpts[1]);
  });

  test('a part is not linked to a full name of another document', () => {
    const store = createDocumentStore();
    const a = store.add(shared, pg('Approver: Mara Vale.'));
    const b = store.add(shared, pg('Courier Vale waited.'));
    const r = pseudonymize('q', [whole(a), whole(b)], [a.protectedValues, b.protectedValues]);
    expect(r.restore(r.excerpts[1]!, REV)).not.toMatch(/Mara/);
  });
});

describe('SPEC 6 quote(): verbatim for reviewers, masked for operators', () => {
  const sentence = 'Delivery approver: Mara Vale. Employee reference: 582931. Handling cost EUR 480. Contact: jan.novak@acme.com. Cartons 18.';
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 9}`).join(' ');

  test.each([0, 37, 88, 100, 117, 200])('every substring of the masked excerpt, value after %i words', (p) => {
    const text = `${filler(p)} ${sentence} ${filler(130)}`;
    const store = createDocumentStore();
    const d = store.add(shared, pg(text));
    const chunks = d.chunks;
    // chunk edges that cut the sentence: use each chunk as an excerpt
    for (const c of chunks) {
      const r = pseudonymize('q', [{ page: d.pages[0]!, start: c.start, end: c.end }], [d.protectedValues]);
      const masked = r.excerpts[0]!;
      const n = masked.length;
      for (let i = 0; i < n; i += 5) {
        for (let j = i + 1; j <= n; j += 7) {
          const piece = masked.slice(i, j);
          if (!piece.trim()) continue;
          const rev = r.quote(0, piece, REV);
          const op = r.quote(0, piece, OP);
          expect(rev).toBeDefined();
          expect(op).toBeDefined();
          expect(text).toContain(rev!.text);          // verbatim slice of the original
          expect(rev!.text).not.toMatch(/\[(name|number|amount|email)-\d+\]/);
          expect(op!.text).not.toMatch(SECRET);
          expect(masked).toContain(op!.text);
          expect(op!.restored).toEqual([]);
        }
      }
    }
  });

  test('not a substring / invented / unknown excerpt index -> undefined', () => {
    const store = createDocumentStore();
    const d = store.add(shared, pg('Approver: Mara Vale. Cost EUR 480.'));
    const r = pseudonymize('q', [{ page: d.pages[0]!, start: 0, end: d.pages[0]!.text.length }], [d.protectedValues]);
    for (const bad of ['Mara Vale', 'EUR 480', '[name-9]', 'Cost EUR 481', '']) {
      expect(r.quote(0, bad, REV)).toBeUndefined();
      expect(r.quote(0, bad, OP)).toBeUndefined();
    }
    expect(r.quote(3, 'Approver', REV)).toBeUndefined();
    expect(r.quote(-1, 'Approver', REV)).toBeUndefined();
  });
});
