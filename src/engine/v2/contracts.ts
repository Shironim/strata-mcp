import type { Database } from 'bun:sqlite';
import type { SemanticProjectPool } from './semantic';
import type { WorkspaceSyncCoordinator } from './sync-coordinator';

export const STRATA_ENVELOPE_SCHEMA_VERSION = '2.1';

export type VerificationTier = 'graph' | 'semantic' | 'syntax-fallback';

export interface OmissionRecord {
  code: string;
  filePath: string;
  line: number;
  column: number;
  reason: string;
  sourceRef?: string;
}

export interface DiagnosticRecord {
  code: string;
  message: string;
  filePath?: string;
}

export interface PaginationMeta {
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface QueryEnvelope<TData> {
  schemaVersion?: string;
  scope: string;
  verification: VerificationTier;
  workspaceRevision?: string;
  data: TData;
  pagination?: PaginationMeta;
  omissions: OmissionRecord[];
  diagnostics: DiagnosticRecord[];
}

export function createQueryEnvelope<TData>(
  envelope: Omit<QueryEnvelope<TData>, 'schemaVersion'>
): QueryEnvelope<TData> {
  return {
    schemaVersion: STRATA_ENVELOPE_SCHEMA_VERSION,
    ...envelope,
  };
}

export interface ServiceRuntimeOptions {
  db?: Database;
  dbFilename?: string;
  requestedRoot?: string;
  semanticPool?: SemanticProjectPool;
  syncCoordinator?: WorkspaceSyncCoordinator;
  /** Skip automatic incremental sync before querying (useful when caller already synced). */
  skipSync?: boolean;
  /** Optional workspaceRevision snapshot guard; throws StaleRevisionError on mismatch. */
  expectedRevision?: string;
}

/**
 * Pure cursor encoder/decoder for deterministic offset pagination, optionally bound to workspaceRevision.
 */
export function encodeOffsetCursor(offset: number, workspaceRevision?: string): string {
  const safeOffset = Math.max(0, Math.trunc(offset));
  return workspaceRevision ? `o_${safeOffset}@${workspaceRevision}` : `o_${safeOffset}`;
}

export function decodeCursorMetadata(cursor?: string): { offset: number; revision?: string; invalid?: boolean } {
  if (!cursor) return { offset: 0 };
  const match = /^o_(\d+)(?:@(.+))?$/.exec(cursor.trim());
  if (!match?.[1]) return { offset: 0, invalid: true };
  const parsed = Number.parseInt(match[1], 10);
  const offset = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  const revision = match[2]?.trim() || undefined;
  return { offset, revision };
}

export function decodeOffsetCursor(cursor?: string): number {
  return decodeCursorMetadata(cursor).offset;
}

/**
 * Pure pagination helper used uniformly across all services (SSOT).
 * Emits a `STALE_CURSOR` diagnostic when a cursor's revision mismatches the active workspaceRevision,
 * and `INVALID_CURSOR` when a non-empty cursor is malformed.
 */
export function paginateItems<T>(
  items: readonly T[],
  limit: number,
  cursor?: string,
  workspaceRevision?: string,
  diagnostics?: DiagnosticRecord[]
): { page: T[]; pagination: PaginationMeta } {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const { offset, revision: cursorRevision, invalid } = decodeCursorMetadata(cursor);
  if (invalid && diagnostics) {
    diagnostics.push({
      code: 'INVALID_CURSOR',
      message: `Malformed pagination cursor "${cursor}"; falling back to page 1 (offset 0).`,
    });
  }
  if (cursorRevision && workspaceRevision && cursorRevision !== workspaceRevision && diagnostics) {
    diagnostics.push({
      code: 'STALE_CURSOR',
      message: `Pagination cursor revision "${cursorRevision}" does not match current workspace revision "${workspaceRevision}"; re-query from page 1 for a consistent snapshot.`,
    });
  }
  const page = items.slice(offset, offset + safeLimit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < items.length;

  return {
    page,
    pagination: {
      total: items.length,
      limit: safeLimit,
      offset,
      hasMore,
      nextCursor: hasMore ? encodeOffsetCursor(nextOffset, workspaceRevision) : null,
    },
  };
}
