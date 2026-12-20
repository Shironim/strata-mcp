import { existsSync } from 'node:fs';
import { availableParallelism, cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import type {
  ExtractedWorkResult,
  MtimeOnlyUpdate,
  ParseWorkItem,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './parse-worker';
import type { WorkspacePackageInfo } from './workspace-packages';

export const DEFAULT_PARALLEL_PARSE_THRESHOLD = 250;
const WORKER_CHUNK_SIZE = 128;
const MAX_WORKERS = 4;

export interface ParallelParseOptions {
  items: ParseWorkItem[];
  allPackages: WorkspacePackageInfo[];
  knownFiles: ReadonlySet<string>;
  force: boolean;
  maxWorkers?: number;
  onProgress?: (completed: number, total: number) => void;
}

export interface ParallelParseResult {
  extracted: ExtractedWorkResult[];
  mtimeOnlyUpdates: MtimeOnlyUpdate[];
  missingPaths: string[];
  parsedCount: number;
  workersUsed: number;
}

function resolveWorkerScriptUrl(): URL | null {
  const candidates = [
    '../../worker-bootstrap.ts',
    '../../worker-bootstrap.js',
    './parse-worker.ts',
    './parse-worker.js',
    './engine/v2/parse-worker.js',
  ];
  for (const rel of candidates) {
    try {
      const url = new URL(rel, import.meta.url);
      if (url.protocol === 'file:' && existsSync(fileURLToPath(url))) {
        return url;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function getCpuCount(): number {
  try {
    if (typeof availableParallelism === 'function') return availableParallelism();
  } catch {
    // fallback
  }
  return Math.max(1, cpus().length);
}

export interface PersistentParsePool {
  readonly workersUsed: number;
  parse(items: ParseWorkItem[], onProgress?: (completed: number, total: number) => void): Promise<ParallelParseResult | null>;
  close(): void;
}

/**
 * Opens a reusable Bun Worker pool that receives `allPackages` and `knownFiles` once
 * and services multiple chunks without respawning workers or re-cloning `knownFiles`.
 */
export function createPersistentParsePool(options: {
  expectedTotalItems: number;
  allPackages: WorkspacePackageInfo[];
  knownFiles: ReadonlySet<string>;
  force: boolean;
  maxWorkers?: number;
}): PersistentParsePool | null {
  const { expectedTotalItems, allPackages, knownFiles, force } = options;
  if (expectedTotalItems === 0 || typeof Worker === 'undefined') return null;

  const cpuCount = getCpuCount();
  if (cpuCount <= 1) return null;

  const workerUrl = resolveWorkerScriptUrl();
  if (!workerUrl) return null;

  const cap = options.maxWorkers ?? MAX_WORKERS;
  const workerCount = Math.max(
    1,
    Math.min(cpuCount - 1, cap, Math.ceil(expectedTotalItems / 48))
  );
  if (workerCount <= 1) return null;

  const knownFilesArray = Array.from(knownFiles);
  const workers: Worker[] = [];
  const readyWorkers: Worker[] = [];
  let closed = false;
  let initFailed = false;

  try {
    for (let i = 0; i < workerCount; i++) {
      workers.push(new Worker(workerUrl.href, { type: 'module' }));
    }
  } catch {
    for (const w of workers) {
      try { w.terminate(); } catch { /* ignore */ }
    }
    return null;
  }

  let initResolvers: Array<() => void> = [];
  const readySet = new Set<Worker>();
  let activeJob: {
    chunks: ParseWorkItem[][];
    nextChunkIdx: number;
    completedChunks: number;
    completedFiles: number;
    totalItems: number;
    extracted: ExtractedWorkResult[];
    mtimeOnlyUpdates: MtimeOnlyUpdate[];
    missingPaths: string[];
    onProgress?: (completed: number, total: number) => void;
    resolve: (res: ParallelParseResult) => void;
    reject: (err: Error) => void;
  } | null = null;

  const close = () => {
    if (closed) return;
    closed = true;
    for (const w of workers) {
      try { w.terminate(); } catch { /* ignore */ }
    }
    if (activeJob) {
      const job = activeJob;
      activeJob = null;
      job.reject(new Error('Parse worker pool closed'));
    }
    const pending = initResolvers;
    initResolvers = [];
    for (const r of pending) r();
  };

  const dispatchNext = (worker: Worker) => {
    const job = activeJob;
    if (!job || closed) return;
    if (job.nextChunkIdx >= job.chunks.length) {
      readyWorkers.push(worker);
      return;
    }
    const chunkId = job.nextChunkIdx++;
    worker.postMessage({
      type: 'chunk',
      chunkId,
      items: job.chunks[chunkId]!,
    } satisfies WorkerInboundMessage);
  };

  const initPromise = new Promise<void>((resolve) => {
    initResolvers.push(resolve);
  });

  for (const worker of workers) {
    worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
      if (closed) return;
      const msg = event.data;

      if (msg.type === 'ready') {
        readySet.add(worker);
        readyWorkers.push(worker);
        if (readySet.size === workers.length) {
          const pending = initResolvers;
          initResolvers = [];
          for (const r of pending) r();
        }
        return;
      }

      if (msg.type === 'chunkResult') {
        const job = activeJob;
        if (!job) {
          readyWorkers.push(worker);
          return;
        }
        for (const item of msg.extracted) job.extracted.push(item);
        for (const upd of msg.mtimeOnlyUpdates) job.mtimeOnlyUpdates.push(upd);
        if (msg.missingPaths?.length) {
          for (const missing of msg.missingPaths) job.missingPaths.push(missing);
        }
        job.completedFiles += msg.parsedCount;
        job.completedChunks++;
        job.onProgress?.(job.completedFiles, job.totalItems);

        if (job.completedChunks >= job.chunks.length) {
          activeJob = null;
          readyWorkers.push(worker);
          job.resolve({
            extracted: job.extracted,
            mtimeOnlyUpdates: job.mtimeOnlyUpdates,
            missingPaths: job.missingPaths,
            parsedCount: job.completedFiles,
            workersUsed: workerCount,
          });
        } else {
          dispatchNext(worker);
        }
        return;
      }

      if (msg.type === 'error') {
        const err = new Error(`Parse worker error: ${msg.message}`);
        if (activeJob) {
          const job = activeJob;
          activeJob = null;
          job.reject(err);
        } else {
          initFailed = true;
        }
        close();
      }
    };

    worker.onerror = (ev) => {
      const err = new Error(`Parse worker crashed: ${ev.message || 'unknown error'}`);
      if (activeJob) {
        const job = activeJob;
        activeJob = null;
        job.reject(err);
      } else {
        initFailed = true;
      }
      close();
    };

    worker.postMessage({
      type: 'init',
      allPackages,
      knownFiles: knownFilesArray,
      force,
    } satisfies WorkerInboundMessage);
  }

  return {
    workersUsed: workerCount,
    async parse(items: ParseWorkItem[], onProgress?: (completed: number, total: number) => void): Promise<ParallelParseResult | null> {
      if (closed || initFailed || items.length === 0) return null;
      await initPromise;
      if (closed || initFailed) return null;

      const chunkSize = Math.max(32, Math.min(WORKER_CHUNK_SIZE, Math.ceil(items.length / (workerCount * 3))));
      const chunks: ParseWorkItem[][] = [];
      for (let i = 0; i < items.length; i += chunkSize) {
        chunks.push(items.slice(i, i + chunkSize));
      }

      return new Promise<ParallelParseResult>((resolve, reject) => {
        activeJob = {
          chunks,
          nextChunkIdx: 0,
          completedChunks: 0,
          completedFiles: 0,
          totalItems: items.length,
          extracted: [],
          mtimeOnlyUpdates: [],
          missingPaths: [],
          onProgress,
          resolve,
          reject,
        };
        const available = readyWorkers.splice(0, readyWorkers.length);
        for (const worker of available) {
          dispatchNext(worker);
        }
      });
    },
    close,
  };
}

/**
 * Executes Stage-2 Tier-1 AST parsing in parallel across a bounded Bun Worker pool.
 * Returns null if multi-core workers are unavailable, allowing seamless main-thread fallback.
 */
export async function parseFilesInWorkerPool(
  options: ParallelParseOptions
): Promise<ParallelParseResult | null> {
  const pool = createPersistentParsePool({
    expectedTotalItems: options.items.length,
    allPackages: options.allPackages,
    knownFiles: options.knownFiles,
    force: options.force,
    maxWorkers: options.maxWorkers,
  });
  if (!pool) return null;
  try {
    return await pool.parse(options.items, options.onProgress);
  } finally {
    pool.close();
  }
}
