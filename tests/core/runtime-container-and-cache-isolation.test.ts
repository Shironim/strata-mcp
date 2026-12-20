import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AnalysisSupervisor } from '../../src/analysis-supervisor';
import {
  createEngineRuntimeContainer,
  defaultSyncCoordinator,
  defaultWarmDbPool,
  mapWorkspace,
  runWithEngineRuntime,
} from '../../src/engine/v2';
import { createMcpServer } from '../../src/mcp';

const tempRoots: string[] = [];

function createSampleWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'strata-phase2-'));
  tempRoots.push(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'phase2-test' }));
  writeFileSync(
    join(root, 'src', 'App.tsx'),
    'export function App() { return <main>hello</main>; }\n'
  );
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 2: EngineRuntimeContainer & daemon pool isolation', () => {
  it('createMcpServer with daemonSession + runtime never calls defaultSyncCoordinator or defaultWarmDbPool', async () => {
    const root = createSampleWorkspace();
    const runtime = createEngineRuntimeContainer();
    const supervisor = new AnalysisSupervisor({ runtime, ownsRuntime: false });

    const syncSpy = spyOn(defaultSyncCoordinator, 'ensureSynced');
    const dbSpy = spyOn(defaultWarmDbPool, 'get');

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createMcpServer({
      daemonSession: true,
      runtime,
      supervisor,
      syncCoordinator: runtime.syncCoordinator,
      clientCwd: root,
    });
    const client = new Client({ name: 'phase2-test-client', version: '1.0.0' }, {});

    try {
      await mcpServer.connect(serverTransport);
      await client.connect(clientTransport);

      const mapRes = await client.callTool({
        name: 'map_workspace',
        arguments: { root, view: 'overview' },
      });
      expect(mapRes.isError).not.toBe(true);

      const res = await client.readResource({ uri: 'strata://components/index' });
      expect(res.contents[0]?.mimeType).toBe('application/json');

      expect(syncSpy).toHaveBeenCalledTimes(0);
      expect(dbSpy).toHaveBeenCalledTimes(0);
      expect(runtime.dbPool.size()).toBe(1);
    } finally {
      syncSpy.mockRestore();
      dbSpy.mockRestore();
      await client.close().catch(() => {});
      await mcpServer.close().catch(() => {});
      await supervisor.close();
      runtime.dispose();
    }
  });

  it('closing one AnalysisSupervisor does not dispose another runtime container', async () => {
    const root = createSampleWorkspace();
    const r1 = createEngineRuntimeContainer();
    const r2 = createEngineRuntimeContainer();
    const s1 = new AnalysisSupervisor({ runtime: r1 });
    const s2 = new AnalysisSupervisor({ runtime: r2 });

    try {
      const res1 = await s1.run('map_workspace', { root, view: 'overview' }, root);
      const res2 = await s2.run('map_workspace', { root, view: 'overview' }, root);
      expect(res1.isError).not.toBe(true);
      expect(res2.isError).not.toBe(true);
      expect(r1.dbPool.size()).toBe(1);
      expect(r2.dbPool.size()).toBe(1);

      await s1.close();
      expect(r1.dbPool.size()).toBe(0);
      expect(r2.dbPool.size()).toBe(1);
    } finally {
      await s2.close();
    }
  });

  it('buildHealthView isolates cache entries by dbFilename on the same workspace root', async () => {
    const root = createSampleWorkspace();
    const runtime = createEngineRuntimeContainer();

    try {
      await runWithEngineRuntime(runtime, async () => {
        const resA = await mapWorkspace({ workspaceRoot: root, view: 'health', dbFilename: 'a.db' });
        const resB = await mapWorkspace({ workspaceRoot: root, view: 'health', dbFilename: 'b.db' });
        expect(resA.data.view).toBe('health');
        expect(resB.data.view).toBe('health');
        expect(runtime.healthCache.size).toBe(2);
      });
    } finally {
      runtime.dispose();
    }
  });
});
