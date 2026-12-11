import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { AuditEntry, AuditLogger, RequestEntry } from './audit/logger.ts';
import { parseBearer, type Identity, type Registry } from './auth/registry.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user: Identity | null;
    startedAt: number;
  }
}

export interface ServerDeps {
  registry: Registry;
  audit: AuditLogger;
}

const ERROR_CODES: Record<number, string> = {
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};

export function buildServer({ registry, audit }: ServerDeps): FastifyInstance {
  const server = Fastify({
    logger: false,
    requestTimeout: 120_000, // for receiving the request, not for handling it
    genReqId: () => `run-${randomUUID()}`, // request.id is the runId
    // Malformed URLs never reach setErrorHandler, and Fastify's default reply echoes the URL.
    frameworkErrors: sendError,
  });

  server.decorateRequest('user', null);
  server.decorateRequest('startedAt', 0);
  server.addHook('onRequest', async (request, reply) => {
    request.startedAt = Date.now();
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
    onRequest: authenticate,
    // Not onResponse: that never fires if the client hangs up, which would skip the audit.
    onSend: async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        audit.log(auditEntry(action, request, reply));
      } catch {
        // No audit, no answer. Fastify sends this message as is, so it must stay constant.
        throw new Error('audit failed');
      }
    },
  });

  server.get('/health', () => ({ status: 'ok' }));
  server.post('/documents', audited('upload'), notImplemented);
  server.post('/answer', audited('answer'), notImplemented);

  return server;
}

function auditEntry(
  action: RequestEntry['action'],
  request: FastifyRequest,
  reply: FastifyReply,
): AuditEntry {
  const base = { runId: request.id, timestamp: new Date(request.startedAt).toISOString() };
  if (request.user === null) return { ...base, userId: null, outcome: 'unauthorized' };

  const rejected = reply.statusCode < 500; // body parsing failed: 400, 413 or 415
  return {
    ...base,
    ...request.user,
    action,
    accessDecision: rejected ? 'not_evaluated' : 'allowed',
    outcome: rejected ? 'bad_request' : 'error',
    durationMs: Math.round(reply.elapsedTime), // monotonic
  };
}

// Temporary: replaced in phases 2 and 6.
function notImplemented(request: FastifyRequest, reply: FastifyReply) {
  return send(request, reply, 501, 'not_implemented');
}

/** Never sends error.message: Fastify's messages can echo the URL or the body. */
function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const status =
    error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
  if (status >= 400 && status < 500) {
    return send(request, reply, status, ERROR_CODES[status] ?? 'bad_request');
  }
  return send(request, reply, 500, 'internal_error');
}

function send(request: FastifyRequest, reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error, runId: request.id });
}
