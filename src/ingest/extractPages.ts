import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Ocr } from '../llm/ocr.ts';

export interface Page {
  readonly pageNumber: number;
  readonly text: string;
  readonly source: 'text' | 'ocr';
  /** It needed OCR, but had nothing to read, or OCR returned text that cannot be trusted. */
  readonly discarded?: true;
}

/** 1-based, original order. Rejects (the route answers 422) if any page cannot be read. */
export type ExtractPages = (pdf: Buffer) => Promise<Page[]>;

const MAX_PAGES = 500;
const MAX_CONCURRENT_OCR = 3; // across all uploads
const DPI = 150;
const MAX_SIDE = 2000;
const MIN_EDGES = 200; // about one printed character
const EDGE_CONTRAST = 40; // of 255

const base = `${dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))}/`;
const pdfOptions = {
  wasmUrl: `${base}wasm/`,
  standardFontDataUrl: `${base}standard_fonts/`,
  cMapUrl: `${base}cmaps/`,
  cMapPacked: true,
  verbosity: 0, // the library prints warnings otherwise
  maxImageSize: 50_000_000, // pixels: a tiny PDF can declare an image that takes gigabytes
};

/**
 * SPEC §4: at least 20 letters, at least half of the non-space characters letters, digits or
 * punctuation, and not letter-spaced ("M a r a"), in which no protected value would be detected.
 */
export function hasUsableText(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const nonSpace = text.match(/\S/gu)?.length ?? 0;
  const wordLike = text.match(/[\p{L}\p{N}\p{P}]/gu)?.length ?? 0;
  const words = text.match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
  const singleLetters = words.filter((word) => /^\p{L}\p{M}*$/u.test(word)).length;
  return letters >= 20 && wordLike * 2 >= nonSpace && singleLetters <= words.length * 0.8;
}

/**
 * OCR models write tables and emphasis as HTML, Markdown, LaTeX or their own tags. Between a
 * label and its value these would hide the value from the detector.
 */
export function withoutMarkup(text: string): string {
  const unwrap = (value: string) =>
    value.replace(/\\(?:text|mathrm|mathbf|mathit|textbf|textit|textsc|underline|emph|operatorname)\s{0,5}\{([^{}\n]{0,200})\}/g, '$1');
  return unwrap(unwrap(text)) // twice: \textbf{\underline{…}}
    .replace(/<\/t[dh]\s{0,5}>\s{0,10}<t[dh][^<>]{0,200}>/gi, ' ') // cells of one row stay on one line
    .replace(/<(?:br|\/tr|\/p|\/div|\/h[1-6]|\/li|nl)\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^<>\n]{0,200}>|<\|[^<>\n]{0,60}\|>/gi, ' ')
    .replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\\[()[\];,:!]/g, ' ')
    .replace(/\\([$%&#_{}])/g, '$1')
    .replace(/\*{2,}|_{2,}|~{2,}|`+|\|/g, ' ')
    .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|[.,:;]|$)/gm, '$1')
    .replace(/^[ \t]{0,10}(?:#{1,6}|>)[ \t]+/gm, '');
}

export function createExtractPages({ ocr }: { ocr: Ocr }): ExtractPages {
  // A page holds its rendered image only while it holds a slot, so at most 3 images exist.
  let free = MAX_CONCURRENT_OCR;
  const waiting: (() => void)[] = [];
  const acquire = async () => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => (waiting.shift() ?? (() => free++))();

  return async (data) => {
    const task = pdfjs.getDocument({ data: new Uint8Array(data), ...pdfOptions });
    try {
      const pdf = await task.promise;
      if (pdf.numPages > MAX_PAGES) throw new Error('too many pages');
      const pages: Page[] = [];
      const jobs: Promise<void>[] = [];
      let failure: { error: unknown } | undefined;
      const fail = (error: unknown) => (failure ??= { error });

      for (let pageNumber = 1; pageNumber <= pdf.numPages && !failure; pageNumber++) {
        let page: pdfjs.PDFPageProxy | undefined;
        try {
          page = await pdf.getPage(pageNumber);
          const { items } = await page.getTextContent();
          const text = items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
          if (hasUsableText(text)) {
            pages[pageNumber - 1] = { pageNumber, text, source: 'text' };
            page.cleanup();
            continue;
          }
        } catch (error) {
          fail(error);
          break;
        }
        const scanned = page;
        jobs.push(
          (async () => {
            await acquire();
            try {
              if (failure) return; // no further OCR calls after a failure
              const image = await render(scanned);
              const text = image && (await ocr(image));
              pages[pageNumber - 1] =
                text === undefined || isMostlyNonLatin(text)
                  ? { pageNumber, text: '', source: 'ocr', discarded: true }
                  : { pageNumber, text: withoutMarkup(text).trim(), source: 'ocr' };
            } catch (error) {
              fail(error);
            } finally {
              scanned.cleanup();
              release();
            }
          })(),
        );
      }
      await Promise.all(jobs); // never rejects
      if (failure) throw failure.error;
      return pages;
    } finally {
      await task.destroy().catch(() => undefined);
    }
  };
}

/** The OCR model answers a page without text with invented text, often Chinese. */
export function isMostlyNonLatin(text: string): boolean {
  const nonSpace = text.match(/\S/gu)?.length ?? 0;
  const nonLatin = text.match(/(?!\p{Script=Latin})\p{L}/gu)?.length ?? 0;
  return nonLatin * 2 > nonSpace;
}

/** Whether there is nothing to read: next to no sharp edges between light and dark. */
export function isBlank({ data, width, height }: { data: Uint8ClampedArray; width: number; height: number }): boolean {
  const brightness = (i: number) => 0.299 * data[4 * i]! + 0.587 * data[4 * i + 1]! + 0.114 * data[4 * i + 2]!;
  let edges = 0;
  for (let y = 0; y < height - 3; y++) {
    for (let x = 0; x < width - 3; x++) {
      const i = y * width + x;
      const here = brightness(i);
      const isEdge =
        Math.abs(here - brightness(i + 3)) > EDGE_CONTRAST || Math.abs(here - brightness(i + 3 * width)) > EDGE_CONTRAST;
      if (isEdge && ++edges >= MIN_EDGES) return false;
    }
  }
  return true;
}

/** Undefined if the page is blank. */
async function render(page: pdfjs.PDFPageProxy): Promise<Buffer | undefined> {
  const { width, height } = page.getViewport({ scale: 1 });
  const scale = Math.min(DPI / 72, MAX_SIDE / Math.max(width, height));
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
  const canvasContext = canvas.getContext('2d');
  canvasContext.fillStyle = 'white'; // a page has no background of its own, and transparent becomes black
  canvasContext.fillRect(0, 0, canvas.width, canvas.height);
  try {
    await page.render({ canvas, canvasContext, viewport }).promise;
    if (isBlank(canvasContext.getImageData(0, 0, canvas.width, canvas.height))) return undefined;
    return canvas.toBuffer('image/png');
  } finally {
    canvas.width = canvas.height = 0;
  }
}
