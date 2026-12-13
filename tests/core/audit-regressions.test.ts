import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp';
import {
  clearLastKnownProjectRoot,
  getLastKnownProjectRoot,
  runWithRequestProjectRoot,
  setLastKnownProjectRoot,
} from '../../src/engine/path-resolver';
import { collectPackageSourceFiles } from '../../src/engine/v2/semantic/language-host';
import { createCallerEndpointResolver } from '../../src/engine/v2/http-boundaries';

describe('Audit regression guards', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearLastKnownProjectRoot();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('P0: multi-session clientCwd isolation does not leak module-global lastKnownProjectRoot', async () => {
    const projectA = await mkdtemp(join(tmpdir(), 'strata-audit-proj-a-'));
    const projectB = await mkdtemp(join(tmpdir(), 'strata-audit-proj-b-'));
    tempDirs.push(projectA, projectB);

    await writeFile(join(projectA, 'package.json'), JSON.stringify({ name: 'project-a' }));
    await writeFile(join(projectA, 'alpha.ts'), 'export const alpha = 1;\n');
    await writeFile(join(projectB, 'package.json'), JSON.stringify({ name: 'project-b' }));
    await writeFile(join(projectB, 'beta.ts'), 'export const beta = 2;\n');

    // Pollute module-global lastKnownProjectRoot with projectA
    setLastKnownProjectRoot(projectA);

    // ALS isolation: runWithRequestProjectRoot(undefined, ...) must not leak lastKnownProjectRoot
    expect(runWithRequestProjectRoot(undefined, () => getLastKnownProjectRoot())).toBeUndefined();

    // Daemon session B with clientCwd = projectB, no MCP roots, no explicit args.root
    const serverB = createMcpServer({
      daemonSession: true,
      sessionId: 'session-b',
      clientCwd: projectB,
    });
    const clientB = new Client({ name: 'test-client-b', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await serverB.connect(serverTransport);
      await clientB.connect(clientTransport);

      const res = await clientB.callTool({
        name: 'map_workspace',
        arguments: { view: 'overview' },
      });
      expect(res.isError).toBeFalsy();
      const text = (res.content as Array<{ text: string }>)[0].text;
      expect(text).toContain('project-b');
      expect(text).not.toContain('project-a');
    } finally {
      await clientB.close().catch(() => {});
      await serverB.close().catch(() => {});
    }
  });

  test('P0: isPathInsideRoot handles filesystem root "/" when allowedRoot is "/"', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'strata-audit-root-slash-'));
    tempDirs.push(projectDir);

    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'root-slash-app' }));
    await writeFile(join(projectDir, 'index.ts'), 'export const ok = true;\n');

    const server = createMcpServer({
      allowedRoot: '/',
      clientCwd: projectDir,
    });
    const client = new Client({ name: 'test-client-slash', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const res = await client.callTool({
        name: 'map_workspace',
        arguments: { root: projectDir, view: 'overview' },
      });
      expect(res.isError).toBeFalsy();
      const text = (res.content as Array<{ text: string }>)[0].text;
      expect(text).not.toContain('PATH_TRAVERSAL_DENIED');
      expect(text).toContain('root-slash-app');
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  });

  test('P1: collectPackageSourceFiles terminates cleanly on symlink directory cycles', async () => {
    const pkgDir = await mkdtemp(join(tmpdir(), 'strata-audit-symlink-'));
    tempDirs.push(pkgDir);

    const subDir = join(pkgDir, 'src');
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, 'entry.ts'), 'export const v = 42;\n');
    // Create a directory symlink cycle pointing back to pkgDir
    await symlink(pkgDir, join(subDir, 'loop'));

    const files = collectPackageSourceFiles(pkgDir);
    expect(files.some((f) => f.endsWith('/src/entry.ts'))).toBe(true);
    expect(files.length).toBe(1);
  });

  test('P2: createCallerEndpointResolver escapes regex metacharacters and preserves $&/$1/$$ in replacement values', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE symbol_edges (
        target_file_id INTEGER,
        target_name TEXT,
        edge_kind TEXT,
        payload_json TEXT
      );
    `);
    db.query(
      `INSERT INTO symbol_edges (target_file_id, target_name, edge_kind, payload_json)
       VALUES (?, ?, 'calls', ?)`
    ).run(
      1,
      'useApi',
      JSON.stringify({
        endpointOptions: {
          apiEndpoint: '/api/v1/items/$&/$1/$$',
          'bad[key': '/should-not-throw',
        },
      })
    );

    const resolveCaller = createCallerEndpointResolver(db, () => undefined);
    const resolved = resolveCaller(':apiBase:apiEndpoint', 'GET', 1, 'src/composables/useApi.ts');
    db.close();

    expect(resolved).toHaveLength(1);
    expect(resolved[0].url).toBe('/api/v1/items/$&/$1/$$');
  });
});
