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
import { mapWorkspace } from '../../src/engine/v2/workspace-map-service';
import { inspectFile } from '../../src/engine/v2/file-inspection-service';
import { queryGraph } from '../../src/engine/v2/graph-query-service';
import { formatWorkspaceMapText } from '../../src/tools/v2/formatters/workspace-map';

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

  test('P1: computeOrphanFiles excludes CLI entrypoints from package.json bin/scripts and shebang files', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'strata-audit-cli-orphan-'));
    tempDirs.push(projectDir);

    await mkdir(join(projectDir, 'src', 'cli'), { recursive: true });
    await writeFile(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'cli-app',
        main: 'dist/index.js',
        bin: {
          'cli-direct': 'src/cli/bin-entry.ts',
        },
        scripts: {
          build: 'bun build ./src/cli/index.ts --outfile dist/cli.js',
          start: 'bun run src/cli/runner.ts',
        },
      })
    );
    await writeFile(join(projectDir, 'src', 'index.ts'), 'export const lib = 1;\n');
    await writeFile(join(projectDir, 'src', 'cli', 'index.ts'), 'export function mainCli() { return 1; }\n');
    await writeFile(join(projectDir, 'src', 'cli', 'bin-entry.ts'), 'export const binEntry = true;\n');
    await writeFile(join(projectDir, 'src', 'cli', 'runner.ts'), 'export const runner = true;\n');
    await writeFile(
      join(projectDir, 'src', 'shebang-only.ts'),
      '#!/usr/bin/env bun\nexport const shebangEntry = true;\n'
    );
    await writeFile(join(projectDir, 'src', 'dead-helper.ts'), 'export const unusedHelper = 42;\n');

    const env = await mapWorkspace({
      workspaceRoot: projectDir,
      view: 'health',
      categories: ['orphanFiles'],
    });

    const orphanRelPaths = (env.data.health?.orphanFiles ?? []).map((o) => o.relPath);
    expect(orphanRelPaths).not.toContain('src/cli/index.ts');
    expect(orphanRelPaths).not.toContain('src/cli/bin-entry.ts');
    expect(orphanRelPaths).not.toContain('src/cli/runner.ts');
    expect(orphanRelPaths).not.toContain('src/shebang-only.ts');
    expect(orphanRelPaths).toContain('src/dead-helper.ts');
  });

  test('P1: inspectFile and queryGraph report ignored directory clearly for unindexed scripts/ files', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'strata-audit-ignored-file-'));
    tempDirs.push(projectDir);

    await mkdir(join(projectDir, 'src'), { recursive: true });
    await mkdir(join(projectDir, 'scripts'), { recursive: true });
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'ignored-test-app' }));
    await writeFile(join(projectDir, 'src', 'index.ts'), 'export const ok = true;\n');
    await writeFile(join(projectDir, 'scripts', 'package-smoke.ts'), 'export function runSmoke() { return 1; }\n');

    await expect(
      inspectFile({
        workspaceRoot: projectDir,
        path: 'scripts/package-smoke.ts',
      })
    ).rejects.toThrow(/ignored directory "scripts\/"/);

    await expect(
      queryGraph({
        workspaceRoot: projectDir,
        query: 'references',
        target: { file: 'scripts/package-smoke.ts', line: 1 },
      })
    ).rejects.toThrow(/ignored directory "scripts\/"/);
  });

  test('P2: formatWorkspaceMapText omits empty UNUSED COMPONENT CANDIDATES (0) on non-UI health view', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'strata-audit-non-ui-health-'));
    tempDirs.push(projectDir);

    await mkdir(join(projectDir, 'src'), { recursive: true });
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'non-ui-cli' }));
    await writeFile(join(projectDir, 'src', 'index.ts'), 'export const version = "1.0.0";\n');

    const env = await mapWorkspace({
      workspaceRoot: projectDir,
      view: 'health',
    });

    expect(env.data.health?.unusedComponents).toEqual([]);
    const text = formatWorkspaceMapText(env);
    expect(text).not.toContain('UNUSED COMPONENT CANDIDATES (0):');
  });

  test('P1: dynamic import() creates imports edge and excludes lazy-loaded module from orphanFiles', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'strata-audit-dyn-import-'));
    tempDirs.push(projectDir);

    await mkdir(join(projectDir, 'src'), { recursive: true });
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'dyn-import-app' }));
    await writeFile(
      join(projectDir, 'src', 'index.ts'),
      `export async function run() {\n  const mod = await import('./lazy-cmd');\n  return mod.execute();\n}\n`
    );
    await writeFile(
      join(projectDir, 'src', 'lazy-cmd.ts'),
      `export function execute() { return 'ok'; }\n`
    );

    const env = await mapWorkspace({
      workspaceRoot: projectDir,
      view: 'health',
      categories: ['orphanFiles'],
    });
    const orphanRelPaths = (env.data.health?.orphanFiles ?? []).map((o) => o.relPath);
    expect(orphanRelPaths).not.toContain('src/lazy-cmd.ts');

    const refs = await queryGraph({
      workspaceRoot: projectDir,
      query: 'references',
      target: { file: 'src/lazy-cmd.ts' },
    });
    expect(refs.data.items.some((item) => item.relPath === 'src/index.ts')).toBe(true);
  });
});
