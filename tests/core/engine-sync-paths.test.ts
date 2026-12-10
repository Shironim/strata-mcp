import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearLastKnownProjectRoot,
  isPathWithinPrefix,
  resolveProjectRoot,
  resolveWorkspacePath,
  runWithRequestProjectRoot,
  setLastKnownProjectRoot,
} from '../../src/engine/path-resolver';
import { isFastReadOnlyJob } from '../../src/analysis-supervisor';
import {
  createStrataEngine,
  defaultSemanticPool,
  defaultSyncCoordinator,
  defaultWarmDbPool,
  initSchemaV3,
  SemanticProjectPool,
  syncDirtyFilesV3,
  syncWorkspaceV3,
  WorkspaceSyncCoordinator,
} from '../../src/engine/v2';
import { createApiRouteMatcher } from '../../src/engine/v2/http-boundaries';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearLastKnownProjectRoot();
  defaultSemanticPool.disposeAll();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    defaultWarmDbPool.close(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

describe('strata-mcp P1 engine, sync, path, semantic-pool & route-matcher regressions', () => {
  test('1. executeDirtySyncV3 updates routes table on add, rename, and delete', async () => {
    const workDir = await makeTempDir('strata-p1-dirty-routes-');
    await mkdir(join(workDir, 'app/api/orders'), { recursive: true });
    await writeFile(
      join(workDir, 'package.json'),
      JSON.stringify({ name: 'next-dirty-routes', dependencies: { next: '^15.0.0', react: '^19.0.0' } })
    );
    const ordersRoute = join(workDir, 'app/api/orders/route.ts');
    await writeFile(ordersRoute, 'export async function GET() { return new Response("orders"); }\n');

    await syncWorkspaceV3(workDir);
    const db = defaultWarmDbPool.get(workDir);

    const initialRoutes = db
      .query('SELECT url_path FROM routes ORDER BY url_path')
      .all() as Array<{ url_path: string }>;
    expect(initialRoutes.map((r) => r.url_path)).toEqual(['/api/orders']);

    // Add a new API route via dirty sync
    const invoicesRoute = join(workDir, 'app/api/invoices/route.ts');
    await mkdir(join(workDir, 'app/api/invoices'), { recursive: true });
    await writeFile(invoicesRoute, 'export async function POST() { return new Response("inv"); }\n');

    const addStats = await syncDirtyFilesV3(workDir, [invoicesRoute]);
    expect(addStats.added).toBe(1);

    const afterAdd = db
      .query('SELECT url_path FROM routes ORDER BY url_path')
      .all() as Array<{ url_path: string }>;
    expect(afterAdd.map((r) => r.url_path)).toEqual(['/api/invoices', '/api/orders']);

    // Rename /api/orders -> /api/billing (delete old + create new) via dirty sync
    await rm(ordersRoute);
    const billingRoute = join(workDir, 'app/api/billing/route.ts');
    await mkdir(join(workDir, 'app/api/billing'), { recursive: true });
    await writeFile(billingRoute, 'export async function GET() { return new Response("bill"); }\n');

    const renameStats = await syncDirtyFilesV3(workDir, [ordersRoute, billingRoute]);
    expect(renameStats.deleted).toBe(1);
    expect(renameStats.added).toBe(1);

    const afterRename = db
      .query('SELECT url_path FROM routes ORDER BY url_path')
      .all() as Array<{ url_path: string }>;
    expect(afterRename.map((r) => r.url_path)).toEqual(['/api/billing', '/api/invoices']);

    // Delete /api/invoices via dirty sync
    await rm(invoicesRoute);
    const delStats = await syncDirtyFilesV3(workDir, [invoicesRoute]);
    expect(delStats.deleted).toBe(1);

    const afterDelete = db
      .query('SELECT url_path FROM routes ORDER BY url_path')
      .all() as Array<{ url_path: string }>;
    expect(afterDelete.map((r) => r.url_path)).toEqual(['/api/billing']);
  });

  test('2. WorkspaceSyncCoordinator serializes distinct packageKey flights on same DB and coalesces force: true waiters', async () => {
    const workDir = await makeTempDir('strata-p1-coord-');
    await mkdir(join(workDir, 'apps/web/src'), { recursive: true });
    await mkdir(join(workDir, 'apps/admin/src'), { recursive: true });
    await writeFile(
      join(workDir, 'package.json'),
      JSON.stringify({ name: 'coord-mono', private: true, workspaces: ['apps/*'] })
    );
    await writeFile(
      join(workDir, 'apps/web/package.json'),
      JSON.stringify({ name: '@mono/web', dependencies: { react: '^19.0.0' } })
    );
    await writeFile(
      join(workDir, 'apps/admin/package.json'),
      JSON.stringify({ name: '@mono/admin', dependencies: { react: '^19.0.0' } })
    );
    await writeFile(join(workDir, 'apps/web/src/index.ts'), 'export const webApp = 1;\n');
    await writeFile(join(workDir, 'apps/admin/src/index.ts'), 'export const adminApp = 2;\n');

    const coordinator = new WorkspaceSyncCoordinator();
    try {
      let activeSyncs = 0;
      let maxConcurrent = 0;
      let totalScans = 0;

      const trackProgress = (ev: { stage: string; status: string }) => {
        if (ev.stage === 'scan' && ev.status === 'start') {
          totalScans++;
          activeSyncs++;
          maxConcurrent = Math.max(maxConcurrent, activeSyncs);
        } else if (ev.stage === 'commit' && ev.status === 'done') {
          activeSyncs--;
        }
      };

      // Initial sync initializes engine_fingerprint; then concurrent distinct packageKey flights must serialize
      await coordinator.ensureSynced(workDir);
      const [webRes, adminRes] = await Promise.all([
        coordinator.ensureSynced(workDir, { packageKey: 'apps/web', onProgress: trackProgress }),
        coordinator.ensureSynced(workDir, { packageKey: 'apps/admin', onProgress: trackProgress }),
      ]);
      expect(maxConcurrent).toBe(1);
      expect(totalScans).toBe(2);
      expect(webRes.packagesSynced).toBe(1);
      expect(adminRes.packagesSynced).toBe(1);

      // Reset counters and test force: true thundering herd coalescing
      activeSyncs = 0;
      maxConcurrent = 0;
      totalScans = 0;

      const initial = coordinator.ensureSynced(workDir, { onProgress: trackProgress });
      const [f1, f2, f3, f4] = await Promise.all([
        coordinator.ensureSynced(workDir, { force: true, onProgress: trackProgress }),
        coordinator.ensureSynced(workDir, { force: true, onProgress: trackProgress }),
        coordinator.ensureSynced(workDir, { force: true, onProgress: trackProgress }),
        coordinator.ensureSynced(workDir, { force: true, onProgress: trackProgress }),
      ]);
      await initial;

      expect(maxConcurrent).toBe(1);
      // 1 initial flight + 1 coalesced forced flight = 2 total runs (NOT 5)
      expect(totalScans).toBe(2);
      expect(f2).toEqual(f1);
      expect(f3).toEqual(f1);
      expect(f4).toEqual(f1);
    } finally {
      coordinator.closeAll();
    }
  });

  test('3. syncWorkspaceV3 handles mid-sync ENOENT in chunked & worker-pool mode without dangling edges', async () => {
    const workDir = await makeTempDir('strata-p1-enoent-');
    await mkdir(join(workDir, 'src'), { recursive: true });
    await writeFile(
      join(workDir, 'package.json'),
      JSON.stringify({ name: 'enoent-chunked', dependencies: { react: '^19.0.0' } })
    );

    // >500 files activates useChunkedStreaming (SYNC_CHUNK_SIZE = 500)
    const totalFiles = 520;
    const victimLaterChunk = join(workDir, 'src/mod510.ts');
    const consumerFile = join(workDir, 'src/mod001.ts');

    for (let i = 0; i < totalFiles; i++) {
      const padded = String(i).padStart(3, '0');
      if (i === 1) {
        await writeFile(
          consumerFile,
          'import { victimFn } from "./mod510";\nexport function consumerFn() { return victimFn(); }\n'
        );
      } else if (i === 510) {
        await writeFile(victimLaterChunk, 'export function victimFn() { return 510; }\n');
      } else {
        await writeFile(
          join(workDir, `src/mod${padded}.ts`),
          `export function fn${padded}() { return ${i}; }\n`
        );
      }
    }

    // Initial cold sync indexes all 520 files including mod510 and the edge mod001 -> mod510
    const initial = await syncWorkspaceV3(workDir, { parallelThreshold: 10000 });
    expect(initial.added).toBe(totalFiles);

    const db = defaultWarmDbPool.get(workDir);
    const initialEdge = db
      .query(
        `SELECT e.target_file_id
         FROM symbol_edges e
         JOIN files f ON f.id = e.source_file_id
         WHERE f.rel_path = 'src/mod001.ts'`
      )
      .get() as { target_file_id: number | null } | null;
    expect(initialEdge?.target_file_id).not.toBeNull();

    // Touch mod001 and mod510 so both are queued in toExtract, plus touch 505 other files
    // to force chunked streaming (>500 in toExtract) AND worker pool execution.
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(
      consumerFile,
      'import { victimFn } from "./mod510";\nexport function consumerFn() { return victimFn() + 1; }\n'
    );
    await writeFile(victimLaterChunk, 'export function victimFn() { return 511; }\n');

    // Delete victimLaterChunk right after scan finishes (before Stage 2 reads it)
    let deletedMidSync = false;
    const stats = await syncWorkspaceV3(workDir, {
      force: true,
      parallelThreshold: 64,
      onProgress: (ev) => {
        if (ev.stage === 'scan' && ev.status === 'done' && !deletedMidSync) {
          deletedMidSync = true;
          // Synchronously unlink inside progress callback before Stage 2 runs
          require('node:fs').unlinkSync(victimLaterChunk);
        }
      },
    });

    expect(deletedMidSync).toBe(true);
    expect(stats.deleted).toBe(1);

    // Victim must be gone from files and have zero dangling symbol_edges
    const victimRow = db
      .query("SELECT id FROM files WHERE rel_path = 'src/mod510.ts'")
      .get();
    expect(victimRow).toBeNull();

    const danglingSources = db
      .query(
        'SELECT count(*) AS c FROM symbol_edges WHERE source_file_id NOT IN (SELECT id FROM files)'
      )
      .get() as { c: number };
    const danglingTargets = db
      .query(
        'SELECT count(*) AS c FROM symbol_edges WHERE target_file_id IS NOT NULL AND target_file_id NOT IN (SELECT id FROM files)'
      )
      .get() as { c: number };
    expect(danglingSources.c).toBe(0);
    expect(danglingTargets.c).toBe(0);

    // Target edge from mod001 -> mod510 must be unlinked (NULL), not pointing to a deleted ID
    const postEdge = db
      .query(
        `SELECT e.target_file_id
         FROM symbol_edges e
         JOIN files f ON f.id = e.source_file_id
         WHERE f.rel_path = 'src/mod001.ts'`
      )
      .get() as { target_file_id: number | null } | null;
    expect(postEdge?.target_file_id).toBeNull();

    // FTS5 integrity must remain intact
    expect(() => db.run("INSERT INTO symbols_fts(symbols_fts) VALUES ('integrity-check')")).not.toThrow();
  }, 30000);

  test('4. path-resolver respects AsyncLocalStorage request root and rejects sibling prefix collisions', async () => {
    const baseTmp = await makeTempDir('strata-p1-paths-');
    const repoA = join(baseTmp, 'app');
    const repoB = join(baseTmp, 'app-other');
    await mkdir(join(repoA, 'src'), { recursive: true });
    await mkdir(join(repoB, 'src'), { recursive: true });
    await writeFile(join(repoA, 'package.json'), '{"name":"app-a"}');
    await writeFile(join(repoB, 'package.json'), '{"name":"app-b"}');
    await writeFile(join(repoA, 'src/entry.ts'), 'export const a = 1;\n');
    await writeFile(join(repoB, 'src/entry.ts'), 'export const b = 2;\n');

    // Contaminate module-global lastKnownProjectRoot with repoB
    setLastKnownProjectRoot(repoB);

    // Inside runWithRequestProjectRoot(repoA), ALS root MUST win over global lastKnownProjectRoot
    const alsResolved = runWithRequestProjectRoot(repoA, () => ({
      projectRoot: resolveProjectRoot(),
      entryPath: resolveWorkspacePath('src/entry.ts'),
      emptyPath: resolveWorkspacePath(''),
    }));
    expect(alsResolved.projectRoot).toBe(repoA);
    expect(alsResolved.entryPath).toBe(join(repoA, 'src/entry.ts'));
    expect(alsResolved.emptyPath).toBe(repoA);

    // Outside ALS, global fallback remains repoB
    expect(resolveProjectRoot()).toBe(repoB);

    // Sibling prefix boundary check: /.../app-other must NOT match /.../app
    expect(isPathWithinPrefix(repoB, repoA)).toBe(false);
    expect(isPathWithinPrefix(join(repoB, 'src/entry.ts'), repoA)).toBe(false);
    expect(isPathWithinPrefix(repoA, repoA)).toBe(true);
    expect(isPathWithinPrefix(join(repoA, 'src/entry.ts'), repoA)).toBe(true);

    // resolveWorkspacePath with rootHint = /mock/app must not treat /mock/app-other/x.ts as inside /mock/app
    const siblingVirtual = resolveWorkspacePath('/mock/app-other/x.ts', '/mock/app');
    expect(siblingVirtual).toBe('/mock/app/mock/app-other/x.ts');
  });

  test('5. SemanticProjectPool invalidates packageCache on manifest mtime change and syncs rootScriptNames on file add/delete', async () => {
    const workDir = await makeTempDir('strata-p1-sempool-');
    await mkdir(join(workDir, 'src'), { recursive: true });
    const pkgJsonPath = join(workDir, 'package.json');
    await writeFile(pkgJsonPath, JSON.stringify({ name: 'sem-app', dependencies: { vue: '^3.5.0' } }));
    const fileA = join(workDir, 'src/alpha.ts');
    await writeFile(fileA, 'export function alphaVal(): number { return 1; }\n');

    const pool = new SemanticProjectPool({ maxActiveProjects: 2 });
    try {
      const proj1 = pool.acquireProject(workDir, fileA);
      expect(proj1).not.toBeNull();
      expect(proj1!.pkg.name).toBe('sem-app');
      expect(proj1!.languageService.getProgram()?.getSourceFiles().map((sf) => sf.fileName)).toContain(
        fileA
      );

      // Add a new .ts file and a new .vue SFC file and notify invalidateFile
      const fileB = join(workDir, 'src/beta.ts');
      const compVue = join(workDir, 'src/Panel.vue');
      await writeFile(fileB, 'export const betaVal = 42;\n');
      await writeFile(
        compVue,
        '<script setup lang="ts">\nconst props = defineProps<{ heading: string }>();\n</script>\n<template><h1>{{ props.heading }}</h1></template>\n'
      );

      pool.invalidateFile(fileB);
      pool.invalidateFile(compVue);

      const scriptsAfterAdd =
        proj1!.languageService.getProgram()?.getSourceFiles().map((sf) => sf.fileName) ?? [];
      expect(scriptsAfterAdd).toContain(fileB);
      expect(scriptsAfterAdd).toContain(`${compVue}.__strata__.tsx`);

      // Props expansion on newly added SFC works immediately
      const props = pool.expandComponentProps(workDir, compVue);
      expect(props).toEqual([{ name: 'heading', type: 'string', required: true }]);

      // Delete fileB and notify invalidateFile -> removed from rootScriptNames
      await rm(fileB);
      pool.invalidateFile(fileB);
      const scriptsAfterDelete =
        proj1!.languageService.getProgram()?.getSourceFiles().map((sf) => sf.fileName) ?? [];
      expect(scriptsAfterDelete).not.toContain(fileB);

      // Edit package.json with bumped mtime -> packageCache & ActiveProject automatically refresh
      await new Promise((r) => setTimeout(r, 20));
      await writeFile(
        pkgJsonPath,
        JSON.stringify({ name: 'sem-app-renamed', dependencies: { vue: '^3.5.0' } })
      );
      const future = new Date(Date.now() + 2000);
      await utimes(pkgJsonPath, future, future);

      const proj2 = pool.acquireProject(workDir, fileA);
      expect(proj2).not.toBeNull();
      expect(proj2!.pkg.name).toBe('sem-app-renamed');
      expect(proj2).not.toBe(proj1);

      // invalidateWorkspace clears active projects for that workspace
      pool.invalidateWorkspace(workDir);
      expect(pool.getActiveProjectCount()).toBe(0);
    } finally {
      pool.disposeAll();
    }
  });

  test('6. createApiRouteMatcher enforces [...slug] >= 1 segment, [[...slug]] >= 0, [param] bounds, and specificity order', () => {
    const db = new Database(':memory:');
    try {
      initSchemaV3(db);
      db.run(
        "INSERT INTO packages(id, package_key, name, root_path, framework, router, manifest_hash) VALUES (1, '.', 'app', '/app', 'next', 'next-app', 'h')"
      );
      const insertFile = db.prepare(
        "INSERT INTO files(id, package_id, path, rel_path, framework, mtime, size, content_hash) VALUES (?, 1, ?, ?, 'next', 1, 10, 'c')"
      );
      const insertRoute = db.prepare(
        "INSERT INTO routes(package_id, url_path, file_id, route_type, handlers_json) VALUES (1, ?, ?, 'api', ?)"
      );

      // Insert broad catch-all FIRST to ensure order-independent specificity sorting
      insertFile.run(1, '/app/api/[...slug]/route.ts', 'api/[...slug]/route.ts');
      insertRoute.run('/api/[...slug]', 1, '["GET","POST"]');

      insertFile.run(2, '/app/api/docs/[...slug]/route.ts', 'api/docs/[...slug]/route.ts');
      insertRoute.run('/api/docs/[...slug]', 2, '["GET"]');

      insertFile.run(3, '/app/api/opt/[[...slug]]/route.ts', 'api/opt/[[...slug]]/route.ts');
      insertRoute.run('/api/opt/[[...slug]]', 3, '["GET"]');

      insertFile.run(4, '/app/api/users/[id]/route.ts', 'api/users/[id]/route.ts');
      insertRoute.run('/api/users/[id]', 4, '["GET"]');

      insertFile.run(5, '/app/api/users/me/route.ts', 'api/users/me/route.ts');
      insertRoute.run('/api/users/me', 5, '["GET"]');

      const match = createApiRouteMatcher(db);

      // Exact route beats dynamic and catch-all
      expect(match('/api/users/me', 'GET')?.endpoint).toBe('/api/users/me');

      // Specific [param] route beats broad /api/[...slug] catch-all
      expect(match('/api/users/42', 'GET')?.endpoint).toBe('/api/users/[id]');

      // /api/users (shorter than /api/users/[id]) must NOT match /api/users/[id];
      // instead falls through to /api/[...slug] (which has 1 trailing segment 'users')
      expect(match('/api/users', 'GET')?.endpoint).toBe('/api/[...slug]');

      // Required catch-all /api/docs/[...slug] must NOT match /api/docs (0 trailing segments);
      // /api/docs has 'docs' as 1 segment under /api/[...slug] (only if /api/[...slug] didn't exist, it's undefined)
      // Verify directly against an isolated DB with ONLY /api/docs/[...slug] and /api/users/[id]:
      expect(match('/api/docs/intro/getting-started', 'GET')?.endpoint).toBe('/api/docs/[...slug]');

      // Optional catch-all /api/opt/[[...slug]] matches both /api/opt and /api/opt/a/b
      expect(match('/api/opt', 'GET')?.endpoint).toBe('/api/opt/[[...slug]]');
      expect(match('/api/opt/a/b', 'GET')?.endpoint).toBe('/api/opt/[[...slug]]');
    } finally {
      db.close();
    }

    // Isolated check without /api/[...slug] wildcard shadowing
    const isolatedDb = new Database(':memory:');
    try {
      initSchemaV3(isolatedDb);
      isolatedDb.run(
        "INSERT INTO packages(id, package_key, name, root_path, framework, router, manifest_hash) VALUES (1, '.', 'app', '/app', 'next', 'next-app', 'h')"
      );
      isolatedDb.run(
        "INSERT INTO files(id, package_id, path, rel_path, framework, mtime, size, content_hash) VALUES (1, 1, '/app/api/docs/[...slug]/route.ts', 'api/docs/[...slug]/route.ts', 'next', 1, 10, 'c')"
      );
      isolatedDb.run(
        "INSERT INTO files(id, package_id, path, rel_path, framework, mtime, size, content_hash) VALUES (2, 1, '/app/api/users/[id]/route.ts', 'api/users/[id]/route.ts', 'next', 1, 10, 'c')"
      );
      isolatedDb.run(
        "INSERT INTO files(id, package_id, path, rel_path, framework, mtime, size, content_hash) VALUES (3, 1, '/app/api/[...slug]/status/route.ts', 'api/[...slug]/status/route.ts', 'next', 1, 10, 'c')"
      );
      isolatedDb.run(
        "INSERT INTO files(id, package_id, path, rel_path, framework, mtime, size, content_hash) VALUES (4, 1, '/app/api/opt/[[...slug]]/ping/route.ts', 'api/opt/[[...slug]]/ping/route.ts', 'next', 1, 10, 'c')"
      );
      isolatedDb.run(
        "INSERT INTO routes(package_id, url_path, file_id, route_type, handlers_json) VALUES (1, '/api/docs/[...slug]', 1, 'api', '[\"GET\"]')"
      );
      isolatedDb.run(
        "INSERT INTO routes(package_id, url_path, file_id, route_type, handlers_json) VALUES (1, '/api/users/[id]', 2, 'api', '[\"GET\"]')"
      );
      isolatedDb.run(
        "INSERT INTO routes(package_id, url_path, file_id, route_type, handlers_json) VALUES (1, '/api/[...slug]/status', 3, 'api', '[\"GET\"]')"
      );
      isolatedDb.run(
        "INSERT INTO routes(package_id, url_path, file_id, route_type, handlers_json) VALUES (1, '/api/opt/[[...slug]]/ping', 4, 'api', '[\"GET\"]')"
      );

      const isolatedMatch = createApiRouteMatcher(isolatedDb);
      expect(isolatedMatch('/api/docs', 'GET')).toBeUndefined();
      expect(isolatedMatch('/api/docs/guide', 'GET')?.endpoint).toBe('/api/docs/[...slug]');
      expect(isolatedMatch('/api/users', 'GET')).toBeUndefined();
      expect(isolatedMatch('/api/users/123', 'GET')?.endpoint).toBe('/api/users/[id]');

      // Mid-route catch-all must verify trailing segments
      expect(isolatedMatch('/api/a/b/status', 'GET')?.endpoint).toBe('/api/[...slug]/status');
      expect(isolatedMatch('/api/a/b/wrong', 'GET')).toBeUndefined();
      expect(isolatedMatch('/api/status', 'GET')).toBeUndefined();

      // Mid-route optional catch-all allows 0 or more segments while verifying trailing segments
      expect(isolatedMatch('/api/opt/ping', 'GET')?.endpoint).toBe('/api/opt/[[...slug]]/ping');
      expect(isolatedMatch('/api/opt/x/y/ping', 'GET')?.endpoint).toBe('/api/opt/[[...slug]]/ping');
      expect(isolatedMatch('/api/opt/x/pong', 'GET')).toBeUndefined();
    } finally {
      isolatedDb.close();
    }
  });

  test('createStrataEngine() isolates syncCoordinator and semanticPool from global singletons', async () => {
    const workDir = await makeTempDir('strata-engine-isolation-');
    await writeFile(join(workDir, 'package.json'), JSON.stringify({ name: 'iso-app' }));
    await mkdir(join(workDir, 'src'), { recursive: true });
    const filePath = join(workDir, 'src', 'greeter.ts');
    await writeFile(filePath, 'export function greet(name: string) { return `hi ${name}`; }\n');

    const syncSpy = spyOn(defaultSyncCoordinator, 'ensureSynced');
    const invWsSpy = spyOn(defaultSemanticPool, 'invalidateWorkspace');
    const invFileSpy = spyOn(defaultSemanticPool, 'invalidateFile');

    const engine = createStrataEngine({ root: workDir });
    try {
      await engine.sync({ force: true });
      await engine.mapWorkspace();
      await engine.inspectFile({ path: 'src/greeter.ts', resolveTypes: false });
      await engine.queryGraph({ query: 'callHierarchy', target: { file: 'src/greeter.ts', symbol: 'greet' } });
      await engine.readSlice({ path: 'src/greeter.ts', symbol: 'greet' });
      await engine.searchCode({ query: 'greet', kind: 'symbol' });

      expect(syncSpy).not.toHaveBeenCalled();
      expect(invWsSpy).not.toHaveBeenCalled();
      expect(invFileSpy).not.toHaveBeenCalled();
    } finally {
      engine.dispose();
      syncSpy.mockRestore();
      invWsSpy.mockRestore();
      invFileSpy.mockRestore();
    }
  });

  test('isFastReadOnlyJob classifies mutating map_workspace calls as non-fast', () => {
    expect(isFastReadOnlyJob('map_workspace', {})).toBe(true);
    expect(isFastReadOnlyJob('map_workspace', { view: 'health', snapshot: 'diff' })).toBe(true);
    expect(isFastReadOnlyJob('map_workspace', { force_sync: true })).toBe(false);
    expect(isFastReadOnlyJob('map_workspace', { view: 'health', snapshot: 'save' })).toBe(false);
    expect(isFastReadOnlyJob('map_workspace', { view: 'health', snapshot: 'clear' })).toBe(false);
  });

  test('WorkspaceSyncCoordinator uses watcher fast-path when dbFilename is explicitly graph.db', async () => {
    const workDir = await makeTempDir('strata-watcher-default-db-');
    await writeFile(join(workDir, 'package.json'), JSON.stringify({ name: 'watch-db-app' }));
    await mkdir(join(workDir, 'src'), { recursive: true });
    await writeFile(join(workDir, 'src', 'index.ts'), 'export const value = 1;\n');

    const coordinator = new WorkspaceSyncCoordinator(new SemanticProjectPool());
    try {
      const watching = coordinator.startWatching(workDir);
      if (!watching) return;

      await coordinator.ensureSynced(workDir, { dbFilename: 'graph.db' });
      const second = await coordinator.ensureSynced(workDir, { dbFilename: 'graph.db' });
      expect(second.mode).toBe('watcher-clean');
    } finally {
      coordinator.closeAll();
    }
  });
});
