import { existsSync, statSync } from 'node:fs';
import { canonicalizePath, isBroadOrHomeDirectory } from '../path-resolver';
import { searchCode, type CodeSearchResultData, type SearchCodeRequest } from './code-search-service';
import type { QueryEnvelope } from './contracts';
import { NotFoundError, ValidationError, WorkspaceRootRequiredError } from './errors';
import { getWorkspaceRevision, type FastSyncStats } from './fast-sync';
import {
  inspectFile,
  type FileInspectionData,
  type InspectFileRequest,
} from './file-inspection-service';
import { queryGraph, type GraphQueryData, type GraphQueryRequest } from './graph-query-service';
import { type SemanticPoolConfig } from './semantic';
import { createEngineRuntimeContainer, runWithEngineRuntime } from './runtime-container';
import { readSlice, type ReadSliceRequest, type SourceSliceData } from './source-slice-service';
import {
  mapWorkspace,
  type MapWorkspaceRequest,
  type WorkspaceMapData,
} from './workspace-map-service';
import { resolveMonorepoScope } from './workspace-packages';

export interface StrataEngineOptions {
  /** Workspace or monorepo package root directory. */
  root: string;
  /** Optional SQLite index filename inside `.strata/` (defaults to `"graph.db"`). */
  dbFilename?: string;
  /** Optional configuration for the engine's isolated TypeScript SemanticProjectPool. */
  semanticPool?: Partial<SemanticPoolConfig>;
  /** Watch workspace files via fs.watch for O(|dirtyFiles|) incremental syncs until dispose(). */
  watch?: boolean;
}

export type EngineRuntimeFieldMask =
  | 'workspaceRoot'
  | 'requestedRoot'
  | 'db'
  | 'dbFilename'
  | 'semanticPool'
  | 'syncCoordinator';
export type EngineMapWorkspaceRequest = Omit<MapWorkspaceRequest, EngineRuntimeFieldMask>;
export type EngineInspectFileRequest = Omit<InspectFileRequest, EngineRuntimeFieldMask>;
export type EngineQueryGraphRequest = Omit<GraphQueryRequest, EngineRuntimeFieldMask>;
export type EngineReadSliceRequest = Omit<ReadSliceRequest, EngineRuntimeFieldMask>;
export type EngineSearchCodeRequest = Omit<SearchCodeRequest, EngineRuntimeFieldMask>;

export interface StrataEngine {
  /** Resolved canonical workspace/monorepo root holding `.strata/<dbFilename>`. */
  readonly workspaceRoot: string;
  /** Canonical path passed as `options.root`. */
  readonly requestedRoot: string;
  /** Implied monorepo package key when `options.root` points inside a workspace package. */
  readonly impliedPackageKey?: string;
  /** Active SQLite filename inside `.strata/`. */
  readonly dbFilename: string;
  /** Returns whether `dispose()` has been called. */
  isDisposed(): boolean;
  /** Returns the current `workspaceRevision` stored in SQLite meta, if indexed. */
  getRevision(): string | undefined;
  /** Runs an incremental or forced workspace sync on the isolated engine database. */
  sync(options?: { force?: boolean; packageKey?: string }): Promise<FastSyncStats>;
  /** Orients across packages, routes, files, or workspace health candidates. */
  mapWorkspace(request?: EngineMapWorkspaceRequest): Promise<QueryEnvelope<WorkspaceMapData>>;
  /** Inspects file outline, component contract, renderedEdges, boundaries, and imports. */
  inspectFile(request: EngineInspectFileRequest): Promise<QueryEnvelope<FileInspectionData>>;
  /** Queries definitions, references, callHierarchy, componentTree, stateFlow, or impact. */
  queryGraph(request: EngineQueryGraphRequest): Promise<QueryEnvelope<GraphQueryData>>;
  /** Reads a bounded, hash-verified source slice. */
  readSlice(request: EngineReadSliceRequest): Promise<QueryEnvelope<SourceSliceData>>;
  /** Searches workspace symbols, component/prop usages, or literal text. */
  searchCode(request: EngineSearchCodeRequest): Promise<QueryEnvelope<CodeSearchResultData>>;
  /** Idempotently closes the SQLite handle, semantic TypeScript pool, and file watcher. */
  dispose(): void;
}

