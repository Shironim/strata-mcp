import type { Database } from 'bun:sqlite';
import type { WarmDbOptions } from '../schema-v3';
import type { SemanticProjectPool } from '../semantic';
import type { Tier1ExtractionResult } from '../symbol-extractor';

export type SyncProgressStage = 'scan' | 'parse' | 'resolve' | 'commit';

export interface SyncProgressEvent {
  stage: SyncProgressStage;
  status: 'start' | 'progress' | 'done';
  completed?: number;
  total?: number;
  detail?: string;
  durationMs?: number;
}

export interface FastSyncOptions extends WarmDbOptions {
  /** Optional packageKey (e.g. "apps/web") to sync only a single package partition. */
  packageKey?: string;
  /** Force full re-extraction ignoring mtime/git fast paths. */
  force?: boolean;
  /** Database instance override (defaults to WarmDatabasePool). */
  db?: Database;
  /** Optional SemanticProjectPool to invalidate on sync changes (defaults to defaultSemanticPool). */
  semanticPool?: SemanticProjectPool;
  /** Optional stage-by-stage progress callback for CLI/UI feedback. */
  onProgress?: (event: SyncProgressEvent) => void;
  /** Minimum file count to activate the parallel CPU worker pool (default: 1000). */
  parallelThreshold?: number;
  /** Maximum worker threads for Stage 2 parsing (default: min(cpus - 1, 4)). */
  maxWorkers?: number;
}

export interface FastSyncStats {
  mode: 'git-fast-path' | 'git-delta' | 'watcher-clean' | 'watcher-dirty' | 'incremental' | 'full';
  packagesSynced: number;
  added: number;
  modified: number;
  unchanged: number;
  deleted: number;
  symbolsIndexed: number;
  edgesIndexed: number;
  durationMs: number;
  workersUsed?: number;
  workspaceRevision?: string;
}

export interface ExtractedBatchItem {
  pkgId: number;
  mtime: number;
  size: number;
  result: Tier1ExtractionResult;
  isNew: boolean;
}

export interface DirtySyncFileCache {
  fileIdByPath: Map<string, number>;
  knownFiles: Set<string>;
}
