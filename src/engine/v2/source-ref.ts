import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { canonicalizePath, resolveRealOrExistingAncestor } from '../path-resolver';
import { isIgnoredDirName, loadWorkspaceIgnoreMatcher } from '../workspace-policy';
import { NotFoundError, ValidationError, WorkspaceBoundaryError } from './errors';

export { resolveRealOrExistingAncestor };

export interface ParsedSourceRef {
  filePath: string;
  hashPrefix: string;
  startOffset: number;
  endOffset: number;
}

export function shortHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 8);
}

export function shortHashFromFull(fullSha256: string): string {
  return fullSha256.slice(0, 8);
}

/**
 * Encodes a deterministic, hash-verified source reference string:
 * `ref:<hash8>:<startOffset>-<endOffset>@<relOrAbsPath>`
 */
export function formatSourceRef(
  filePath: string,
  hashPrefix: string,
  startOffset: number,
  endOffset: number
): string {
  const safeStart = Math.max(0, Math.trunc(startOffset));
  const safeEnd = Math.max(safeStart, Math.trunc(endOffset));
  return `ref:${hashPrefix.slice(0, 8)}:${safeStart}-${safeEnd}@${filePath.replace(/\\/g, '/')}`;
}

export function parseSourceRef(rawRef: string): ParsedSourceRef {
  const match = /^ref:([a-f0-9]{8}):(\d+)-(\d+)@(.+)$/i.exec(rawRef.trim());
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
    throw new ValidationError(`Invalid sourceRef format: "${rawRef}"`);
  }
  const startOffset = Number.parseInt(match[2], 10);
  const endOffset = Number.parseInt(match[3], 10);
  if (endOffset < startOffset) {
    throw new ValidationError(`Invalid sourceRef offset range: ${startOffset}-${endOffset}`);
  }
  return {
    hashPrefix: match[1].toLowerCase(),
    startOffset,
    endOffset,
    filePath: match[4],
  };
}

/**
 * Resolves a requested path against workspaceRoot and rejects path traversal or symlink escapes outside the workspace.
 */
export function resolvePathWithinWorkspace(workspaceRoot: string, requestedPath: string): string {
  const absRoot = resolveRealOrExistingAncestor(workspaceRoot);
  const lexicalCandidate = isAbsolute(requestedPath)
    ? canonicalizePath(requestedPath)
    : canonicalizePath(resolve(absRoot, requestedPath));
  const candidate = resolveRealOrExistingAncestor(lexicalCandidate);

  const rel = relative(absRoot, candidate);
  if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
    throw new WorkspaceBoundaryError(
      `Requested path "${requestedPath}" resolves outside workspace root "${absRoot}".`,
      { workspaceRoot: absRoot, requestedPath }
    );
  }
  return candidate;
}

/**
 * Resolves a file path when a monorepo sub-package root was requested:
 * tries resolving relative paths against `requestedRoot` first when it differs from `workspaceRoot`,
 * then enforces that the resulting path remains strictly inside `workspaceRoot`.
 */
export function resolveScopedPathWithinWorkspace(
  workspaceRoot: string,
  requestedRoot: string,
  requestedPath: string
): string {
  if (!isAbsolute(requestedPath) && canonicalizePath(requestedRoot) !== canonicalizePath(workspaceRoot)) {
    const subCandidate = canonicalizePath(resolve(requestedRoot, requestedPath));
    if (existsSync(subCandidate)) {
      return resolvePathWithinWorkspace(workspaceRoot, subCandidate);
    }
  }
  return resolvePathWithinWorkspace(workspaceRoot, requestedPath);
}

/**
 * Resolves a requested path within a workspace, falling back to an unambiguous
 * package-relative match in the SQLite index (e.g. `app/pages/index.vue` -> `web/app/pages/index.vue`).
 */
export function resolveIndexedPathWithinWorkspace(
  db: Database,
  workspaceRoot: string,
  requestedRoot: string,
  requestedPath: string
): string {
  const candidate = resolveScopedPathWithinWorkspace(workspaceRoot, requestedRoot, requestedPath);
  if (existsSync(candidate) || isAbsolute(requestedPath)) {
    return candidate;
  }

  const normRel = requestedPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normRel) return candidate;

  const indexedRows = db
    .query('SELECT path FROM files WHERE rel_path = ?')
    .all(normRel) as Array<{ path: string }>;
  const indexedMatches = [...new Set(indexedRows.map((r) => r.path).filter((p) => existsSync(p)))];
  if (indexedMatches.length === 1) {
    return resolvePathWithinWorkspace(workspaceRoot, indexedMatches[0]!);
  }

  const pkgRows = db.query('SELECT root_path FROM packages').all() as Array<{ root_path: string }>;
  const pkgMatches: string[] = [];
  for (const pkg of pkgRows) {
    const pkgCandidate = canonicalizePath(resolve(pkg.root_path, normRel));
    if (existsSync(pkgCandidate)) {
      pkgMatches.push(pkgCandidate);
    }
  }
  const uniquePkgMatches = [...new Set(pkgMatches)];
  if (uniquePkgMatches.length === 1) {
    return resolvePathWithinWorkspace(workspaceRoot, uniquePkgMatches[0]!);
  }

  return candidate;
}

/**
 * Builds a deterministic NotFoundError explaining why an existing or missing
 * workspace file is absent from the indexed graph (e.g. ignored directory or ignore file).
 */
export function createUnindexedFileNotFoundError(absRoot: string, targetFile: string): NotFoundError {
  if (!existsSync(targetFile)) {
    return new NotFoundError(`File not found: "${targetFile}"`);
  }
  const rel = relative(absRoot, targetFile).replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = rel.split('/').slice(0, -1);
  const ignoredDir = segments.find((seg) => isIgnoredDirName(seg));
  if (ignoredDir) {
    return new NotFoundError(
      `File "${rel}" is not indexed because it is inside ignored directory "${ignoredDir}/" (use read_slice for direct source access).`
    );
  }
  if (rel && !rel.startsWith('..') && loadWorkspaceIgnoreMatcher(absRoot).ignores(rel)) {
    return new NotFoundError(
      `File "${rel}" is not indexed because it matches .gitignore or .strataignore (use read_slice for direct source access).`
    );
  }
  return new NotFoundError(
    `File is not indexed as a supported source file: "${targetFile}" (use read_slice for direct source access).`
  );
}
