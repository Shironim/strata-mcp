import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { ANALYSIS_FINGERPRINT } from '../../contracts/version';
import { getDefaultPluginRegistry, matchesSupportedExtension } from '../../contracts/plugin-registry';
import { canonicalizePath } from '../path-resolver';
import { iterateFiles } from '../collector';
import { scanPackageRouteManifest } from './sync/package-routes';
import type { RouteManifestResult } from '../../contracts/types';
import { defaultWarmDbPool } from './schema-v3';
import { defaultSemanticPool } from './semantic';
import {
  discoverWorkspacePackages,
  type WorkspacePackageInfo,
} from './workspace-packages';
import { extractTier1File } from './symbol-extractor';
import { createPersistentParsePool, DEFAULT_PARALLEL_PARSE_THRESHOLD, type PersistentParsePool } from './parse-pool';
import { linkWorkspaceEdges } from './graph-linker';
import { persistSyncBatch } from './sync/db-writer';
import { executeDirtySyncV3 } from './sync/dirty-sync';
import { captureGitSyncBaseline, resolveGitDelta } from './sync/git-delta';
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
  const syncInProgress = getMeta(db, 'sync_state') === 'in_progress';
  const effectiveForce = Boolean(options.force) || engineChanged || syncInProgress;
  const effectivePackageKey = (engineChanged || syncInProgress) ? undefined : options.packageKey;

  const allPackages = discoverWorkspacePackages(absRoot);
  const targetPackages = effectivePackageKey
    ? allPackages.filter((p) => p.packageKey === effectivePackageKey)
    : allPackages;

  const pkgFingerprint = createHash('sha256')
    .update(JSON.stringify(allPackages.map((p) => [p.packageKey, p.manifestHash])))
    .digest('hex');

  // Level 0: Clean Git HEAD fast-path (only when syncing full workspace, engine unchanged, and not forced)
  if (!effectiveForce && !effectivePackageKey) {
    const gitState = await computeGitStateFingerprint(absRoot);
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

    // Level 1: O(ΔF) Git-delta fast path when repository baseline exists and config/packages are unchanged
    if (
      existingRevision &&
      getMeta(db, 'packages_fingerprint') === pkgFingerprint
    ) {
      let prevDirty: string[] = [];
      try {
        const rawDirty = getMeta(db, 'last_synced_dirty_paths');
        if (rawDirty) {
          const parsed = JSON.parse(rawDirty);
          if (Array.isArray(parsed)) prevDirty = parsed.filter((p): p is string => typeof p === 'string');
        }
      } catch {
        prevDirty = [];
      }

      const delta = await resolveGitDelta(absRoot, getMeta(db, 'last_synced_git_sha'), prevDirty);
      if (delta.ok) {
        const dirtyAbsPaths = [...delta.changedRelPaths, ...delta.deletedRelPaths].map((rel) =>
          resolve(absRoot, rel)
        );
        const dirtyStats = await executeDirtySyncV3(absRoot, dirtyAbsPaths, { ...options, db });
        const baseline = await captureGitSyncBaseline(absRoot);
        db.transaction(() => {
          if (baseline) {
            setMeta(db, 'last_synced_git_sha', baseline.headSha);
            setMeta(db, 'last_synced_dirty_paths', JSON.stringify(baseline.dirtyRelPaths));
            if (baseline.dirtyRelPaths.length === 0) {
              setMeta(db, 'git_clean_head', `clean:${baseline.headSha}`);
            } else {
              db.run("DELETE FROM meta WHERE key = 'git_clean_head'");
            }
          }
        }).immediate();

        return {
          ...dirtyStats,
          mode: 'git-delta',
          durationMs: Math.round((performance.now() - start) * 100) / 100,
        };
      }
    }
  }

  const supportedExts = getDefaultPluginRegistry().supportedExtensions();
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
      if (!matchesSupportedExtension(rawPath, supportedExts)) continue;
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
    const stats = await Promise.all(
      batch.map(async (c) => {
        try {
          return await fs.stat(c.filePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return null;
          }
          throw err;
        }
      })
    );
    for (let j = 0; j < batch.length; j++) {
      const { filePath, pkg } = batch[j]!;
      const st = stats[j];
      if (!st || !st.isFile()) {
        seenOnDisk.delete(filePath);
        continue;
      }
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
  const changedFilePaths = new Set<string>();
  for (const [path, info] of existingFiles.entries()) {
    if (!seenOnDisk.has(path)) {
      deletedFileIds.push(info.id);
      changedFilePaths.add(path);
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

  // Stage 2: Parse & extract symbols/edges (chunked streaming when > 500 files to bound peak RAM)
  const SYNC_CHUNK_SIZE = 500;
  const parseStart = performance.now();
  emitProgress?.({ stage: 'parse', status: 'start', completed: 0, total: toExtract.length });

  const useChunkedStreaming = toExtract.length > SYNC_CHUNK_SIZE;
  const useFullFtsRebuild =
    effectiveForce ||
    existingFiles.size === 0 ||
    deletedPkgCount > 0 ||
    toExtract.length > existingFiles.size / 2;
  const streamedFileIdByPath = new Map<string, number>();

  const extractedBatch: ExtractedBatchItem[] = [];
  const midSyncDeletedFileIds: number[] = [];
  const midSyncDeletedSet = new Set<number>();
  let added = 0;
  let modified = 0;
  let parsedCount = 0;
  let totalExtractedEdges = 0;
  let workersUsed = 1;

  const recordMissingMidSync = (filePath: string) => {
    knownFiles.delete(filePath);
    seenOnDisk.delete(filePath);
    streamedFileIdByPath.delete(filePath);
    changedFilePaths.add(filePath);
    const prev = existingFiles.get(filePath);
    if (prev && !midSyncDeletedSet.has(prev.id)) {
      midSyncDeletedSet.add(prev.id);
      midSyncDeletedFileIds.push(prev.id);
    }
  };

  let sharedPool: PersistentParsePool | null = null;
  const parseChunk = async (
    chunkItems: typeof toExtract,
    chunkIndex: number
  ): Promise<void> => {
    const chunkBatch: ExtractedBatchItem[] = [];
    const chunkMtimeUpdates: Array<{ id: number; mtime: number; size: number }> = [];
    const parallelThreshold = options.parallelThreshold ?? DEFAULT_PARALLEL_PARSE_THRESHOLD;
    const baseCompleted = parsedCount;

    const parallelResult =
      chunkItems.length >= parallelThreshold && sharedPool
        ? await sharedPool.parse(
            chunkItems.map((item) => {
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
            (completed) => {
              emitProgress?.({
                stage: 'parse',
                status: 'progress',
                completed: baseCompleted + completed,
                total: toExtract.length,
              });
            }
          )
        : null;

    if (parallelResult) {
      workersUsed = Math.max(workersUsed, parallelResult.workersUsed);
      parsedCount += parallelResult.parsedCount;
      chunkMtimeUpdates.push(...parallelResult.mtimeOnlyUpdates);
      unchanged += parallelResult.mtimeOnlyUpdates.length;

      for (const missingPath of parallelResult.missingPaths) {
        recordMissingMidSync(missingPath);
      }

      for (const item of parallelResult.extracted) {
        if (item.isNew) added++;
        else modified++;
        totalExtractedEdges += item.result.edges.length;
        changedFilePaths.add(item.result.filePath);
        chunkBatch.push({
          result: item.result,
          pkgId: pkgIdByKey.get(item.pkgKey)!,
          mtime: item.mtime,
          size: item.size,
          isNew: item.isNew,
        });
      }
    } else {
      const importCache = new Map<string, string | undefined>();
      for (let i = 0; i < chunkItems.length; i += IO_BATCH_SIZE) {
        const batch = chunkItems.slice(i, i + IO_BATCH_SIZE);
        const contents = await Promise.all(
          batch.map(async (item) => {
            try {
              return await fs.readFile(item.filePath, 'utf8');
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                return null;
              }
              throw err;
            }
          })
        );
        for (let j = 0; j < batch.length; j++) {
          const item = batch[j]!;
          const content = contents[j];
          if (content === null || content === undefined) {
            recordMissingMidSync(item.filePath);
            parsedCount++;
            continue;
          }
          const contentHash = createHash('sha256').update(content).digest('hex');
          const prev = existingFiles.get(item.filePath);

          if (!effectiveForce && prev && prev.contentHash === contentHash) {
            chunkMtimeUpdates.push({ id: prev.id, mtime: item.mtime, size: item.size });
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
          changedFilePaths.add(extracted.filePath);

          chunkBatch.push({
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
    }

    if (useChunkedStreaming) {
      db.transaction(() => {
        if (chunkMtimeUpdates.length > 0) {
          const updStmt = db.prepare('UPDATE files SET mtime = ?, size = ? WHERE id = ?');
          for (const upd of chunkMtimeUpdates) {
            updStmt.run(upd.mtime, upd.size, upd.id);
          }
        }
        persistSyncBatch(db, {
          deletedFileIds: chunkIndex === 0 ? deletedFileIds : [],
          extractedBatch: chunkBatch,
          fileIdByPath: streamedFileIdByPath,
          useFullFtsRebuild,
          loadAllFilesForEdges: false,
          skipEdgeLinking: true,
        });
      }).immediate();
    } else {
      if (chunkMtimeUpdates.length > 0) {
        const updateMtimeStmt = db.prepare('UPDATE files SET mtime = ?, size = ? WHERE id = ?');
        db.transaction(() => {
          for (const u of chunkMtimeUpdates) {
            updateMtimeStmt.run(u.mtime, u.size, u.id);
          }
        }).immediate();
      }
      extractedBatch.push(...chunkBatch);
    }
  };

  const parallelThreshold = options.parallelThreshold ?? DEFAULT_PARALLEL_PARSE_THRESHOLD;
  if (toExtract.length >= parallelThreshold) {
    sharedPool = createPersistentParsePool({
      expectedTotalItems: toExtract.length,
      allPackages,
      knownFiles,
      force: effectiveForce,
      maxWorkers: options.maxWorkers,
    });
  }
  try {
    if (useChunkedStreaming) {
      setMeta(db, 'sync_state', 'in_progress');
      let chunkIndex = 0;
      for (let i = 0; i < toExtract.length; i += SYNC_CHUNK_SIZE) {
        await parseChunk(toExtract.slice(i, i + SYNC_CHUNK_SIZE), chunkIndex++);
      }
    } else if (toExtract.length > 0) {
      await parseChunk(toExtract, 0);
    }
  } finally {
    sharedPool?.close();
    sharedPool = null;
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

  const routesByPkg = new Map<number, RouteManifestResult>();
  let totalRoutesResolved = 0;
  if (
    added > 0 ||
    modified > 0 ||
    deletedFileIds.length > 0 ||
    midSyncDeletedFileIds.length > 0 ||
    effectiveForce
  ) {
    for (const pkg of targetPackages) {
      if (pkg.router && pkg.router !== 'none') {
        try {
          const manifest = await scanPackageRouteManifest(pkg);
          routesByPkg.set(pkgIdByKey.get(pkg.packageKey)!, manifest);
          totalRoutesResolved += manifest.routes.length;
        } catch (err) {
          emitProgress?.({
            stage: 'resolve',
            status: 'done',
            detail: `Route scan warning (${pkg.packageKey}): ${err instanceof Error ? err.message : String(err)}`,
          });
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

  // Stage 4: Commit remaining changes / edge-linking atomically
  const commitStart = performance.now();
  emitProgress?.({ stage: 'commit', status: 'start' });

  const prevPkgFingerprint = getMeta(db, 'packages_fingerprint');
  let workspaceRevision = getWorkspaceRevision(db);
  // Compute git state outside the SQLite write lock to avoid blocking concurrent readers/writers
  const [gitState, gitBaseline] = !effectivePackageKey
    ? await Promise.all([computeGitStateFingerprint(absRoot), captureGitSyncBaseline(absRoot)])
    : [null, null];
  const totalChanges = added + modified;
  const totalDeleted = deletedFileIds.length + midSyncDeletedFileIds.length;
  const effectiveFullFtsRebuild =
    useFullFtsRebuild || midSyncDeletedFileIds.length > 0;

  db.transaction(() => {
    const fileIdByPath = useChunkedStreaming ? streamedFileIdByPath : new Map<string, number>();
    if (useChunkedStreaming) {
      if (midSyncDeletedFileIds.length > 0) {
        persistSyncBatch(db, {
          deletedFileIds: midSyncDeletedFileIds,
          extractedBatch: [],
          fileIdByPath,
          useFullFtsRebuild: effectiveFullFtsRebuild,
          loadAllFilesForEdges: false,
          skipEdgeLinking: true,
        });
      }
      fileIdByPath.clear();
      const allFileRows = db.query('SELECT id, path FROM files').all() as Array<{ id: number; path: string }>;
      for (const row of allFileRows) fileIdByPath.set(row.path, row.id);
      linkWorkspaceEdges(db);
    } else {
      const allDeletedFileIds =
        midSyncDeletedFileIds.length > 0
          ? Array.from(new Set([...deletedFileIds, ...midSyncDeletedFileIds]))
          : deletedFileIds;
      persistSyncBatch(db, {
        deletedFileIds: allDeletedFileIds,
        extractedBatch,
        fileIdByPath,
        useFullFtsRebuild: effectiveFullFtsRebuild,
        loadAllFilesForEdges: true,
      });
    }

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
    if (effectiveFullFtsRebuild && (totalChanges > 0 || totalDeleted > 0 || deletedPkgCount > 0)) {
      db.run("INSERT INTO symbols_fts(symbols_fts) VALUES ('rebuild')");
    }

    setMeta(db, 'packages_fingerprint', pkgFingerprint);
    setMeta(db, 'engine_fingerprint', ANALYSIS_FINGERPRINT);
    setMeta(db, 'sync_state', 'clean');
    if (!effectivePackageKey) {
      if (gitState) setMeta(db, 'git_clean_head', gitState);
      else db.run("DELETE FROM meta WHERE key = 'git_clean_head'");
      if (gitBaseline) {
        setMeta(db, 'last_synced_git_sha', gitBaseline.headSha);
        setMeta(db, 'last_synced_dirty_paths', JSON.stringify(gitBaseline.dirtyRelPaths));
      } else {
        db.run("DELETE FROM meta WHERE key IN ('last_synced_git_sha', 'last_synced_dirty_paths')");
      }
    }

    if (
      !workspaceRevision ||
      totalChanges > 0 ||
      totalDeleted > 0 ||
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

  const semanticPool = options.semanticPool ?? defaultSemanticPool;
  if (
    prevPkgFingerprint !== pkgFingerprint ||
    deletedPkgCount > 0 ||
    engineChanged ||
    changedFilePaths.size > 100
  ) {
    semanticPool.invalidateWorkspace(absRoot);
  } else if (changedFilePaths.size > 0) {
    for (const filePath of changedFilePaths) {
      semanticPool.invalidateFile(filePath);
    }
  }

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
    deleted: totalDeleted,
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
