import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalysisSupervisor } from '../../src/analysis-supervisor';
import { withAnalysisContext } from '../../src/engine/analysis-context';
import { createEngineRuntimeContainer } from '../../src/engine/v2/runtime-container';
import { syncDirtyFilesV3, syncWorkspaceV3 } from '../../src/engine/v2/fast-sync';
import { getMeta, setMeta } from '../../src/engine/v2/sync/revision';
import { searchCode } from '../../src/engine/v2/code-search-service';
import { readSlice } from '../../src/engine/v2/source-slice-service';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-phase3-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'phase3-fixture', version: '1.0.0' }),
    'utf8'
  );
  writeFileSync(
    join(dir, 'src', 'index.ts'),
    'export function greetUser(name: string): string {\n  return `Hello ${name}`;\n}\n',
    'utf8'
  );
  writeFileSync(
    join(dir, 'src', 'consumer.ts'),
    "import { greetUser } from './index';\nexport const msg = greetUser('world');\n",
    'utf8'
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 3: Sync Atomicity & Read/Write Concurrency', () => {
  test('syncWorkspaceV3 recovers from sync_state=in_progress by forcing rebuild and marking clean', async () => {
    const root = createTempWorkspace();
    const runtime = createEngineRuntimeContainer();
    try {
      const db = runtime.dbPool.get(root);
      await syncWorkspaceV3(root, { db, semanticPool: runtime.semanticPool });
      expect(getMeta(db, 'sync_state')).toBe('clean');

      // Simulate a crashed chunked sync: partial/stale state + sync_state = 'in_progress'
      setMeta(db, 'sync_state', 'in_progress');
      db.run("DELETE FROM symbols WHERE name = 'greetUser'");
      expect(
        db.query("SELECT count(*) AS c FROM symbols WHERE name = 'greetUser'").get() as { c: number }
      ).toEqual({ c: 0 });

      // Next sync must detect in_progress, force rebuild, restore missing symbols, and set clean
      await syncWorkspaceV3(root, { db, semanticPool: runtime.semanticPool });
      expect(getMeta(db, 'sync_state')).toBe('clean');
      expect(
        db.query("SELECT count(*) AS c FROM symbols WHERE name = 'greetUser'").get() as { c: number }
      ).toEqual({ c: 1 });
    } finally {
      runtime.dispose();
    }
  });

  test('AnalysisSupervisor handles 4 parallel search_code + 1 map_workspace(force_sync:true) without SQLITE_BUSY', async () => {
    const root = createTempWorkspace();
    const runtime = createEngineRuntimeContainer();
    const supervisor = new AnalysisSupervisor({ runtime, ownsRuntime: true });
    try {
      const jobs = [
        supervisor.run('search_code', { root, query: 'greetUser', kind: 'symbol' }, root),
        supervisor.run('search_code', { root, query: 'msg', kind: 'symbol' }, root),
        supervisor.run('search_code', { root, query: 'greetUser', kind: 'text' }, root),
        supervisor.run('search_code', { root, query: 'consumer', kind: 'text' }, root),
        supervisor.run('map_workspace', { root, force_sync: true }, root),
      ];

      // While fast jobs are queued/running, exclusive job must wait until activeFastCount === 0
      const results = await Promise.all(jobs);
      expect(results).toHaveLength(5);
      for (const res of results) {
        expect(res.isError).toBeFalsy();
      }
      await Promise.resolve();
      expect(supervisor.getStats()).toEqual({
        activeExclusive: false,
        activeFastCount: 0,
        queuedCount: 0,
      });
    } finally {
      await supervisor.close();
    }
  });

  test('syncDirtyFilesV3 advances workspaceRevision in O(delta) without full files table scan', async () => {
    const root = createTempWorkspace();
    const runtime = createEngineRuntimeContainer();
    try {
      const db = runtime.dbPool.get(root);
      const initial = await syncWorkspaceV3(root, { db, semanticPool: runtime.semanticPool });

      const targetFile = join(root, 'src', 'index.ts');
      writeFileSync(
        targetFile,
        'export function greetUser(name: string): string {\n  return `Hi ${name}`;\n}\n',
        'utf8'
      );

      const querySpy = spyOn(db, 'query');
      const dirtyRes = await syncDirtyFilesV3(root, [targetFile], {
        db,
        semanticPool: runtime.semanticPool,
      });

      expect(dirtyRes.mode).toBe('watcher-dirty');
      expect(dirtyRes.modified).toBe(1);
      expect(dirtyRes.workspaceRevision).toBeTruthy();
      expect(dirtyRes.workspaceRevision).not.toBe(initial.workspaceRevision);

      const fullFileScanCalls = querySpy.mock.calls.filter(
        ([sql]) => typeof sql === 'string' && sql.includes('SELECT path, content_hash FROM files ORDER BY path ASC')
      );
      expect(fullFileScanCalls).toHaveLength(0);
      querySpy.mockRestore();
    } finally {
      runtime.dispose();
    }
  });

  test('readSlice and searchCode honor aborted analysis signal', async () => {
    const root = createTempWorkspace();
    const runtime = createEngineRuntimeContainer();
    try {
      const db = runtime.dbPool.get(root);
      await syncWorkspaceV3(root, { db, semanticPool: runtime.semanticPool });

      const controller = new AbortController();
      controller.abort(new Error('REQUEST_CANCELLED: test abort'));

      await expect(
        withAnalysisContext(
          () => readSlice({ workspaceRoot: root, path: 'src/index.ts', db, skipSync: true }),
          controller.signal
        )
      ).rejects.toThrow('REQUEST_CANCELLED');

      await expect(
        withAnalysisContext(
          () => searchCode({ workspaceRoot: root, query: 'greetUser', kind: 'symbol', db, skipSync: true }),
          controller.signal
        )
      ).rejects.toThrow('REQUEST_CANCELLED');
    } finally {
      runtime.dispose();
    }
  });
});
