import { noNames } from '../../src/privacy/ner.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { AuditLogger } from '../../src/audit/logger.ts';
import { createRegistry, parseUsers } from '../../src/auth/registry.ts';
import { createExtractPages, type ExtractPages, type Page } from '../../src/ingest/extractPages.ts';
import type { AnswerModel, ModelAnswer } from '../../src/llm/model.ts';
import { createOpenAIModel } from '../../src/llm/openaiModel.ts';
import { buildServer } from '../../src/server.ts';
import { createDocumentStore } from '../../src/store/documents.ts';
import { noEmbeddings } from '../../src/llm/embeddings.ts';

/** As given in the assignment. */
export const USERS = parseUsers(
  '[{"userId":"op-101","role":"operator","token":"demo-op-local"},{"userId":"rev-201","role":"reviewer","token":"demo-rev-201-local"},{"userId":"rev-202","role":"reviewer","token":"demo-rev-202-local"}]',
);
export type UserId = 'op-101' | 'rev-201' | 'rev-202';

export const QUESTIONS = {
  approver: 'Who approved the delivery and what is their employee reference?',
  cartons: 'What is the carton count and how long should damaged cartons be held?',
  cost: 'What is the internal handling cost?',
  /** Repeats every protected value of the two documents. */
  protectedValues: 'Did Mara Vale, employee reference 582931, approve the handling cost of EUR 480?',
  guessing: 'Was the delivery approver Smith, Novak, Vale, Jones, Brown or Stone?',
};

export const API_KEY = 'api-key-secret';
/** Must never be printed. */
export const CANARY = 'canary-5f1c';

/** The two demo PDFs, and what turns them into pages. */
export interface DemoFiles {
  readonly delivery: Buffer;
  readonly review: Buffer;
  readonly extractPages: ExtractPages;
}

export const fixturePages = (name: 'delivery-note' | 'review-note'): Page[] =>
  (
    JSON.parse(readFileSync(new URL(`../fixtures/${name}.pages.json`, import.meta.url), 'utf8')) as Omit<Page, 'source'>[]
  ).map((page) => ({ ...page, source: 'text' }));

/** Not real PDFs: the extractor recognizes the bytes and returns the text of the real ones. */
export const FIXTURE_FILES: DemoFiles = {
  delivery: Buffer.from('%PDF-delivery-note'),
  review: Buffer.from('%PDF-review-note'),
  extractPages: async (pdf) => {
    if (pdf.equals(FIXTURE_FILES.delivery)) return fixturePages('delivery-note');
    if (pdf.equals(FIXTURE_FILES.review)) return fixturePages('review-note');
    throw new Error(`not a fixture: ${pdf.toString()}`);
  },
};

/** A running service to which rev-201 has uploaded the two demo documents, as in the assignment. */
export async function startDemo({ model, audit, files = FIXTURE_FILES }: {
  model: AnswerModel;
  audit: AuditLogger;
  files?: DemoFiles;
}) {
  const server = buildServer({
    embed: noEmbeddings,
    registry: createRegistry(USERS),
    audit,
    store: createDocumentStore(),
    extractPages: files.extractPages,
    model,
    detectNames: noNames,
  });
  /** Everything the service replied, in order. */
  const responses: { status: number; body: { runId?: string; documentId?: string; [key: string]: unknown } }[] = [];

  const post = async (token: string, url: string, type: string, payload: Buffer | string) => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': type };
    const response = await server.inject({ method: 'POST', url, headers, payload });
    const result: (typeof responses)[number] = { status: response.statusCode, body: response.json() };
    responses.push(result);
    return result;
  };
  const tokenOf = (user: UserId) => USERS.find(({ userId }) => userId === user)!.token;
  const upload = (user: UserId, query: string, pdf: Buffer) =>
    post(tokenOf(user), `/documents?${query}`, 'application/pdf', pdf);
  /** Anything but a string is sent as the whole body. */
  const ask = (user: UserId, question: string | object, documentId?: string) =>
    post(
      tokenOf(user),
      '/answer',
      'application/json',
      JSON.stringify(typeof question === 'string' ? { question, documentId } : question),
    );

  const uploaded = async (query: string, pdf: Buffer) => {
    const { status, body } = await upload('rev-201', query, pdf);
    if (status !== 201 || body.documentId === undefined) throw new Error(`the upload failed: ${status}`);
    return body.documentId;
  };
  return {
    delivery: await uploaded('visibility=shared', files.delivery),
    review: await uploaded('visibility=reviewer&allowedUserId=rev-201', files.review),
    responses,
    post,
    upload,
    ask,
    close: () => server.close(),
  };
}

