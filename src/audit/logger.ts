import type { Identity } from '../auth/registry.ts';
import type { ProtectedType } from '../privacy/detector.ts';

type PageRef = { documentId: string; page: number };

export type UnauthorizedEntry = {
  runId: string;
  timestamp: string;
  userId: null;
  outcome: 'unauthorized';
};

export type RequestEntry = Identity & {
  runId: string;
  timestamp: string;
  action: 'upload' | 'answer';
  accessDecision: 'allowed' | 'denied' | 'not_evaluated';
  outcome:
    | 'indexed'
    | 'answered'
    | 'needs_review'
    | 'forbidden'
    | 'not_found'
    | 'bad_request'
    | 'error';
  durationMs: number;
  documentIds?: string[];
  citedPages?: PageRef[];
  restored?: ({ placeholder: string } & (PageRef | { source: 'question' }))[];
  maskedCounts?: Record<ProtectedType, number>;
  modelCalled?: boolean;
  discardedPages?: number;
  reason?: 'too_many_protected_values';
};

export type AuditEntry = UnauthorizedEntry | RequestEntry;

export interface AuditLogger {
  log(entry: AuditEntry): void;
}

const writeToStdout = (line: string): void => void process.stdout.write(`${line}\n`);

/** `write` receives one JSON line without a trailing newline. */
export function createAuditLogger(write: (line: string) => void = writeToStdout): AuditLogger {
  return { log: (entry) => write(JSON.stringify(auditLine(entry))) };
}

/** Copies known fields only (SPEC §8): anything else on the entry is dropped, at every level. */
function auditLine(entry: AuditEntry): object {
  const { runId, timestamp } = entry;
  if (entry.userId === null) {
    return { type: 'audit', runId, timestamp, userId: null, outcome: 'unauthorized' };
  }
  const { maskedCounts } = entry;
  return {
    type: 'audit',
    runId,
    timestamp,
    userId: entry.userId,
    role: entry.role,
    action: entry.action,
    accessDecision: entry.accessDecision,
    outcome: entry.outcome,
    durationMs: entry.durationMs,
    documentIds: entry.documentIds,
    citedPages: entry.citedPages?.map(({ documentId, page }) => ({ documentId, page })),
    restored: entry.restored?.map((item) =>
      'source' in item
        ? { placeholder: item.placeholder, source: 'question' }
        : { placeholder: item.placeholder, documentId: item.documentId, page: item.page },
    ),
    maskedCounts: maskedCounts && {
      name: maskedCounts.name,
      number: maskedCounts.number,
      amount: maskedCounts.amount,
      email: maskedCounts.email,
    },
    modelCalled: entry.modelCalled,
    discardedPages: entry.discardedPages,
    reason: entry.reason,
  };
}
