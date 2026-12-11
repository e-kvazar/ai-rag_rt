import { expect, test } from 'vitest';
import { createAuditLogger, type AuditEntry } from '../../src/audit/logger.ts';

function logged(entry: AuditEntry): unknown {
  const lines: string[] = [];
  createAuditLogger((line) => lines.push(line)).log(entry);
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain('\n');
  return JSON.parse(lines[0]!);
}

const base = { runId: 'run-1', timestamp: '2026-01-01T00:00:00.000Z' };
const minimal = {
  ...base,
  userId: 'rev-201',
  role: 'reviewer',
  action: 'answer',
  accessDecision: 'allowed',
  outcome: 'answered',
  durationMs: 5,
} as const;

test('a 401 entry keeps only the minimal fields', () => {
  const extra = { role: 'reviewer', token: 'SECRET' };
  expect(logged({ ...base, userId: null, outcome: 'unauthorized', ...extra })).toEqual({
    type: 'audit',
    ...base,
    userId: null,
    outcome: 'unauthorized',
  });
});

test('optional fields are omitted when absent', () => {
  expect(logged(minimal)).toEqual({ type: 'audit', ...minimal });
});

test('extra fields are dropped at every level', () => {
  const full = {
    ...minimal,
    documentIds: ['doc-1'],
    discardedPages: 2,
    citedPages: [{ documentId: 'doc-1', page: 1 }],
    restored: [
      { placeholder: '[amount-1]', documentId: 'doc-1', page: 1 },
      { placeholder: '[name-1]', source: 'question' as const },
    ],
    maskedCounts: { name: 1, number: 0, amount: 1, email: 2 },
    modelCalled: true,
    reason: 'too_many_protected_values' as const,
  };
  const extra = { original: 'SECRET' };
  const dirty = {
    ...full,
    ...extra,
    citedPages: full.citedPages.map((item) => ({ ...item, ...extra })),
    restored: full.restored.map((item) => ({ ...item, ...extra })),
    maskedCounts: { ...full.maskedCounts, ...extra },
  };
  expect(logged(dirty)).toEqual({ type: 'audit', ...full });
});
