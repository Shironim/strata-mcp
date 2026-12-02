import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { extname } from 'node:path';
import { ANALYSIS_FINGERPRINT } from '../../version';
import { defaultPluginRegistry } from '../../plugins';
import { canonicalizePath } from '../path-resolver';
import { iterateFiles } from '../collector';
import { scanRoutes } from '../routes';
import { defaultWarmDbPool } from './schema-v3';
import {
  discoverWorkspacePackages,
  type WorkspacePackageInfo,
} from './workspace-packages';
import { extractTier1File } from './symbol-extractor';
import { DEFAULT_PARALLEL_PARSE_THRESHOLD, parseFilesInWorkerPool } from './parse-pool';
import { persistSyncBatch } from './sync/db-writer';
import { executeDirtySyncV3 } from './sync/dirty-sync';
import {
  computeGitStateFingerprint,
  getMeta,
  getWorkspaceRevision,
  refreshWorkspaceRevision,
  setMeta,
} from './sync/revision';
import type {
  DirtySyncFileCache,
  ExtractedBatchItem,
  FastSyncOptions,
  FastSyncStats,
  SyncProgressEvent,
  SyncProgressStage,
} from './sync/types';

export { getWorkspaceRevision };
export type {
  DirtySyncFileCache,
  FastSyncOptions,
  FastSyncStats,
  SyncProgressEvent,
  SyncProgressStage,
};

/**
 * Incremental Index Sync for SQLite Schema v3:
 * - Clean git HEAD fast path (zero filesystem walk when working tree is clean).
 * - Scoped package sync with (mtime, size) skip before reading/hashing file bytes.
 * - Atomic SQLite transaction updating packages, files, symbols, symbol_edges, routes, and FTS5.
 */
