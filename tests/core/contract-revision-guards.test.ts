import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  defaultWarmDbPool,
  inspectFile,
  mapWorkspace,
  queryGraph,
  readSlice,
  searchCode,
  SemanticProjectPool,
  STRATA_ENVELOPE_SCHEMA_VERSION,
  StaleRevisionError,
} from '../../src/engine/v2';
import { createMcpServer } from '../../src/mcp';

const tempDirs: string[] = [];

function createTempWorkspace(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    defaultWarmDbPool.close(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Slice 2: QueryEnvelope schemaVersion and atomic expectedRevision checks', () => {
  test('stamps schemaVersion on all 5 services and enforces expectedRevision atomically', async () => {
    const root = createTempWorkspace('strata-slice2-');
    const semanticPool = new SemanticProjectPool({ maxActiveProjects: 2 });

    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'slice2-app', dependencies: { react: '^18.3.0' } })
    );
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true, target: 'ES2022', moduleResolution: 'bundler' } })
    );
    writeFile(
      root,
      'src/Child.tsx',
      `export function Child({ label }: { label: string }) {\n  return <span>{label}</span>;\n}\n`
    );
    writeFile(
      root,
      'src/App.tsx',
      `import { Child } from './Child';\nexport function App() {\n  return <Child label="hello" />;\n}\n`
    );

    const mapRes = await mapWorkspace({ workspaceRoot: root, view: 'overview', semanticPool });
    expect(mapRes.schemaVersion).toBe(STRATA_ENVELOPE_SCHEMA_VERSION);
    expect(mapRes.workspaceRevision).toBeTruthy();
    const rev1 = mapRes.workspaceRevision!;

    // Whitespace-only expectedRevision is ignored safely
    const inspectRes = await inspectFile({
      workspaceRoot: root,
      path: 'src/App.tsx',
      expectedRevision: '   ',
      semanticPool,
    });
    expect(inspectRes.schemaVersion).toBe(STRATA_ENVELOPE_SCHEMA_VERSION);
    expect(inspectRes.workspaceRevision).toBe(rev1);

    // Matching expectedRevision passes across queryGraph, searchCode, and readSlice
    const graphRes = await queryGraph({
      workspaceRoot: root,
      query: 'callHierarchy',
      direction: 'down',
      target: { file: 'src/App.tsx', symbol: 'App' },
      expectedRevision: rev1,
      semanticPool,
    });
    expect(graphRes.schemaVersion).toBe(STRATA_ENVELOPE_SCHEMA_VERSION);
    expect(graphRes.workspaceRevision).toBe(rev1);
    const edge = graphRes.data.items?.[0];
    expect(edge?.edgeKind).toBe('renders');
    expect(edge?.ownerName).toBe('App');
    expect(edge?.targetName).toBe('Child');
    expect(edge?.targetRelPath).toBe('src/Child.tsx');

    const searchRes = await searchCode({
      workspaceRoot: root,
      query: 'Child',
      kind: 'symbol',
      expectedRevision: rev1,
    });
    expect(searchRes.schemaVersion).toBe(STRATA_ENVELOPE_SCHEMA_VERSION);
    expect(searchRes.workspaceRevision).toBe(rev1);

    const sliceOk = await readSlice({
      workspaceRoot: root,
      sourceRef: edge!.sourceRef,
      expectedRevision: rev1,
    });
    expect(sliceOk.schemaVersion).toBe(STRATA_ENVELOPE_SCHEMA_VERSION);
    expect(sliceOk.workspaceRevision).toBe(rev1);

    // Modify an unrelated file so rev1 becomes stale while App.tsx sourceRef hash is still valid
    writeFile(
      root,
      'src/Child.tsx',
      `export function Child({ label }: { label: string }) {\n  return <div>{label}!</div>;\n}\n`
    );

    await expect(
      queryGraph({
        workspaceRoot: root,
        query: 'componentTree',
        direction: 'down',
        target: { file: 'src/App.tsx', symbol: 'App' },
        expectedRevision: rev1,
        semanticPool,
      })
    ).rejects.toBeInstanceOf(StaleRevisionError);

    try {
      await readSlice({
        workspaceRoot: root,
        sourceRef: edge!.sourceRef,
        expectedRevision: rev1,
      });
      throw new Error('Expected StaleRevisionError');
    } catch (err) {
      expect(err).toBeInstanceOf(StaleRevisionError);
      const stale = err as StaleRevisionError;
      expect(stale.code).toBe('STALE_REVISION');
      expect(stale.details?.expectedRevision).toBe(rev1);
      expect(typeof stale.details?.currentRevision).toBe('string');
      expect(stale.details?.currentRevision).not.toBe(rev1);
    }

    semanticPool.disposeAll();
  });

  test('MCP tools accept expected_revision and return STALE_REVISION structured error on mismatch', async () => {
    const root = createTempWorkspace('strata-slice2-mcp-');
    writeFile(root, 'package.json', JSON.stringify({ name: 'mcp-rev-test' }));
    writeFile(root, 'src/a.ts', 'export const alpha = 1;\n');

    const server = createMcpServer();
    const client = new Client({ name: 'slice2-mcp-client', version: '0.13.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const initial = await client.callTool({
        name: 'map_workspace',
        arguments: { root, view: 'overview', format: 'json' },
      });
      expect(initial.isError).toBeUndefined();
      const env1 = initial.structuredContent as { schemaVersion?: string; workspaceRevision?: string };
      expect(env1.schemaVersion).toBe(STRATA_ENVELOPE_SCHEMA_VERSION);
      expect(env1.workspaceRevision).toBeTruthy();

      writeFile(root, 'src/a.ts', 'export const alpha = 2;\n');

      const staleRes = await client.callTool({
        name: 'search_code',
        arguments: {
          root,
          query: 'alpha',
          format: 'json',
          expected_revision: env1.workspaceRevision,
        },
      });
      expect(staleRes.isError).toBe(true);
      expect((staleRes.content as Array<{ text: string }>)[0]?.text).toContain('STALE_REVISION');
      const errObj = (staleRes.structuredContent as { error?: { code?: string } } | undefined)?.error;
      expect(errObj?.code).toBe('STALE_REVISION');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
