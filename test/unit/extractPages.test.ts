import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createExtractPages, hasUsableText, isMostlyNonLatin, withoutMarkup } from '../../src/ingest/extractPages.ts';
import { ModelError } from '../../src/llm/model.ts';
import { createDocumentStore } from '../../src/store/documents.ts';

/** A small valid PDF built in memory. A page without `text` is a drawing without a text layer. */
function makePdf(pages: { text?: string; blank?: true; box?: [number, number] }[]): Buffer {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const { text, blank, box = [612, 792] } of pages) {
    const id = objects.length + 1;
    const drawing = blank ? '' : `${box.map((side) => side / 4).join(' ')} ${box.map((side) => side / 2).join(' ')} re f`;
    const stream = text === undefined ? drawing : `BT /F1 12 Tf 10 100 Td (${text}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${box[0]} ${box[1]}] /Contents ${id + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const offset = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const TEXT = 'This page has a perfectly usable text layer.';
const pngSize = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);
afterEach(async () => {
  await sleep(0);
  expect(unhandled).toEqual([]);
  vi.restoreAllMocks();
});

test('hasUsableText: SPEC §4 thresholds', () => {
  expect(hasUsableText(TEXT)).toBe(true);
  expect(hasUsableText('')).toBe(false);
  expect(hasUsableText('Only nineteen letter')).toBe(false); // 19 letters
  expect(hasUsableText('Exactly twenty letters')).toBe(true);
  expect(hasUsableText(`${TEXT} ${'~#|'.repeat(40)}`)).toBe(false); // under half is word-like
  expect(hasUsableText(`${TEXT} 1234, 5.6; (7) ${'a'.repeat(5)}`)).toBe(true);
});

describe('in-memory PDFs', () => {
  test('text pages are not OCRed, scanned ones are, in order', async () => {
    const ocr = vi.fn(async (_png: Buffer) => "  scanned  ");
    const pages = await createExtractPages({ ocr })(makePdf([{ text: TEXT }, {}, { text: TEXT }]));
    expect(pages).toEqual([
      { pageNumber: 1, text: TEXT, source: 'text' },
      { pageNumber: 2, text: 'scanned', source: 'ocr' },
      { pageNumber: 3, text: TEXT, source: 'text' },
    ]);
    expect(ocr).toHaveBeenCalledTimes(1);
    expect(Buffer.from(ocr.mock.calls[0]![0]).subarray(1, 4).toString()).toBe('PNG');
  });

  test('page order is kept when OCR finishes out of order', async () => {
    let n = 0;
    const ocr = async () => {
      const call = n++;
      await sleep((6 - call) * 20);
      return `page-${call}`;
    };
    const pages = await createExtractPages({ ocr })(makePdf(Array.from({ length: 6 }, () => ({}))));
    expect(pages.map((p) => p.pageNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(pages.map((p) => p.text)).toEqual(['page-0', 'page-1', 'page-2', 'page-3', 'page-4', 'page-5']);
  });

  test('blank OCR output is an empty page', async () => {
    const pages = await createExtractPages({ ocr: async () => '' })(makePdf([{}]));
    expect(pages).toEqual([{ pageNumber: 1, text: '', source: 'ocr' }]);
  });

  test('rejects: broken PDF, without printing anything', async () => {
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const extract = createExtractPages({ ocr: async () => 'x' });
    await expect(extract(Buffer.from('%PDF-1.4 canary-garbage'))).rejects.toThrow();
    await expect(extract(makePdf([{ text: TEXT }]).subarray(0, 120))).rejects.toThrow();
    expect(out).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  });

  test.each<[string, object, string | undefined]>([
    ['a blank page, without calling OCR', { blank: true }, 'invented'],
    ['a reply that was cut off', {}, undefined],
    ['a reply in another script', {}, '欽定四庫全書 卷一 2023'],
  ])('discarded: %s', async (_, page, reply) => {
    const ocr = vi.fn(async () => reply);
    const pages = await createExtractPages({ ocr })(makePdf([page, { text: TEXT }]));
    expect(pages).toEqual([
      { pageNumber: 1, text: '', source: 'ocr', discarded: true },
      { pageNumber: 2, text: TEXT, source: 'text' },
    ]);
    expect(ocr).toHaveBeenCalledTimes('blank' in page ? 0 : 1);
  });

  test('isMostlyNonLatin', () => {
    expect(isMostlyNonLatin('Škoda Čaj 480 €')).toBe(false);
    expect(isMostlyNonLatin('Shipped to 東京 in 1894')).toBe(false);
    expect(isMostlyNonLatin('12,345 6.7 — 8')).toBe(false);
    expect(isMostlyNonLatin('')).toBe(false);
    expect(isMostlyNonLatin('Привет, мир')).toBe(true);
    expect(isMostlyNonLatin('土地面积：1000平方米')).toBe(true);
  });

  test('rejects: OCR failure', async () => {
    const extract = createExtractPages({ ocr: async () => Promise.reject(new ModelError('network')) });
    await expect(extract(makePdf([{ text: TEXT }, {}]))).rejects.toBeInstanceOf(ModelError);
  });

  test('rejects: more than 500 pages, accepts 500', async () => {
    const extract = createExtractPages({ ocr: async () => 'x' });
    await expect(extract(makePdf(Array.from({ length: 501 }, () => ({ text: TEXT }))))).rejects.toThrow();
    expect(await extract(makePdf(Array.from({ length: 500 }, () => ({ text: TEXT }))))).toHaveLength(500);
  }, 30_000);

  test('a huge MediaBox is rendered at most 2000 px on the longest side, a normal page at 150 DPI', async () => {
    const sizes: number[][] = [];
    const ocr = async (png: Buffer) => (sizes.push(pngSize(png)), 'x');
    await createExtractPages({ ocr })(makePdf([{ box: [14400, 7200] }, { box: [612, 792] }, { box: [100, 100] }]));
    expect(sizes).toEqual(expect.arrayContaining([[2000, 1000], [1275, 1650], [208, 208]]));
    expect(sizes).toHaveLength(3);
    for (const size of sizes) expect(Math.max(...size)).toBeLessThanOrEqual(2000);
  });

  test('at most 3 OCR calls at once across two concurrent uploads', async () => {
    let inFlight = 0;
    let max = 0;
    let calls = 0;
    const ocr = async () => {
      calls++;
      max = Math.max(max, ++inFlight);
      await sleep(15);
      inFlight--;
      return 'x';
    };
    const extract = createExtractPages({ ocr });
    const pdf = makePdf(Array.from({ length: 6 }, () => ({})));
    const [a, b] = await Promise.all([extract(pdf), extract(pdf)]);
    expect([a.length, b.length, calls, max]).toEqual([6, 6, 12, 3]);
  });

  test('after a failure no further OCR call starts, and nothing is left unhandled', async () => {
    const ocr = vi.fn(async () => {
      await sleep(10);
      throw new ModelError('http_400');
    });
    await expect(createExtractPages({ ocr })(makePdf(Array.from({ length: 12 }, () => ({}))))).rejects.toBeInstanceOf(ModelError);
    expect(ocr.mock.calls.length).toBeLessThanOrEqual(3);
    await sleep(50);
    expect(ocr.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

const PDF_DIR = new URL('../../pdf/', import.meta.url);
const EXPECTED_OCR: Record<string, [number, number[]]> = {
  'agricultural-imports-exports-1893-1897': [18, [2, 11, 18]],
  'agricultural-imports-exports-1894-1898': [18, [2, 5, 6, 12]],
  'california-citrus-rotterdam': [34, [1, 2, 4, 33, 34]],
  'delivery-note': [2, [1, 2]],
  'export-credit-guarantees': [20, []],
  'export-inspection-facilities': [12, []],
  'marketing-transportation-report': [18, [17]],
  'overseas-shipping-citrus': [18, [2]],
  'perishable-food-transport-handbook': [100, [2, 4, 12, 82]],
  'review-note': [1, []],
  'shipping-apricots-prunes': [14, [2]],
  'shipping-containers-cherries': [18, [2, 4]],
};

describe.skipIf(!existsSync(PDF_DIR))('the real PDFs', () => {
  const extract = (name: string, ocr = async () => 'ocr text') =>
    createExtractPages({ ocr })(readFileSync(new URL(`${name}.pdf`, PDF_DIR)));

  test.each(Object.entries(EXPECTED_OCR))('%s', async (name, [count, ocrPages]) => {
    const pages = await extract(name);
    expect(pages.map((p) => p.pageNumber)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(pages.filter((p) => p.source === 'ocr').map((p) => p.pageNumber)).toEqual(ocrPages);
  }, 60_000);

  test('both delivery-note pages are still sent to OCR, and kept', async () => {
    const ocr = vi.fn(async () => 'ocr text');
    const pages = await extract('delivery-note', ocr);
    expect(ocr).toHaveBeenCalledTimes(2);
    expect(pages).toEqual([1, 2].map((pageNumber) => ({ pageNumber, text: 'ocr text', source: 'ocr' })));
  });

  test.each<[string, number[]]>([
    ['california-citrus-rotterdam', [2, 4, 33]],
    ['overseas-shipping-citrus', [2]],
    ['perishable-food-transport-handbook', [2, 4, 12, 82]],
    ['shipping-apricots-prunes', [2]],
    ['shipping-containers-cherries', [2, 4]],
    ['agricultural-imports-exports-1894-1898', []], // sideways tables and a stained page
  ])('blank pages of %s are discarded', async (name, blank) => {
    const pages = await extract(name);
    expect(pages.filter((page) => page.discarded).map((page) => page.pageNumber)).toEqual(blank);
  }, 60_000);

  test('california-citrus-rotterdam: page 1 is OCR, page 6 has a text layer', async () => {
    const pages = await extract('california-citrus-rotterdam');
    expect(pages[0]).toEqual({ pageNumber: 1, text: 'ocr text', source: 'ocr' });
    expect(pages[5]!.source).toBe('text');
    expect(pages[5]!.text).toMatch(/California citrus/i);
  });
});

describe('OCR markup', () => {
  test.each([
    ['<table><tr><td>Delivery approver</td><td>Mara Vale</td></tr></table>', 'Mara Vale'],
    ['<td>EUR</td><td>480</td>', '480'],
    ['<fcel>Approver<fcel>Mara Vale<nl>', 'Mara Vale'],
    ['<|ref|>Approver<|/ref|> Mara Vale', 'Mara Vale'],
    ['| Employee reference | EMP-204 |', 'EMP-204'],
    ['| Employee reference | EMP-204 |\n|---|---|', 'EMP-204'],
    ['**Employee reference:** EMP-205', 'EMP-205'],
    ['**Approver**: *Mara Vale*', 'Mara Vale'],
    ['# Approver: __Mara Vale__', 'Mara Vale'],
    ['\\text{EUR} 480', '480'],
    ['\\( \\mathrm{EUR} \\; 480 \\)', '480'],
    ['\\$480', '480'],
    ['Approver:&nbsp;Mara Vale', 'Mara Vale'],
    ['Delivery approver:\n\nMara Vale', 'Mara Vale'],
    ['Employee reference:\n\nEMP-204', 'EMP-204'],
    ['<div>Delivery approver:</div>\n<div>Mara Vale</div>', 'Mara Vale'],
    ['<td>Delivery approver</td>\n<td>Mara Vale</td>', 'Mara Vale'],
    ['Approver: \\underline{Mara Vale}', 'Mara Vale'],
    ['Approver: \\textbf{\\underline{Mara Vale}}', 'Mara Vale'],
  ])('%s does not hide a value from the detector', async (ocrText, value) => {
    const pages = await createExtractPages({ ocr: async () => ocrText })(makePdf([{}]));
    const [page] = createDocumentStore().add({ visibility: 'shared', allowedUserIds: [], uploadedBy: 'x' }, pages).pages;
    const found = page!.spans.map(({ start, end }) => page!.text.slice(start, end));
    expect(found.some((text) => text.includes(value))).toBe(true);
  });

  test.each([
    'Delivery approver: Mara Vale.\nCartons received: 18.',
    'a < b and c > d, 2 * 3, snake_case, 5 & 6',
    '- item\n* item',
  ])('plain text is unchanged: %j', (text) => {
    expect(withoutMarkup(text)).toBe(text);
  });

  test('a table keeps one row per line', () => {
    expect(withoutMarkup('<tr><td>a</td><td>b</td></tr><tr><td>c</td></tr>').split('\n')).toHaveLength(3);
  });

  test('is linear', () => {
    const start = performance.now();
    for (const text of ['<a', '<|', '\\text{', '*', '_a', '&', '> ', '<br']) withoutMarkup(text.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

test('letter-spaced text is not usable', () => {
  expect(hasUsableText('D e l i v e r y a p p r o v e r : M a r a V a l e')).toBe(false);
  expect(hasUsableText('Section A. Delivery approver: Mara Vale. I am in group B.')).toBe(true);
});

test('a tiny PDF with a huge image is handled quickly', async () => {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /I 5 0 R >> >> >>',
    '<< /Length 26 >>\nstream\n612 0 0 792 0 0 cm /I Do Q\nendstream',
    '<< /Type /XObject /Subtype /Image /Width 60000 /Height 60000 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\nx\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return String(offset).padStart(10, '0');
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${offset} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const start = performance.now();
  await createExtractPages({ ocr: async () => '' })(Buffer.from(pdf)).catch(() => undefined);
  expect(performance.now() - start).toBeLessThan(5000);
}, 60_000);
