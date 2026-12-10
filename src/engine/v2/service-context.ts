import type { Database } from 'bun:sqlite';
import { canonicalizePath } from '../path-resolver';
import type { ServiceRuntimeOptions } from './contracts';
import { StaleRevisionError } from './errors';
import { getWorkspaceRevision, type FastSyncStats } from './fast-sync';
import { defaultWarmDbPool } from './schema-v3';
import { defaultSyncCoordinator } from './sync-coordinator';
import { resolveMonorepoScope } from './workspace-packages';

export interface ResolvedServiceWorkspace {
  absRoot: string;
  requestedRoot: string;
  impliedPackageKey?: string;
  effectivePackageKey?: string;
  db: Database;
  syncStats?: FastSyncStats;
  workspaceRevision: string | undefined;
}

/**
 * Shared bootstrap for Engine v2 query services:
 * resolves monorepo scope, acquires a warm SQLite handle, runs optional sync,
 * and reads the current workspace revision.
 */
export async function openSyncedWorkspaceDb(
  workspaceRoot: string,
  options: ServiceRuntimeOptions & {
    packageKey?: string;
    forceSync?: boolean;
    syncPackageScoped?: boolean;
  } = {}
): Promise<ResolvedServiceWorkspace> {
  const monorepoScope = options.db
    ? {
        workspaceRoot: canonicalizePath(workspaceRoot),
        requestedRoot: canonicalizePath(options.requestedRoot ?? workspaceRoot),
        impliedPackageKey: undefined,
      }
    : resolveMonorepoScope(workspaceRoot);
  const absRoot = monorepoScope.workspaceRoot;
  const effectivePackageKey = options.packageKey ?? monorepoScope.impliedPackageKey;
  const db = options.db ?? defaultWarmDbPool.get(absRoot, { dbFilename: options.dbFilename });

  let syncStats: FastSyncStats | undefined;
  const coordinator = options.syncCoordinator ?? defaultSyncCoordinator;
  if (!options.skipSync) {
    syncStats = await coordinator.ensureSynced(absRoot, {
      db,
      ...(options.dbFilename ? { dbFilename: options.dbFilename } : {}),
      ...(options.semanticPool ? { semanticPool: options.semanticPool } : {}),
      ...(options.syncPackageScoped ? { packageKey: effectivePackageKey } : {}),
      ...(options.forceSync ? { force: true } : {}),
    });
  }

  const workspaceRevision = getWorkspaceRevision(db);
  assertExpectedRevision(options.expectedRevision, workspaceRevision);
  return {
    absRoot,
    requestedRoot: monorepoScope.requestedRoot,
    impliedPackageKey: monorepoScope.impliedPackageKey,
    effectivePackageKey,
    db,
    syncStats,
    workspaceRevision,
  };
}

/**
 * Verifies an optional `expectedRevision` snapshot token against the current workspace revision.
 */
export function assertExpectedRevision(
  expectedRevision: string | undefined,
  currentRevision: string | undefined
): void {
  const expected = expectedRevision?.trim();
  if (!expected) return;
  if (!currentRevision || expected !== currentRevision) {
    throw new StaleRevisionError(
      `Workspace revision changed (expected "${expected}", actual "${currentRevision ?? 'unindexed'}"). Re-orient or re-query to refresh your snapshot.`,
      { expectedRevision: expected, currentRevision: currentRevision ?? null }
    );
  }
}

/**
 * Parses a nullable JSON string safely, returning `fallback` on null/empty/malformed input.
 */
export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Normalizes a relative path prefix to forward slashes without leading slashes.
 */
export function normalizeRelPrefix(prefix: string | undefined): string | null {
  if (!prefix) return null;
  const normalized = prefix.replace(/\\/g, '/').replace(/^\/+/, '');
  return normalized.length > 0 ? normalized : null;
}
