import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { canUpload } from './access/policy.ts';
import { answerQuestion } from './answer/service.ts';
import type { AuditEntry, AuditLogger, RequestEntry } from './audit/logger.ts';
import { parseBearer, type Identity, type Registry } from './auth/registry.ts';
import type { ExtractPages } from './ingest/extractPages.ts';
import type { Embed } from './llm/embeddings.ts';
import type { AnswerModel } from './llm/model.ts';
import { normalizeText } from './privacy/detector.ts';
import type { DetectNames } from './privacy/ner.ts';
import type { DocumentStore } from './store/documents.ts';

/** The part of an audit entry that the code handling the request decides. */
type AuditResult = Omit<
  RequestEntry,
  keyof Identity | 'runId' | 'timestamp' | 'action' | 'durationMs'
>;

declare module 'fastify' {
  interface FastifyRequest {
    user: Identity | null;
    startedAt: number;
    auditResult: AuditResult | null;
    /** The request was read and parsed, so a later error is not the client's. */
    isParsed: boolean;
  }
}

export interface ServerDeps {
  registry: Registry;
  audit: AuditLogger;
  store: DocumentStore;
  extractPages: ExtractPages;
  model: AnswerModel;
  /** Required: a missing name detector would silently mask fewer names. Tests pass `noNames`. */
  detectNames: DetectNames;
  /** Required, like `detectNames`. Tests pass `noEmbeddings` or a fake. */
  embed: Embed;
  /** The least cosine for a vector hit. */
  embeddingThreshold?: number;
}

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const BAD_REQUEST: AuditResult = { accessDecision: 'not_evaluated', outcome: 'bad_request' };

const userIdParam = z.string().trim().min(1);
// Strict, and never drops an empty ID: either would silently widen access.
const uploadQuery = z.strictObject({
  visibility: z.enum(['shared', 'reviewer']),
  allowedUserId: z
    .union([userIdParam, z.array(userIdParam)])
    .default([])
    .transform((ids) => [...new Set([ids].flat())]),
});

// Strict: ignoring a mistyped documentId would silently search everything.
const answerBody = z.strictObject({
  question: z.string().max(2000).refine((question) => question.trim() !== ''),
  documentId: z.string().min(1).optional(),
});

