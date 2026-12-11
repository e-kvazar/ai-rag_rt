import type { Identity } from '../auth/registry.ts';

export type Visibility = 'shared' | 'reviewer';

export interface AccessRule {
  readonly visibility: Visibility;
  /** Empty means no allowlist. */
  readonly allowedUserIds: readonly string[];
}

const READABLE: Record<Identity['role'], readonly Visibility[]> = {
  reviewer: ['shared', 'reviewer'],
  operator: ['shared'],
};

export function canUpload(user: Identity): boolean {
  return user.role === 'reviewer';
}

export function canAccess(user: Identity, doc: AccessRule): boolean {
  return (
    READABLE[user.role].includes(doc.visibility) &&
    (doc.allowedUserIds.length === 0 || doc.allowedUserIds.includes(user.userId))
  );
}
