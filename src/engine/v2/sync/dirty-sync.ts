import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { extname } from 'node:path';
import { ANALYSIS_FINGERPRINT } from '../../../version';
import { getDefaultPluginRegistry } from '../../../contracts/plugin-registry';
import { canonicalizePath } from '../../path-resolver';
import { scanPackageRouteManifest } from './package-routes';
import type { RouteManifestResult } from '../../../types';
import { defaultWarmDbPool } from '../schema-v3';
import { defaultSemanticPool } from '../semantic';
import { extractTier1File } from '../symbol-extractor';
import {
  discoverWorkspacePackages,
  matchOwningPackage,
  type WorkspacePackageInfo,
} from '../workspace-packages';
import { persistSyncBatch } from './db-writer';
import { getMeta, getWorkspaceRevision, refreshWorkspaceRevision, type RevisionDeltaEntry } from './revision';
import type {
  DirtySyncFileCache,
  ExtractedBatchItem,
  FastSyncOptions,
  FastSyncStats,
} from './types';

/**
 * O(|dirtyPaths|) targeted incremental sync driven by the MCP file watcher.
 * Updates only the specified changed/added/deleted files and applies incremental FTS5 updates
 * without walking the workspace directory tree.
 */
export async function executeDirtySyncV3(
  workspaceRoot: string,
  dirtyPaths: readonly string[],
  options: FastSyncOptions = {},
  fileCache?: DirtySyncFileCache,
  fallbackFullSync?: (root: string, opts: FastSyncOptions) => Promise<FastSyncStats>
): Promise<FastSyncStats> {
  const start = performance.now();
  const absRoot = canonicalizePath(workspaceRoot);
  const db = options.db ?? defaultWarmDbPool.get(absRoot, options);

  if (getMeta(db, 'engine_fingerprint') !== ANALYSIS_FINGERPRINT && fallbackFullSync) {
    return fallbackFullSync(absRoot, { ...options, force: true });
  }

  const allPackages = discoverWorkspacePackages(absRoot);
  const pkgRows = db.query('SELECT id, package_key FROM packages').all() as Array<{
    id: number;
    package_key: string;
  }>;
  const pkgIdByKey = new Map<string, number>();
  for (const r of pkgRows) pkgIdByKey.set(r.package_key, r.id);

  // If workspace packages aren't initialized in DB yet, fall back to full sync
  for (const pkg of allPackages) {
    if (!pkgIdByKey.has(pkg.packageKey)) {
      if (fallbackFullSync) return fallbackFullSync(absRoot, options);
      break;
    }
  }

  const supportedExts = getDefaultPluginRegistry().supportedExtensions();
  let knownFiles: Set<string>;
  let fileIdByPath: Map<string, number>;
  if (fileCache) {
    knownFiles = fileCache.knownFiles;
    fileIdByPath = fileCache.fileIdByPath;
  } else {
    knownFiles = new Set<string>();
    fileIdByPath = new Map<string, number>();
    const allFileRows = db.query('SELECT id, path FROM files').all() as Array<{
      id: number;
      path: string;
    }>;
    for (const r of allFileRows) {
      knownFiles.add(r.path);
      fileIdByPath.set(r.path, r.id);
    }
  }

  const uniqueDirty = new Set<string>();
  for (const raw of dirtyPaths) {
    const ext = extname(raw).toLowerCase();
    if (!supportedExts.has(ext)) continue;
    uniqueDirty.add(canonicalizePath(raw));
  }

  const selectFileMeta = db.prepare(
    'SELECT id, package_id, mtime, size, content_hash FROM files WHERE path = ?'
  );

  const deletedFileIds: number[] = [];
  const deletedPaths: string[] = [];
  const affectedPkgIds = new Set<number>();
  const invalidatedFilePaths = new Set<string>();
  const toParse: Array<{
    filePath: string;
    pkg: WorkspacePackageInfo;
    pkgId: number;
    mtime: number;
    size: number;
    prev?: { id: number; package_id: number; mtime: number; size: number; content_hash: string };
  }> = [];
  let unchanged = 0;

  for (const filePath of uniqueDirty) {
    const owner = matchOwningPackage(filePath, allPackages);
    if (!owner) continue;
    const pkgId = pkgIdByKey.get(owner.packageKey);
    if (pkgId === undefined) continue;

    const prev = (selectFileMeta.get(filePath) as
      | { id: number; package_id: number; mtime: number; size: number; content_hash: string }
      | null) ?? undefined;

    let st: Awaited<ReturnType<typeof fs.stat>> | null = null;
    try {
      st = await fs.stat(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (prev) {
          deletedFileIds.push(prev.id);
          deletedPaths.push(filePath);
          affectedPkgIds.add(prev.package_id);
          knownFiles.delete(filePath);
          fileIdByPath.delete(filePath);
          invalidatedFilePaths.add(filePath);
        }
        continue;
      }
      throw err;
    }

    if (!st.isFile()) continue;
    knownFiles.add(filePath);

    const mtime = Math.trunc(st.mtimeMs);
    const size = st.size;
    if (!options.force && prev && prev.mtime === mtime && prev.size === size) {
      unchanged++;
      continue;
    }

    toParse.push({ filePath, pkg: owner, pkgId, mtime, size, prev });
  }

  const importCache = new Map<string, string | undefined>();
  const extractedBatch: ExtractedBatchItem[] = [];
  let added = 0;
  let modified = 0;
  const mtimeOnlyUpdates: Array<{ id: number; mtime: number; size: number }> = [];

  for (const item of toParse) {
    let content: string;
    try {
      content = await fs.readFile(item.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (item.prev) {
          deletedFileIds.push(item.prev.id);
          deletedPaths.push(item.filePath);
          affectedPkgIds.add(item.prev.package_id);
          knownFiles.delete(item.filePath);
          fileIdByPath.delete(item.filePath);
          invalidatedFilePaths.add(item.filePath);
        }
        continue;
      }
      throw err;
    }

    const contentHash = createHash('sha256').update(content).digest('hex');
    if (!options.force && item.prev && item.prev.content_hash === contentHash) {
      mtimeOnlyUpdates.push({ id: item.prev.id, mtime: item.mtime, size: item.size });
      unchanged++;
      continue;
    }

    const extracted = extractTier1File(
      item.filePath,
      content,
      item.pkg,
      allPackages,
      contentHash,
      importCache,
      knownFiles
    );
    if (!extracted) continue;

    if (!item.prev) added++;
    else modified++;

    affectedPkgIds.add(item.pkgId);
    invalidatedFilePaths.add(item.filePath);
    extractedBatch.push({
      result: extracted,
      pkgId: item.pkgId,
      mtime: item.mtime,
      size: item.size,
      isNew: !item.prev,
    });
  }

  const routesByPkg = new Map<number, RouteManifestResult>();
  if (affectedPkgIds.size > 0) {
    for (const pkg of allPackages) {
      const pkgId = pkgIdByKey.get(pkg.packageKey);
      if (pkgId === undefined || !affectedPkgIds.has(pkgId)) continue;
      if (pkg.router && pkg.router !== 'none') {
        try {
          const manifest = await scanPackageRouteManifest(pkg);
          routesByPkg.set(pkgId, manifest);
        } catch (err) {
          process.stderr.write(
            `[strata-telemetry WARN] ${JSON.stringify({
              timestamp: new Date().toISOString(),
              server: 'strata',
              event: 'route_scan_failed',
              package: pkg.packageKey,
              message: err instanceof Error ? err.message : String(err),
            })}\n`
          );
        }
      }
    }
  }

  let workspaceRevision = getWorkspaceRevision(db);
  if (
    extractedBatch.length > 0 ||
    deletedFileIds.length > 0 ||
    mtimeOnlyUpdates.length > 0 ||
    !workspaceRevision
  ) {
    db.transaction(() => {
      if (mtimeOnlyUpdates.length > 0) {
        const updateMtimeStmt = db.prepare('UPDATE files SET mtime = ?, size = ? WHERE id = ?');
        for (const u of mtimeOnlyUpdates) {
          updateMtimeStmt.run(u.mtime, u.size, u.id);
        }
      }
      if (extractedBatch.length > 0 || deletedFileIds.length > 0) {
        persistSyncBatch(db, {
          deletedFileIds,
          extractedBatch,
          fileIdByPath,
          useFullFtsRebuild: false,
          loadAllFilesForEdges: false,
        });

        if (routesByPkg.size > 0) {
          const clearPkgRoutesStmt = db.prepare('DELETE FROM routes WHERE package_id = ?');
          const insertRouteStmt = db.prepare(`
            INSERT OR REPLACE INTO routes(package_id, url_path, file_id, route_type, params_json, handlers_json, layout_chain_json)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          for (const [pkgId, manifest] of routesByPkg.entries()) {
            clearPkgRoutesStmt.run(pkgId);
            for (const route of manifest.routes) {
              const canonicalFile = canonicalizePath(route.filePath);
              const fileId = fileIdByPath.get(canonicalFile);
              if (!fileId) continue;
              insertRouteStmt.run(
                pkgId,
                route.path,
                fileId,
                route.type ?? 'page',
                route.params ? JSON.stringify(route.params) : null,
                route.handlers ? JSON.stringify(route.handlers) : null,
                route.layouts ? JSON.stringify(route.layouts) : null
              );
            }
          }
        }

        db.run("DELETE FROM meta WHERE key = 'git_clean_head'");
      }
      if (extractedBatch.length > 0 || deletedFileIds.length > 0 || !workspaceRevision) {
        const deltaEntries: RevisionDeltaEntry[] = [
          ...extractedBatch.map((b) => ({
            path: b.result.filePath,
            contentHash: b.result.contentHash,
          })),
          ...deletedPaths.map((p) => ({ path: p })),
        ];
        workspaceRevision = refreshWorkspaceRevision(
          db,
          ANALYSIS_FINGERPRINT,
          undefined,
          false,
          deltaEntries
        );
      }
    }).immediate();
  }

  const semanticPool = options.semanticPool ?? defaultSemanticPool;
  for (const filePath of invalidatedFilePaths) {
    semanticPool.invalidateFile(filePath);
  }

  const totals = db
    .query('SELECT (SELECT count(*) FROM symbols) AS s, (SELECT count(*) FROM symbol_edges) AS e')
    .get() as { s: number; e: number };

  return {
    mode: 'watcher-dirty',
    packagesSynced: allPackages.length,
    added,
    modified,
    unchanged,
    deleted: deletedFileIds.length,
    symbolsIndexed: totals.s,
    edgesIndexed: totals.e,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
    workersUsed: 1,
    workspaceRevision,
  };
}