const ERROR_CODES: Record<number, string> = {
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { registry, audit, store, extractPages, model, detectNames, embed, embeddingThreshold } = deps;
  const server = Fastify({
    logger: false,
    requestTimeout: 120_000, // for receiving the request, not for handling it
    genReqId: () => `run-${randomUUID()}`, // request.id is the runId
    // Malformed URLs never reach setErrorHandler, and Fastify's default reply echoes the URL.
    frameworkErrors: sendError,
  });

  server.decorateRequest('user', null);
  server.decorateRequest('startedAt', 0);
  server.decorateRequest('auditResult', null);
  server.decorateRequest('isParsed', false);
  server.addHook('onRequest', async (request, reply) => {
    request.startedAt = performance.now();
    // Answered here, not in a 404 handler: that runs only after an unauthenticated body is read.
    if (request.is404) return send(request, reply, 404, 'not_found');
  });
  server.addHook('preHandler', async (request) => {
    request.isParsed = true;
  });
  server.setErrorHandler(sendError);

  /** Runs in onRequest, so nobody unauthenticated gets their body read. */
  async function authenticate(request: FastifyRequest, reply: FastifyReply) {
    const token = parseBearer(request.headers.authorization);
    request.user = token === null ? null : registry.resolve(token);
    if (request.user === null) return send(request, reply, 401, 'unauthorized');
  }

  const audited = (action: RequestEntry['action']) => ({
    // Not onResponse: that never fires if the client hangs up, which would skip the audit.
    onSend: async (request: FastifyRequest) => {
      try {
        audit.log(auditEntry(action, request));
      } catch {
        // No audit, no answer. Fastify sends this message as is, so it must stay constant.
        throw new Error('audit failed');
      }
    },
  });

  server.get('/health', () => ({ status: 'ok' }));

  // A plugin, so that the PDF parser applies to no other route.
  server.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/pdf', { parseAs: 'buffer' }, async (_: unknown, body: Buffer) => body);
    scope.post(
      '/documents',
      { ...audited('upload'), onRequest: [authenticate, checkUpload], bodyLimit: MAX_PDF_BYTES },
      upload,
    );
  });
  // A plugin, so that /documents is unaffected. Only the JSON parser is left.
  server.register(async (scope) => {
    scope.removeContentTypeParser('text/plain');
    scope.post('/answer', { ...audited('answer'), onRequest: authenticate }, answer);
  });

  /** Runs in onRequest, so a rejected upload's body is never read. */
  async function checkUpload(request: FastifyRequest, reply: FastifyReply) {
    if (request.user === null || !canUpload(request.user)) {
      request.auditResult = { accessDecision: 'denied', outcome: 'forbidden' };
      return send(request, reply, 403, 'forbidden');
    }
    if (!uploadQuery.safeParse(request.query).success) {
      request.auditResult = BAD_REQUEST;
      return send(request, reply, 400, 'bad_request');
    }
  }

  async function upload(request: FastifyRequest, reply: FastifyReply) {
    const { body, user } = request;
    if (user === null) throw new Error('unauthenticated'); // unreachable, narrows the type
    // Fastify skips the parser when there is neither a content type nor a body.
    if (!Buffer.isBuffer(body)) {
      request.auditResult = BAD_REQUEST;
      return send(request, reply, 415, 'unsupported_media_type');
    }
    if (body.subarray(0, 5).toString('latin1') !== '%PDF-') {
      request.auditResult = BAD_REQUEST;
      return send(request, reply, 400, 'bad_request');
    }

    request.auditResult = { accessDecision: 'allowed', outcome: 'error' };
    const { visibility, allowedUserId } = uploadQuery.parse(request.query);
    let documentId: string;
    let discardedPages: number;
    try {
      const pages = await extractPages(body);
      discardedPages = pages.filter((page) => page.discarded).length;
      const names = [];
      // One page after another: with other uploads, the model's work stays bounded (see ner.ts).
      for (const page of pages) names.push(await detectNames(normalizeText(page.text)));
      const meta = { visibility, allowedUserIds: allowedUserId, uploadedBy: user.userId };
      // Not searchable before its vectors exist; an embedding failure stores nothing.
      ({ documentId } = await store.addEmbedded(meta, pages, names, embed));
    } catch {
      // The error itself is dropped: its message could quote the document.
      return send(request, reply, 422, 'ingestion_failed');
    }
    request.auditResult = { accessDecision: 'allowed', outcome: 'indexed', documentIds: [documentId], discardedPages };
    return reply.code(201).send({ documentId });
  }

  async function answer(request: FastifyRequest, reply: FastifyReply) {
    const { body, user } = request;
    if (user === null) throw new Error('unauthenticated'); // unreachable, narrows the type
    // Fastify skips the parser when there is neither a content type nor a body.
    if (body === undefined) {
      request.auditResult = BAD_REQUEST;
      return send(request, reply, 415, 'unsupported_media_type');
    }
    const parsed = answerBody.safeParse(body);
    if (!parsed.success) {
      request.auditResult = BAD_REQUEST;
      return send(request, reply, 400, 'bad_request');
    }

    request.auditResult = { accessDecision: 'allowed', outcome: 'error' }; // if it throws
    const result = await answerQuestion({ store, model, detectNames, embed, embeddingThreshold }, user, parsed.data);
    if (result.status === 'not_found') {
      request.auditResult = { accessDecision: 'denied', outcome: 'not_found', ...result.audit };
      return send(request, reply, 404, 'not_found');
    }
    if (result.status === 'model_error' || result.status === 'error') {
      request.auditResult = { accessDecision: 'allowed', outcome: 'error', ...result.audit };
      return result.status === 'error'
        ? send(request, reply, 500, 'internal_error')
        : send(request, reply, 502, 'model_error');
    }
    const { status, answers, evidence } = result;
    request.auditResult = { accessDecision: 'allowed', outcome: status, ...result.audit };
    return { runId: request.id, status, answers, evidence };
  }

  return server;
}

function auditEntry(action: RequestEntry['action'], request: FastifyRequest): AuditEntry {
  const base = { runId: request.id, timestamp: new Date().toISOString() };
  if (request.user === null) return { ...base, userId: null, outcome: 'unauthorized' };

  return {
    ...base,
    ...request.user,
    action,
    ...(request.auditResult ?? { accessDecision: 'not_evaluated', outcome: 'error' }),
    // Not reply.elapsedTime: Fastify leaves it at 0 without a logger or an onResponse hook.
    durationMs: Math.round(performance.now() - request.startedAt),
  };
}

/** Never sends error.message: Fastify's messages can echo the URL or the body. */
function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const status =
    error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
  if (!request.isParsed && status >= 400 && status < 500) {
    request.auditResult ??= BAD_REQUEST; // the body could not be read or parsed
    return send(request, reply, status, ERROR_CODES[status] ?? 'bad_request');
  }
  return send(request, reply, 500, 'internal_error');
}

function send(request: FastifyRequest, reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error, runId: request.id });
}