export async function syncWorkspaceV3(
  workspaceRoot: string,
  options: FastSyncOptions = {}
): Promise<FastSyncStats> {
  const start = performance.now();
  const absRoot = canonicalizePath(workspaceRoot);
  const db = options.db ?? defaultWarmDbPool.get(absRoot, options);

  const engineChanged = getMeta(db, 'engine_fingerprint') !== ANALYSIS_FINGERPRINT;
  const effectiveForce = Boolean(options.force) || engineChanged;
  const effectivePackageKey = engineChanged ? undefined : options.packageKey;

  const allPackages = discoverWorkspacePackages(absRoot);
  const targetPackages = effectivePackageKey
    ? allPackages.filter((p) => p.packageKey === effectivePackageKey)
    : allPackages;

  const pkgFingerprint = createHash('sha256')
    .update(JSON.stringify(allPackages.map((p) => [p.packageKey, p.manifestHash])))
    .digest('hex');

  // Level 0: Clean Git HEAD fast-path (only when syncing full workspace, engine unchanged, and not forced)
  if (!effectiveForce && !effectivePackageKey) {
    const gitState = computeGitStateFingerprint(absRoot);
    const existingRevision = getWorkspaceRevision(db);
    if (
      gitState &&
      existingRevision &&
      getMeta(db, 'git_clean_head') === gitState &&
      getMeta(db, 'packages_fingerprint') === pkgFingerprint
    ) {
      const counts = db
        .query(
          'SELECT (SELECT count(*) FROM files) AS f, (SELECT count(*) FROM symbols) AS s, (SELECT count(*) FROM symbol_edges) AS e'
        )
        .get() as { f: number; s: number; e: number };
      return {
        mode: 'git-fast-path',
        packagesSynced: targetPackages.length,
        added: 0,
        modified: 0,
        unchanged: counts.f,
        deleted: 0,
        symbolsIndexed: counts.s,
        edgesIndexed: counts.e,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
        workspaceRevision: existingRevision,
      };
    }
  }

  const supportedExts = defaultPluginRegistry.supportedExtensions();
  const emitProgress = options.onProgress;

  // Upsert discovered packages first
  const pkgIdByKey = new Map<string, number>();
  let deletedPkgCount = 0;
  db.transaction(() => {
    const upsertPkg = db.prepare(`
      INSERT INTO packages(package_key, name, root_path, tsconfig_path, framework, router, exports_json, manifest_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(package_key) DO UPDATE SET
        name = excluded.name,
        root_path = excluded.root_path,
        tsconfig_path = excluded.tsconfig_path,
        framework = excluded.framework,
        router = excluded.router,
        exports_json = excluded.exports_json,
        manifest_hash = excluded.manifest_hash
    `);
    const selectPkgId = db.prepare('SELECT id FROM packages WHERE package_key = ?');

    for (const pkg of allPackages) {
      upsertPkg.run(
        pkg.packageKey,
        pkg.name,
        pkg.rootPath,
        pkg.tsconfigPath,
        pkg.framework,
        pkg.router,
        JSON.stringify(pkg.exportsMap),
        pkg.manifestHash
      );
      const row = selectPkgId.get(pkg.packageKey) as { id: number };
      pkgIdByKey.set(pkg.packageKey, row.id);
    }

    // Remove packages that no longer exist on disk (only on full workspace sync)
    if (!effectivePackageKey) {
      const validKeys = new Set(allPackages.map((p) => p.packageKey));
      const existingPkgs = db.query('SELECT id, package_key FROM packages').all() as Array<{
        id: number;
        package_key: string;
      }>;
      const delPkg = db.prepare('DELETE FROM packages WHERE id = ?');
      for (const row of existingPkgs) {
        if (!validKeys.has(row.package_key)) {
          delPkg.run(row.id);
          deletedPkgCount++;
        }
      }
    }
  }).immediate();

  // Load existing file metadata for target packages
  const existingFiles = new Map<
    string,
    { id: number; mtime: number; size: number; contentHash: string; packageId: number }
  >();
  for (const pkg of targetPackages) {
    const pkgId = pkgIdByKey.get(pkg.packageKey)!;
    const rows = db
      .query('SELECT id, path, mtime, size, content_hash FROM files WHERE package_id = ?')
      .all(pkgId) as Array<{
      id: number;
      path: string;
      mtime: number;
      size: number;
      content_hash: string;
    }>;
    for (const r of rows) {
      existingFiles.set(r.path, {
        id: r.id,
        mtime: r.mtime,
        size: r.size,
        contentHash: r.content_hash,
        packageId: pkgId,
      });
    }
  }

  // Stage 1: Scan disk scoped to targetPackages with (mtime, size) fast skip
  const scanStart = performance.now();
  emitProgress?.({ stage: 'scan', status: 'start' });

  const seenOnDisk = new Set<string>();
  const candidateFiles: Array<{ filePath: string; pkg: WorkspacePackageInfo }> = [];
  const toExtract: Array<{
    filePath: string;
    pkg: WorkspacePackageInfo;
    mtime: number;
    size: number;
    isNew: boolean;
  }> = [];
  let unchanged = 0;

  for (const pkg of targetPackages) {
    const nestedChildRoots =
      allPackages.length > 1
        ? allPackages
            .filter(
              (other) =>
                other.packageKey !== pkg.packageKey &&
                other.rootPath.length > pkg.rootPath.length &&
                (other.rootPath.startsWith(pkg.rootPath + '/') ||
                  other.rootPath.startsWith(pkg.rootPath + '\\'))
            )
            .map((other) => other.rootPath)
        : [];

    for await (const rawPath of iterateFiles(pkg.rootPath, { ignoreRoot: absRoot })) {
      const ext = extname(rawPath).toLowerCase();
      if (!supportedExts.has(ext)) continue;
      const filePath = canonicalizePath(rawPath);
      // Skip files owned by a nested sub-package (O(1) when no nested sub-packages exist)
      if (nestedChildRoots.length > 0) {
        let ownedByChild = false;
        for (const childRoot of nestedChildRoots) {
          if (
            filePath === childRoot ||
            filePath.startsWith(childRoot + '/') ||
            filePath.startsWith(childRoot + '\\')
          ) {
            ownedByChild = true;
            break;
          }
        }
        if (ownedByChild) continue;
      }

      seenOnDisk.add(filePath);
      candidateFiles.push({ filePath, pkg });
    }
  }

  const IO_BATCH_SIZE = 32;
  for (let i = 0; i < candidateFiles.length; i += IO_BATCH_SIZE) {
    const batch = candidateFiles.slice(i, i + IO_BATCH_SIZE);
    const stats = await Promise.all(batch.map((c) => fs.stat(c.filePath)));
    for (let j = 0; j < batch.length; j++) {
      const { filePath, pkg } = batch[j]!;
      const st = stats[j]!;
      const mtime = Math.trunc(st.mtimeMs);
      const size = st.size;
      const prev = existingFiles.get(filePath);

      if (!effectiveForce && prev && prev.mtime === mtime && prev.size === size) {
        unchanged++;
        continue;
      }

      toExtract.push({
        filePath,
        pkg,
        mtime,
        size,
        isNew: !prev,
      });
    }
  }

  // Identify deleted files in targetPackages
  const deletedFileIds: number[] = [];
  for (const [path, info] of existingFiles.entries()) {
    if (!seenOnDisk.has(path)) {
      deletedFileIds.push(info.id);
    }
  }

  // Build in-memory knownFiles set for O(1) import resolution without disk statSync syscalls
  let knownFiles: Set<string>;
  if (!effectivePackageKey) {
    knownFiles = seenOnDisk;
  } else {
    knownFiles = new Set(seenOnDisk);
    const otherRows = db.query('SELECT path FROM files').all() as Array<{ path: string }>;
    for (const r of otherRows) knownFiles.add(r.path);
  }

  emitProgress?.({
    stage: 'scan',
    status: 'done',
    completed: seenOnDisk.size,
    total: seenOnDisk.size,
    detail: `${seenOnDisk.size.toLocaleString()} found`,
    durationMs: Math.round(performance.now() - scanStart),
  });

  // Stage 2: Parse & extract symbols/edges for added / modified files in memory
  const parseStart = performance.now();
  emitProgress?.({ stage: 'parse', status: 'start', completed: 0, total: toExtract.length });

  const extractedBatch: ExtractedBatchItem[] = [];
  let added = 0;
  let modified = 0;
  let parsedCount = 0;
  let totalExtractedEdges = 0;
  let workersUsed = 1;

  const parallelThreshold = options.parallelThreshold ?? DEFAULT_PARALLEL_PARSE_THRESHOLD;
  const parallelResult =
    toExtract.length >= parallelThreshold
      ? await parseFilesInWorkerPool({
          items: toExtract.map((item) => {
            const prev = existingFiles.get(item.filePath);
            return {
              filePath: item.filePath,
              pkgKey: item.pkg.packageKey,
              mtime: item.mtime,
              size: item.size,
              isNew: item.isNew,
              prevId: prev?.id,
              prevContentHash: prev?.contentHash,
            };
          }),
          allPackages,
          knownFiles,
          force: effectiveForce,
          maxWorkers: options.maxWorkers,
          onProgress: (completed, total) => {
            emitProgress?.({ stage: 'parse', status: 'progress', completed, total });
          },
        })
      : null;

  if (parallelResult) {
    workersUsed = parallelResult.workersUsed;
    parsedCount = parallelResult.parsedCount;

    if (parallelResult.mtimeOnlyUpdates.length > 0) {
      db.transaction(() => {
        const updStmt = db.prepare('UPDATE files SET mtime = ?, size = ? WHERE id = ?');
        for (const upd of parallelResult.mtimeOnlyUpdates) {
          updStmt.run(upd.mtime, upd.size, upd.id);
        }
      }).immediate();
      unchanged += parallelResult.mtimeOnlyUpdates.length;
    }

    for (const item of parallelResult.extracted) {
      if (item.isNew) added++;
      else modified++;
      totalExtractedEdges += item.result.edges.length;
      extractedBatch.push({
        result: item.result,
        pkgId: pkgIdByKey.get(item.pkgKey)!,
        mtime: item.mtime,
        size: item.size,
        isNew: item.isNew,
      });
    }
  } else {
    const importCache = new Map<string, string | undefined>();
    const mtimeOnlyUpdates: Array<{ id: number; mtime: number; size: number }> = [];

    for (let i = 0; i < toExtract.length; i += IO_BATCH_SIZE) {
      const batch = toExtract.slice(i, i + IO_BATCH_SIZE);
      const contents = await Promise.all(batch.map((item) => fs.readFile(item.filePath, 'utf8')));
      for (let j = 0; j < batch.length; j++) {
        const item = batch[j]!;
        const content = contents[j]!;
        const contentHash = createHash('sha256').update(content).digest('hex');
        const prev = existingFiles.get(item.filePath);

        // Content hash identical despite mtime touch -> batch mtime update, skip re-extract
        if (!effectiveForce && prev && prev.contentHash === contentHash) {
          mtimeOnlyUpdates.push({ id: prev.id, mtime: item.mtime, size: item.size });
          unchanged++;
          parsedCount++;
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
        parsedCount++;
        if (!extracted) continue;

        if (item.isNew) added++;
        else modified++;
        totalExtractedEdges += extracted.edges.length;

        extractedBatch.push({
          result: extracted,
          pkgId: pkgIdByKey.get(item.pkg.packageKey)!,
          mtime: item.mtime,
          size: item.size,
          isNew: item.isNew,
        });
      }
      emitProgress?.({
        stage: 'parse',
        status: 'progress',
        completed: parsedCount,
        total: toExtract.length,
      });
    }

    if (mtimeOnlyUpdates.length > 0) {
      const updateMtimeStmt = db.prepare('UPDATE files SET mtime = ?, size = ? WHERE id = ?');
      db.transaction(() => {
        for (const u of mtimeOnlyUpdates) {
          updateMtimeStmt.run(u.mtime, u.size, u.id);
        }
      }).immediate();
    }
  }

  emitProgress?.({
    stage: 'parse',
    status: 'done',
    completed: parsedCount,
    total: toExtract.length,
    detail: 'done',
    durationMs: Math.round(performance.now() - parseStart),
  });

  // Stage 3: Resolve routes per package when files changed or initial sync
  const resolveStart = performance.now();
  emitProgress?.({ stage: 'resolve', status: 'start' });

  const routesByPkg = new Map<number, Awaited<ReturnType<typeof scanRoutes>>>();
  let totalRoutesResolved = 0;
  if (added > 0 || modified > 0 || deletedFileIds.length > 0 || effectiveForce) {
    for (const pkg of targetPackages) {
      if (pkg.router && pkg.router !== 'none') {
        try {
          const manifest = await scanRoutes({ targetPath: pkg.rootPath });
          routesByPkg.set(pkgIdByKey.get(pkg.packageKey)!, manifest);
          totalRoutesResolved += manifest.routes.length;
        } catch {
          // non-fatal route scan failure
        }
      }
    }
  }

  emitProgress?.({
    stage: 'resolve',
    status: 'done',
    detail: `${totalExtractedEdges.toLocaleString()} edges, ${totalRoutesResolved} routes`,
    durationMs: Math.round(performance.now() - resolveStart),
  });

  // Stage 4: Commit everything atomically in a single SQLite transaction
  const commitStart = performance.now();
  emitProgress?.({ stage: 'commit', status: 'start' });

  const useFullFtsRebuild =
    effectiveForce ||
    existingFiles.size === 0 ||
    deletedPkgCount > 0 ||
    extractedBatch.length > existingFiles.size / 2;

  const prevPkgFingerprint = getMeta(db, 'packages_fingerprint');
  let workspaceRevision = getWorkspaceRevision(db);
  // Compute git state outside the SQLite write lock to avoid blocking concurrent readers/writers
  const gitState = !effectivePackageKey ? computeGitStateFingerprint(absRoot) : null;

  db.transaction(() => {
    const fileIdByPath = new Map<string, number>();
    persistSyncBatch(db, {
      deletedFileIds,
      extractedBatch,
      fileIdByPath,
      useFullFtsRebuild,
      loadAllFilesForEdges: true,
    });

    // Update routes per package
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

    // Full FTS5 rebuild only on bulk/initial sync or package deletion; incremental updates already applied above
    if (useFullFtsRebuild && (extractedBatch.length > 0 || deletedFileIds.length > 0 || deletedPkgCount > 0)) {
      db.run("INSERT INTO symbols_fts(symbols_fts) VALUES ('rebuild')");
    }

    setMeta(db, 'packages_fingerprint', pkgFingerprint);
    setMeta(db, 'engine_fingerprint', ANALYSIS_FINGERPRINT);
    if (!effectivePackageKey) {
      if (gitState) setMeta(db, 'git_clean_head', gitState);
      else db.run("DELETE FROM meta WHERE key = 'git_clean_head'");
    }

    if (
      !workspaceRevision ||
      extractedBatch.length > 0 ||
      deletedFileIds.length > 0 ||
      deletedPkgCount > 0 ||
      engineChanged ||
      prevPkgFingerprint !== pkgFingerprint
    ) {
      workspaceRevision = refreshWorkspaceRevision(
        db,
        ANALYSIS_FINGERPRINT,
        pkgFingerprint,
        engineChanged
      );
    }
  }).immediate();

  emitProgress?.({
    stage: 'commit',
    status: 'done',
    detail: 'done',
    durationMs: Math.round(performance.now() - commitStart),
  });

  const totals = db
    .query('SELECT (SELECT count(*) FROM symbols) AS s, (SELECT count(*) FROM symbol_edges) AS e')
    .get() as { s: number; e: number };

  return {
    mode: effectiveForce || existingFiles.size === 0 ? 'full' : 'incremental',
    packagesSynced: targetPackages.length,
    added,
    modified,
    unchanged,
    deleted: deletedFileIds.length,
    symbolsIndexed: totals.s,
    edgesIndexed: totals.e,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
    workersUsed,
    workspaceRevision,
  };
}

/**
 * O(|dirtyPaths|) targeted incremental sync driven by the MCP file watcher.
 */
export async function syncDirtyFilesV3(
  workspaceRoot: string,
  dirtyPaths: readonly string[],
  options: FastSyncOptions = {},
  fileCache?: DirtySyncFileCache
): Promise<FastSyncStats> {
  return executeDirtySyncV3(workspaceRoot, dirtyPaths, options, fileCache, syncWorkspaceV3);
}
