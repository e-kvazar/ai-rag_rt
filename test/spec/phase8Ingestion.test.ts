import { noNames } from '../../src/privacy/ner.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { createAuditLogger } from '../../src/audit/logger.ts';
import { createRegistry } from '../../src/auth/registry.ts';
import { createExtractPages, hasUsableText, type Page } from '../../src/ingest/extractPages.ts';
import { ModelError } from '../../src/llm/model.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { fixturePages } from '../support/demo.ts';
import { StubAnswerModel } from '../support/stubModel.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

/** In-memory PDF; a page without `text` has no text layer, `raw` replaces its content stream. */
function makePdf(pages: { text?: string; raw?: string }[], extraTrailer = ''): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const { text, raw } of pages) {
    const id = objects.length + 1;
    const stream = raw ?? (text === undefined ? '75 75 150 150 re f' : `BT /F1 12 Tf 10 100 Td (${text}) Tj ET`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents ${id + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const o = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return o;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${extraTrailer} >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
const TEXT = 'This page has a perfectly usable text layer.';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('SPEC 4 usable-text boundaries', () => {
  const letters = (n: number) => 'a'.repeat(n);
  test.each<[string, string, boolean]>([
    ['19 letters', letters(19), false],
    ['20 letters', letters(20), true],
    ['19 letters + many digits', `${letters(19)} ${'1'.repeat(50)}`, false],
    ['20 letters, symbols exactly 50%', `${letters(20)}${'~'.repeat(20)}`, true],
    ['20 letters, symbols 51%', `${letters(20)}${'~'.repeat(21)}`, false],
    ['20 letters, symbols 49%', `${letters(20)}${'~'.repeat(19)}`, true],
    ['spaces are not counted', `${letters(20)}${' '.repeat(500)}`, true],
    ['20 Cyrillic letters', 'я'.repeat(20), true],
    ['20 CJK characters', '字'.repeat(20), true],
    ['19 CJK characters', '字'.repeat(19), false],
    ['20 letters + combining marks (marks are not word-like: exactly 50%)', 'é'.repeat(20), true],
    ['20 letters + 21 combining marks', `${'é'.repeat(20)}́`, false],
    ['numeric table only (no letters)', '1 2 3 4 5\n'.repeat(50), false],
    ['numeric table with a 20-letter header', `${letters(20)}\n${'1,234.5 6\n'.repeat(50)}`, true],
  ])('%s', (_, text, expected) => expect(hasUsableText(text)).toBe(expected));
});

describe('SPEC 4 malformed PDFs reject (-> 422)', () => {
  const extract = createExtractPages({ ocr: async () => 'x' });
  const good = makePdf([{ text: TEXT }]);
  test.each<[string, Buffer]>([
    ['header only', Buffer.from('%PDF-')],
    ['header + newline', Buffer.from('%PDF-1.7\n')],
    ['truncated mid-body', good.subarray(0, 80)],
    ['encrypted (password-protected)', makePdf([{ text: TEXT }], '/Encrypt << /Filter /Standard /V 1 /R 2 /O (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) /U (bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb) /P -4 >> /ID [(a)(b)]')],
  ])('%s', async (_, pdf) => {
    await expect(extract(pdf)).rejects.toThrow();
  });

  test('one corrupt page content stream: either rejects or never loses page numbering', async () => {
    const pdf = makePdf([{ text: TEXT }, { raw: 'BT /F1 12 Tf (((( garbage ] Tj ET Q Q Q' }, { text: TEXT }]);
    const result = await extract(pdf).then((p) => p, () => 'rejected' as const);
    if (result !== 'rejected') expect(result.map((p) => p.pageNumber)).toEqual([1, 2, 3]);
  });

  test('mixed sources keep number and order', async () => {
    const pages = await createExtractPages({ ocr: async () => 'scan' })(makePdf([{}, { text: TEXT }, {}, { text: TEXT }, {}]));
    expect(pages.map((p) => [p.pageNumber, p.source])).toEqual([[1, 'ocr'], [2, 'text'], [3, 'ocr'], [4, 'text'], [5, 'ocr']]);
  });
});

describe('SPEC 4 / 3 upload route with OCR failures', () => {
  const REV = { userId: 'rev-201', role: 'reviewer' as const, token: 'r' };
  function setup(ocr: (n: number) => Promise<string>) {
    const lines: string[] = [];
    const store = createDocumentStore();
    let n = 0;
    const server = buildServer({
      embed: noEmbeddings,
      registry: createRegistry([REV]),
      audit: createAuditLogger((l) => lines.push(l)),
      store,
      extractPages: createExtractPages({ ocr: () => ocr(++n) }),
      model: new StubAnswerModel(),
      detectNames: noNames,
    });
    const up = (pdf: Buffer) =>
      server.inject({ method: 'POST', url: '/documents?visibility=shared', headers: { authorization: 'Bearer r', 'content-type': 'application/pdf' }, payload: pdf });
    return { lines, store, up };
  }
  const five = makePdf([{}, {}, {}, {}, {}]);

  test.each([1, 3, 5])('OCR failing on call %i -> 422, nothing stored, audit error, later uploads work', async (failing) => {
    const { lines, store, up } = setup(async (n) => {
      if (n === failing) throw new ModelError('http_400');
      return 'scanned page text here';
    });
    const bad = await up(five);
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toMatchObject({ error: 'ingestion_failed', runId: expect.stringMatching(/^run-/) });
    expect(store.listAccessible(REV)).toEqual([]);
    expect(JSON.parse(lines[0]!)).toMatchObject({ action: 'upload', accessDecision: 'allowed', outcome: 'error' });
    await sleep(30);
    // Semaphore not leaked: more than 3 fresh OCR calls still complete (calls after the failing one succeed).
    const ok = await up(makePdf([{}, {}, {}, {}, {}, {}, {}]));
    expect(ok.statusCode).toBe(201);
    expect(store.listAccessible(REV)).toHaveLength(1);
  });

  test('semaphore survives three failing uploads in a row, then a large upload succeeds', async () => {
    let fail = true;
    const { up, store } = setup(async () => {
      await sleep(2);
      if (fail) throw new ModelError('network');
      return 'ok text for the page';
    });
    for (let i = 0; i < 3; i++) expect((await up(five)).statusCode).toBe(422);
    fail = false;
    expect((await up(makePdf(Array.from({ length: 9 }, () => ({}))))).statusCode).toBe(201);
    expect(store.listAccessible(REV)).toHaveLength(1);
  });

  test('two concurrent uploads, one failing: the other succeeds', async () => {
    let calls = 0;
    const { up, store } = setup(async () => {
      await sleep(5);
      return ++calls === 2 ? Promise.reject(new ModelError('http_500')) : 'scanned text';
    });
    const rs = await Promise.all([up(five), up(makePdf([{}, {}]))]);
    expect(rs.map((r) => r.statusCode).sort()).toContain(201);
    expect(store.listAccessible(REV).length).toBe(rs.filter((r) => r.statusCode === 201).length);
  });

  test('empty OCR output -> 201, page kept, no chunks', async () => {
    const { up, store } = setup(async () => '   \n ');
    const r = await up(makePdf([{}]));
    expect(r.statusCode).toBe(201);
    const doc = store.getAccessible(REV, r.json().documentId)!;
    expect(doc.pageCount).toBe(1);
    expect(doc.chunks).toEqual([]);
    expect(doc.pages[0]).toMatchObject({ pageNumber: 1, text: '', source: 'ocr' });
  });
});

const PDF_DIR = new URL('../../pdf/', import.meta.url);
describe.skipIf(!existsSync(PDF_DIR))('real PDFs, fake OCR', () => {
  const names = existsSync(PDF_DIR) ? readdirSync(PDF_DIR).filter((f) => f.endsWith('.pdf')) : [];
  const OCR_TEXT = 'Scanned words appear here in a sentence. '.repeat(40);
  const ingest = async (name: string) => {
    const pages: Page[] = await createExtractPages({ ocr: async () => OCR_TEXT })(readFileSync(new URL(name, PDF_DIR)));
    const store = createDocumentStore();
    const doc = store.add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'rev-201' }, pages);
    return { pages, doc };
  };

  test('all 12 are present', () => expect(names).toHaveLength(12));

  test.each(names)('%s: chunk offsets, spans and page numbers', async (name) => {
    const { pages, doc } = await ingest(name);
    expect(doc.pageCount).toBe(pages.length);
    for (const [i, p] of doc.pages.entries()) {
      expect(p.pageNumber).toBe(i + 1);
      for (const s of p.spans) {
        expect(s.start).toBeGreaterThanOrEqual(0);
        expect(s.end).toBeLessThanOrEqual(p.text.length);
        expect(s.start).toBeLessThan(s.end);
      }
    }
    expect(doc.chunks.length).toBeGreaterThan(0);
    for (const c of doc.chunks) {
      const page = doc.pages[c.page - 1]!;
      expect(c.text).toBe(page.text.slice(c.start, c.end));
      expect(c.start).toBeGreaterThanOrEqual(0);
      expect(c.end).toBeLessThanOrEqual(page.text.length);
    }
  }, 90_000);

  test.each([['delivery-note', 'delivery-note.pdf'], ['review-note', 'review-note.pdf']] as const)(
    '%s end to end equals the fixture (ocr pages via fixture text)',
    async (fx, file) => {
      const fixture = fixturePages(fx);
      let i = 0;
      // delivery-note is two scanned pages; calls start in page order, so fixture order is right here.
      const pages = await createExtractPages({ ocr: async () => fixture[i++]!.text })(readFileSync(new URL(file, PDF_DIR)));
      expect(pages.map((p) => p.pageNumber)).toEqual(fixture.map((p) => p.pageNumber));
      if (fx === 'review-note') expect(pages.map((p) => p.text.trim())).toEqual(fixture.map((p) => p.text.trim()));
      else expect(i).toBe(2);
    },
  );
});