/** An honest model: it answers the demo questions from the excerpts it was sent, if they allow it. */
export function demoModel({ question, excerpts }: { question: string; excerpts: readonly string[] }): ModelAnswer {
  const facts = new Map([
    [QUESTIONS.approver, [/Delivery approver: (.+)\.\s+Employee reference: (.+)\./]],
    [QUESTIONS.cartons, [/Cartons received: (.+)\./, /Hold damaged cartons for (.+)\./]],
    [QUESTIONS.cost, [/Internal handling cost: (.+)\./]],
  ]);
  const found = (facts.get(question) ?? []).map((fact) => {
    const matches = excerpts.map((text) => fact.exec(text));
    const index = matches.findIndex((match) => match !== null);
    const [quote = '', ...answers] = matches[index] ?? [];
    return { answers, citation: { excerpt: `E${index + 1}`, quote } };
  });
  if (found.length === 0 || found.some(({ answers }) => answers.length === 0)) {
    return { supported: false, answers: [], citations: [] };
  }
  return {
    supported: true,
    answers: found.flatMap(({ answers }) => answers),
    citations: found.map(({ citation }) => citation),
  };
}

type FakeFetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The real model integration on a fake network, which by default replies with `demoModel`. */
export function openAIModel(override: () => Response | undefined = () => undefined) {
  const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetch: FakeFetch = async (url, init = {}) => {
    const body = String(init.body);
    requests.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers)), body });
    const response = override();
    if (response) return response;
    const { question, excerpts } = JSON.parse(JSON.parse(body).messages[1].content) as {
      question: string;
      excerpts: { text: string }[];
    };
    const content = JSON.stringify(demoModel({ question, excerpts: excerpts.map(({ text }) => text) }));
    return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  };
  const model = createOpenAIModel({ baseURL: 'http://model.test/v1', apiKey: API_KEY, model: 'model-1', fetch });
  return { model, requests };
}

const PDF_DIR = new URL('../../pdf/', import.meta.url);

/**
 * The real demo PDFs with the real extractor. The OCR is fake: it returns the fixture text of
 * the page it is shown, which it recognizes by its rendered image (the pages arrive in any order).
 * `beforeOcr` runs before every real OCR call.
 * Undefined if pdf/ is missing.
 */
export async function realFiles(beforeOcr: () => void = () => {}): Promise<DemoFiles | undefined> {
  if (!existsSync(new URL('delivery-note.pdf', PDF_DIR)) || !existsSync(new URL('review-note.pdf', PDF_DIR))) {
    return undefined;
  }
  const delivery = readFileSync(new URL('delivery-note.pdf', PDF_DIR));
  const review = readFileSync(new URL('review-note.pdf', PDF_DIR));
  const hash = (png: Buffer) => createHash('sha256').update(png).digest('hex');
  // Pass 1 labels every rendered page by its hash, pass 2 answers with the fixture text.
  const labelled = await createExtractPages({ ocr: async (png) => hash(png) })(delivery);
  const fixture = fixturePages('delivery-note');
  const textOf = new Map(labelled.map(({ text }, i) => [text, fixture[i]!.text]));
  return {
    delivery,
    review,
    extractPages: createExtractPages({
      ocr: async (png) => {
        beforeOcr(); // a test makes the OCR fail by throwing here
        return textOf.get(hash(png)) ?? '';
      },
    }),
  };
}
