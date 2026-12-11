import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { canUpload } from './access/policy.ts';
import type { AuditEntry, AuditLogger, RequestEntry } from './audit/logger.ts';
import { parseBearer, type Identity, type Registry } from './auth/registry.ts';
import { NotImplementedError, type ExtractPages, type Page } from './ingest/extractPages.ts';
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
  }
}

export interface ServerDeps {
  registry: Registry;
  audit: AuditLogger;
  store: DocumentStore;
  extractPages: ExtractPages;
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

const ERROR_CODES: Record<number, string> = {
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { registry, audit, store, extractPages } = deps;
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
  server.addHook('onRequest', async (request, reply) => {
    request.startedAt = performance.now();
    // Answered here, not in a 404 handler: that runs only after an unauthenticated body is read.
    if (request.is404) return send(request, reply, 404, 'not_found');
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
  server.post('/answer', { ...audited('answer'), onRequest: authenticate }, notImplemented);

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
    let pages: Page[];
    try {
      pages = await extractPages(body);
    } catch (error) {
      // The error itself is dropped: its message could quote the document.
      return error instanceof NotImplementedError
        ? send(request, reply, 501, 'not_implemented')
        : send(request, reply, 422, 'ingestion_failed');
    }

    const { visibility, allowedUserId } = uploadQuery.parse(request.query);
    const { documentId } = store.add(
      { visibility, allowedUserIds: allowedUserId, uploadedBy: user.userId },
      pages,
    );
    request.auditResult = { accessDecision: 'allowed', outcome: 'indexed', documentIds: [documentId] };
    return reply.code(201).send({ documentId });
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

// Temporary: replaced in phase 6.
function notImplemented(request: FastifyRequest, reply: FastifyReply) {
  request.auditResult = { accessDecision: 'allowed', outcome: 'error' };
  return send(request, reply, 501, 'not_implemented');
}

/** Never sends error.message: Fastify's messages can echo the URL or the body. */
function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const status =
    error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
  if (status >= 400 && status < 500) {
    request.auditResult ??= BAD_REQUEST; // the body could not be read or parsed
    return send(request, reply, status, ERROR_CODES[status] ?? 'bad_request');
  }
  return send(request, reply, 500, 'internal_error');
}

function send(request: FastifyRequest, reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error, runId: request.id });
}
