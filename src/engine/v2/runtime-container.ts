import { AsyncLocalStorage } from 'node:async_hooks';
import type { QueryEnvelope } from './contracts';
import { WarmDatabasePool, defaultWarmDbPool } from './schema-v3';
import {
  SemanticProjectPool,
  defaultSemanticPool,
  type SemanticPoolConfig,
} from './semantic';
import { WorkspaceSyncCoordinator, defaultSyncCoordinator } from './sync-coordinator';
import type { WorkspaceMapData } from './workspace-map-service';

export interface EngineRuntimeContainer {
  readonly dbPool: WarmDatabasePool;
  readonly semanticPool: SemanticProjectPool;
  readonly syncCoordinator: WorkspaceSyncCoordinator;
  readonly healthCache: Map<string, QueryEnvelope<WorkspaceMapData>>;
  dispose(): void;
}

export function createEngineRuntimeContainer(options?: {
  semanticPool?: Partial<SemanticPoolConfig>;
}): EngineRuntimeContainer {
  const dbPool = new WarmDatabasePool();
  const semanticPool = new SemanticProjectPool(options?.semanticPool);
  const syncCoordinator = new WorkspaceSyncCoordinator(semanticPool, dbPool);
  const healthCache = new Map<string, QueryEnvelope<WorkspaceMapData>>();

  return {
    dbPool,
    semanticPool,
    syncCoordinator,
    healthCache,
    dispose(): void {
      healthCache.clear();
      syncCoordinator.closeAll();
      semanticPool.disposeAll();
      dbPool.closeAll();
    },
  };
}

export const defaultEngineRuntime: EngineRuntimeContainer = {
  dbPool: defaultWarmDbPool,
  semanticPool: defaultSemanticPool,
  syncCoordinator: defaultSyncCoordinator,
  healthCache: new Map<string, QueryEnvelope<WorkspaceMapData>>(),
  dispose(): void {
    defaultEngineRuntime.healthCache.clear();
    defaultSyncCoordinator.closeAll();
    defaultSemanticPool.disposeAll();
    defaultWarmDbPool.closeAll();
  },
};

const runtimeStorage = new AsyncLocalStorage<EngineRuntimeContainer>();

export function runWithEngineRuntime<T>(runtime: EngineRuntimeContainer, fn: () => T): T {
  return runtimeStorage.run(runtime, fn);
}

export function getActiveEngineRuntime(): EngineRuntimeContainer {
  return runtimeStorage.getStore() ?? defaultEngineRuntime;
}