/**
 * Creates an isolated, stateful in-process Strata analysis engine bound to a workspace root.
 * Does not share mutable database handles, semantic pools, or watchers with global singletons.
 */
export function createStrataEngine(options: StrataEngineOptions): StrataEngine {
  const rawRoot = options?.root?.trim();
  if (!rawRoot) {
    throw new ValidationError('createStrataEngine requires a non-empty "root" path.');
  }

  const canonicalInput = canonicalizePath(rawRoot);
  if (!existsSync(canonicalInput)) {
    throw new NotFoundError(`Workspace root does not exist: "${canonicalInput}"`);
  }
  if (!statSync(canonicalInput).isDirectory()) {
    throw new ValidationError(`Workspace root must be a directory: "${canonicalInput}"`);
  }
  if (isBroadOrHomeDirectory(canonicalInput)) {
    throw new WorkspaceRootRequiredError(
      `Refused to initialize StrataEngine on broad directory "${canonicalInput}". Pass a specific project directory.`
    );
  }

  const scope = resolveMonorepoScope(canonicalInput);
  const workspaceRoot = scope.workspaceRoot;
  const requestedRoot = scope.requestedRoot;
  const impliedPackageKey = scope.impliedPackageKey;
  const dbFilename = options.dbFilename?.trim() || 'graph.db';

  const runtime = createEngineRuntimeContainer({ semanticPool: options.semanticPool });
  const { dbPool, semanticPool, syncCoordinator } = runtime;
  const db = dbPool.get(workspaceRoot, { dbFilename });

  if (options.watch) {
    syncCoordinator.startWatching(workspaceRoot);
  }

  let disposed = false;
  const assertActive = () => {
    if (disposed) {
      throw new ValidationError('StrataEngine instance has been disposed.');
    }
  };

  const sharedRuntime = () => ({
    workspaceRoot,
    requestedRoot,
    db,
    dbFilename,
    semanticPool,
    syncCoordinator,
  });

  return {
    workspaceRoot,
    requestedRoot,
    impliedPackageKey,
    dbFilename,

    isDisposed(): boolean {
      return disposed;
    },

    getRevision(): string | undefined {
      assertActive();
      return getWorkspaceRevision(db);
    },

    async sync(syncOpts: { force?: boolean; packageKey?: string } = {}): Promise<FastSyncStats> {
      assertActive();
      return await syncCoordinator.ensureSynced(workspaceRoot, {
        db,
        dbFilename,
        semanticPool,
        force: syncOpts.force,
        packageKey: syncOpts.packageKey ?? impliedPackageKey,
      });
    },

    async mapWorkspace(request: EngineMapWorkspaceRequest = {}): Promise<QueryEnvelope<WorkspaceMapData>> {
      assertActive();
      return await runWithEngineRuntime(runtime, () =>
        mapWorkspace({
          ...request,
          ...sharedRuntime(),
          packageKey: request.packageKey ?? impliedPackageKey,
        })
      );
    },

    async inspectFile(request: EngineInspectFileRequest): Promise<QueryEnvelope<FileInspectionData>> {
      assertActive();
      return await runWithEngineRuntime(runtime, () =>
        inspectFile({
          ...request,
          ...sharedRuntime(),
        })
      );
    },

    async queryGraph(request: EngineQueryGraphRequest): Promise<QueryEnvelope<GraphQueryData>> {
      assertActive();
      return await runWithEngineRuntime(runtime, () =>
        queryGraph({
          ...request,
          ...sharedRuntime(),
        })
      );
    },

    async readSlice(request: EngineReadSliceRequest): Promise<QueryEnvelope<SourceSliceData>> {
      assertActive();
      return await runWithEngineRuntime(runtime, () =>
        readSlice({
          ...request,
          ...sharedRuntime(),
        })
      );
    },

    async searchCode(request: EngineSearchCodeRequest): Promise<QueryEnvelope<CodeSearchResultData>> {
      assertActive();
      return await runWithEngineRuntime(runtime, () =>
        searchCode({
          ...request,
          ...sharedRuntime(),
          packageKey: request.packageKey ?? impliedPackageKey,
        })
      );
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      runtime.dispose();
    },
  };
}
