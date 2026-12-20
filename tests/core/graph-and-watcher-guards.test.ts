import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  clearLastKnownProjectRoot,
  canonicalizePath,
} from '../../src/engine/path-resolver';
import {
  defaultSemanticPool,
  defaultWarmDbPool,
  inspectFile,
  mapWorkspace,
  queryGraph,
} from '../../src/engine/v2';
import { createMcpServer } from '../../src/mcp';
import { V2_TOOL_CATALOG } from '../../src/tools/v2/catalog';
import { formatGraphQueryText, formatWorkspaceMapText } from '../../src/tools/v2/formatter';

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
  clearLastKnownProjectRoot();
  defaultSemanticPool.disposeAll();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    defaultWarmDbPool.close(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Audit Roadmap Remediations (Slices 1-5)', () => {
  test('Slice 1: isolates root state across MCP server instances, disambiguates multi-root, and rejects directory inspect_file', async () => {
    const repoA = createTempWorkspace('strata-s1-repo-a-');
    const repoB = createTempWorkspace('strata-s1-repo-b-');

    writeFile(repoA, 'package.json', JSON.stringify({ name: 'repo-a', dependencies: { vue: '^3.5.0' } }));
    writeFile(repoA, 'src/OnlyInA.vue', '<template><div>A</div></template>\n');

    writeFile(repoB, 'package.json', JSON.stringify({ name: 'repo-b', dependencies: { vue: '^3.5.0' } }));
    const fileB = writeFile(repoB, 'src/OnlyInB.vue', '<template><div>B</div></template>\n');

    const originalCwd = process.cwd();
    const server1 = createMcpServer();
    const client1 = new Client({ name: 's1-client-1', version: '1.0.0' });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();

    const server2 = createMcpServer();
    const client2 = new Client({ name: 's1-client-2', version: '1.0.0' });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();

    try {
      await server1.connect(st1);
      await client1.connect(ct1);
      await server2.connect(st2);
      await client2.connect(ct2);

      // 1. Server 1 indexes repoA
      const resA = await client1.callTool({
        name: 'map_workspace',
        arguments: { workspace_path: repoA, view: 'overview' },
      });
      expect(resA.isError).toBeFalsy();
      expect((resA.content as Array<{ text: string }>)[0]!.text).toContain(canonicalizePath(repoA));

      // 2. Server 2 (no roots, cwd=$HOME) must NOT leak repoA from Server 1
      process.chdir(homedir());
      const res2 = await client2.callTool({
        name: 'map_workspace',
        arguments: { view: 'overview' },
      });
      expect(res2.isError).toBe(true);
      expect((res2.structuredContent as { error?: { code?: string } })?.error?.code).toBe(
        'WORKSPACE_ROOT_REQUIRED'
      );

      // 3. Passing an absolute file path without root resolves its enclosing project even on Server 2
      const absInspect = await client2.callTool({
        name: 'inspect_file',
        arguments: { file_path: fileB, resolve_types: false },
      });
      expect(absInspect.isError).toBeFalsy();
      expect((absInspect.content as Array<{ text: string }>)[0]!.text).toContain(canonicalizePath(fileB));

      // 4. Directory or empty path in inspect_file returns VALIDATION_ERROR (not misleading NOT_FOUND)
      const dirInspect = await client1.callTool({
        name: 'inspect_file',
        arguments: { workspace_path: repoA, file_path: '.' },
      });
      expect(dirInspect.isError).toBe(true);
      expect((dirInspect.structuredContent as { error?: { code?: string } })?.error?.code).toBe(
        'VALIDATION_ERROR'
      );

      const emptyInspect = await client1.callTool({
        name: 'inspect_file',
        arguments: { workspace_path: repoA, file_path: '' },
      });
      expect(emptyInspect.isError).toBe(true);
      expect((emptyInspect.structuredContent as { error?: { code?: string } })?.error?.code).toBe(
        'VALIDATION_ERROR'
      );
    } finally {
      process.chdir(originalCwd);
      await client1.close();
      await server1.close();
      await client2.close();
      await server2.close();
    }

    // 5. Multi-root MCP client: ambiguous map_workspace rejects, unique file path disambiguates
    const serverMulti = createMcpServer();
    const clientMulti = new Client(
      { name: 's1-multi', version: '1.0.0' },
      { capabilities: { roots: { listChanged: true } } }
    );
    clientMulti.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [
        { uri: pathToFileURL(repoA).href, name: 'repoA' },
        { uri: pathToFileURL(repoB).href, name: 'repoB' },
      ],
    }));
    const [ctM, stM] = InMemoryTransport.createLinkedPair();

    try {
      await serverMulti.connect(stM);
      await clientMulti.connect(ctM);

      const ambig = await clientMulti.callTool({
        name: 'map_workspace',
        arguments: { view: 'overview' },
      });
      expect(ambig.isError).toBe(true);
      expect((ambig.structuredContent as { error?: { code?: string } })?.error?.code).toBe(
        'WORKSPACE_ROOT_REQUIRED'
      );

      const disambig = await clientMulti.callTool({
        name: 'inspect_file',
        arguments: { file_path: 'src/OnlyInB.vue', resolve_types: false },
      });
      expect(disambig.isError).toBeFalsy();
      expect((disambig.content as Array<{ text: string }>)[0]!.text).toContain('OnlyInB.vue');
    } finally {
      await clientMulti.close();
      await serverMulti.close();
    }
  });

  test('Slice 2: excludes JS built-in constructors from renders and omits .nuxt/ generated refs by default', async () => {
    const root = createTempWorkspace('strata-s2-builtins-nuxt-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'nuxt-clean-app', dependencies: { nuxt: '^3.14.0', vue: '^3.5.0' } })
    );
    writeFile(root, 'nuxt.config.ts', 'export default defineNuxtConfig({});\n');
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          paths: { '~/*': ['./app/*'], '@/*': ['./app/*'] },
        },
      })
    );
    writeFile(
      root,
      'app/components/RealChild.vue',
      '<template><span>child</span></template>\n'
    );
    writeFile(
      root,
      'app/composables/useToast.ts',
      'export function useToast() {\n  return { show(msg: string) { return msg; } };\n}\n'
    );
    writeFile(
      root,
      '.nuxt/imports.d.ts',
      "export { useToast } from '../app/composables/useToast';\n"
    );
    const dashFile = writeFile(
      root,
      'app/pages/dashboard.vue',
      `<script setup lang="ts">
import RealChild from '~/components/RealChild.vue';
defineProps({
  stats: { type: Object, required: true },
  total: Number,
  items: Array,
  onSave: Function,
  active: Boolean,
  title: String,
});
const meta = { validator: RegExp, createdAt: Date, payload: Object };
const toast = useToast();
void meta;
void toast;
</script>
<template>
  <div><RealChild /></div>
</template>
`
    );

    const inspected = await inspectFile({
      workspaceRoot: root,
      path: dashFile,
      sections: ['contract'],
    });
    const rendered = inspected.data.contract?.renderedComponents ?? [];
    expect(rendered).toEqual(['RealChild']);
    for (const builtin of ['Object', 'Number', 'Array', 'Function', 'Boolean', 'String', 'RegExp', 'Date']) {
      expect(rendered).not.toContain(builtin);
    }

    // Default excludeGenerated=true hides .nuxt/imports.d.ts and emits summary diagnostic
    const refsDefault = await queryGraph({
      workspaceRoot: root,
      query: 'references',
      target: { file: 'app/composables/useToast.ts', symbol: 'useToast' },
    });
    const defaultPaths = refsDefault.data.items?.map((i) => i.relPath) ?? [];
    expect(defaultPaths.some((p) => p.includes('.nuxt'))).toBe(false);
    expect(defaultPaths.some((p) => p.includes('dashboard.vue'))).toBe(true);
    expect(refsDefault.diagnostics.some((d) => d.code === 'GENERATED_REFS_OMITTED')).toBe(true);

    // Explicit excludeGenerated=false preserves generated hits
    const refsWithGen = await queryGraph({
      workspaceRoot: root,
      query: 'references',
      target: { file: 'app/composables/useToast.ts', symbol: 'useToast' },
      excludeGenerated: false,
    });
    const allPaths = refsWithGen.data.items?.map((i) => i.filePath) ?? [];
    expect(allPaths.some((p) => p.includes('.nuxt'))).toBe(true);
  });

  test('Slice 3: separates component_tree(both) ancestors from descendants and excludes Vite/Laravel entrypoints from orphans', async () => {
    const root = createTempWorkspace('strata-s3-tree-orphans-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'laravel-inertia-app', dependencies: { vue: '^3.5.0', '@inertiajs/vue3': '^2.0.0' } })
    );
    writeFile(
      root,
      'vite.config.js',
      `import { defineConfig } from 'vite';
import laravel from 'laravel-vite-plugin';
export default defineConfig({
  plugins: [laravel({ input: ['resources/css/app.css', 'resources/js/app.js'] })],
});
`
    );
    writeFile(root, 'resources/js/app.js', "import { createInertiaApp } from '@inertiajs/vue3';\nvoid createInertiaApp;\n");
    writeFile(root, 'resources/js/unused-dead.js', 'export function deadHelper() { return 42; }\n');
    writeFile(
      root,
      'resources/js/Layouts/AuthenticatedLayout.vue',
      '<template><div class="layout"><slot /></div></template>\n'
    );
    writeFile(
      root,
      'resources/js/Components/ServiceBadge.vue',
      '<template><span>Badge</span></template>\n'
    );
    writeFile(
      root,
      'resources/js/Components/ServiceCard.vue',
      `<script setup>
import ServiceBadge from './ServiceBadge.vue';
</script>
<template><div><ServiceBadge /></div></template>
`
    );
    writeFile(
      root,
      'resources/js/Pages/Services/Index.vue',
      `<script setup>
import AuthenticatedLayout from '../../Layouts/AuthenticatedLayout.vue';
import ServiceCard from '../../Components/ServiceCard.vue';
</script>
<template><AuthenticatedLayout><ServiceCard /></AuthenticatedLayout></template>
`
    );
    for (const sibling of ['Keuangan', 'Vendors', 'RakitPc', 'StockOpname']) {
      writeFile(
        root,
        `resources/js/Pages/${sibling}/Index.vue`,
        `<script setup>
import AuthenticatedLayout from '../../Layouts/AuthenticatedLayout.vue';
</script>
<template><AuthenticatedLayout><div>${sibling}</div></AuthenticatedLayout></template>
`
      );
    }

    // 1. Page wrapped in shared AuthenticatedLayout: walking down into AuthenticatedLayout must NOT fan-out up into sibling pages
    const pageBothTree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'both',
      target: { file: 'resources/js/Pages/Services/Index.vue' },
    });

    expect(pageBothTree.diagnostics.some((d) => d.code === 'COMPONENT_TREE_TRUNCATED')).toBe(false);
    const pageTree = pageBothTree.data.tree!;
    expect(pageTree.children.map((c) => c.relPath).sort()).toEqual([
      'resources/js/Components/ServiceCard.vue',
      'resources/js/Layouts/AuthenticatedLayout.vue',
    ]);
    expect(pageTree.ancestors).toEqual([]);
    const serialized = JSON.stringify(pageTree);
    expect(serialized).not.toContain('Keuangan');
    expect(serialized).not.toContain('Vendors');
    expect(serialized).not.toContain('RakitPc');

    // 2. Child component ServiceCard with direction='both': ancestors contains Services/Index.vue (without re-expanding down to AuthenticatedLayout) & children contains ServiceBadge.vue
    const cardBothTree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'both',
      target: { file: 'resources/js/Components/ServiceCard.vue' },
    });
    const cardTree = cardBothTree.data.tree!;
    expect(cardTree.children.map((c) => c.relPath)).toEqual(['resources/js/Components/ServiceBadge.vue']);
    expect(cardTree.ancestors?.map((a) => a.relPath)).toEqual(['resources/js/Pages/Services/Index.vue']);
    expect(JSON.stringify(cardTree.ancestors)).not.toContain('AuthenticatedLayout');

    const treeText = formatGraphQueryText(cardBothTree);
    expect(treeText).toContain('ANCESTORS (up):');
    expect(treeText).toContain('Services/Index.vue');
    expect(treeText).toContain('ServiceBadge.vue');

    // scope.excludePaths filters layout hubs if desired
    const excludedTree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'both',
      target: { file: 'resources/js/Pages/Services/Index.vue' },
      scope: { excludePaths: ['Layouts/'] },
    });
    expect(excludedTree.data.tree?.children.map((c) => c.relPath)).toEqual([
      'resources/js/Components/ServiceCard.vue',
    ]);

    // Vite entrypoint resources/js/app.js must NOT be flagged as orphan
    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const orphanRels = health.data.health?.orphanFiles?.map((o) => o.relPath) ?? [];
    expect(orphanRels).not.toContain('resources/js/app.js');
    expect(orphanRels).toContain('resources/js/unused-dead.js');
  });

  test('Slice 4: enables Inertia router detection and extracts Inertia router/useForm/Link + Ziggy route() flows', async () => {
    const inertiaFixture = resolve(import.meta.dir, '../mock-projects/inertia-app');
    const overview = await mapWorkspace({ workspaceRoot: inertiaFixture, view: 'overview' });
    expect(overview.data.packages?.[0]?.router).toBe('inertia');
    expect(overview.data.totals?.routes).toBe(3);

    const routes = await mapWorkspace({ workspaceRoot: inertiaFixture, view: 'routes' });
    expect(routes.data.routes?.map((r) => r.urlPath).sort()).toEqual([
      '/auth/login',
      '/dashboard',
      '/products/[id]',
    ]);

    // Also test Inertia navigation & Ziggy flows
    const root = createTempWorkspace('strata-s4-inertia-flows-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'inertia-flows', dependencies: { vue: '^3.5.0', '@inertiajs/vue3': '^2.0.0' } })
    );
    writeFile(
      root,
      'resources/js/Pages/Services/Index.vue',
      `<script setup>
import { Link, router, useForm } from '@inertiajs/vue3';
const form = useForm({ name: '' });
function filterServices() {
  router.get(route('services.index'), { q: 'lcd' }, { only: ['services', 'filters'], preserveState: true });
}
function refreshStats() {
  router.reload({ only: ['stats'] });
}
function createService() {
  form.post(route('services.store'));
}
</script>
<template>
  <div>
    <Link :href="route('services.show', 1)" method="get">View</Link>
    <button @click="filterServices">Filter</button>
    <button @click="refreshStats">Refresh</button>
    <button @click="createService">Save</button>
  </div>
</template>
`
    );

    const flows = await mapWorkspace({ workspaceRoot: root, view: 'flows' });
    const items = flows.data.flows ?? [];
    expect(items.some((f) => f.client === 'inertia:router' && f.method === 'GET' && f.url.includes("route('services.index')") && f.url.includes('[only:services,filters]'))).toBe(true);
    expect(items.some((f) => f.client === 'inertia:router' && f.method === 'RELOAD' && f.url.includes('[only:stats]'))).toBe(true);
    expect(items.some((f) => f.client === 'inertia:useForm' && f.method === 'POST' && f.url === "route('services.store')")).toBe(true);
    expect(items.some((f) => f.client === 'inertia:Link' && f.method === 'GET' && f.url === "route('services.show')")).toBe(true);
  });

  test('Slice 5: adds health packageSummary, categories/pathPrefix filters, single-helper duplicates, and syncs catalog', async () => {
    const mapSpec = V2_TOOL_CATALOG.find((t) => t.name === 'map_workspace');
    const props = (mapSpec?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties;
    expect(props?.categories).toBeDefined();
    expect(props?.exclude_glob?.description).toContain('flows');
    expect(props?.path_prefix?.description).toContain('flows');

    const root = createTempWorkspace('strata-s5-health-ergo-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'mono-health', private: true, workspaces: ['apps/*'] })
    );
    writeFile(root, 'apps/a/package.json', JSON.stringify({ name: '@m/a', dependencies: { vue: '^3.5.0' } }));
    writeFile(root, 'apps/b/package.json', JSON.stringify({ name: '@m/b', dependencies: { vue: '^3.5.0' } }));

    // Package A: identical 1-function non-UI helper across two pages + dead component
    const sharedHelper = `function parseBrowserName(userAgent: string): string {
  const ua = userAgent.toLowerCase();
  if (ua.includes('edg/')) return 'Edge';
  if (ua.includes('chrome/') && !ua.includes('chromium')) return 'Chrome';
  if (ua.includes('firefox/')) return 'Firefox';
  if (ua.includes('safari/') && !ua.includes('chrome')) return 'Safari';
  return 'Unknown';
}`;
    writeFile(
      root,
      'apps/a/src/pages/ActivityLog/Index.vue',
      `<script setup lang="ts">\n${sharedHelper}\nvoid parseBrowserName;\n</script>\n<template><div>A1</div></template>\n`
    );
    writeFile(
      root,
      'apps/a/src/pages/AuditLog/Index.vue',
      `<script setup lang="ts">\n${sharedHelper}\nvoid parseBrowserName;\n</script>\n<template><div>A2</div></template>\n`
    );
    writeFile(root, 'apps/a/src/components/UnusedA.vue', '<template><div>UnusedA</div></template>\n');
    writeFile(root, 'apps/b/src/components/UnusedB.vue', '<template><div>UnusedB</div></template>\n');

    const fullHealth = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    expect(fullHealth.data.health?.packageSummary?.map((p) => p.packageKey).sort()).toEqual([
      'apps/a',
      'apps/b',
    ]);
    const healthText = formatWorkspaceMapText(fullHealth);
    expect(healthText).toContain('HEALTH SUMMARY BY PACKAGE');

    // Single substantial duplicated helper must be flagged
    const dups = fullHealth.data.health?.duplicateCandidates ?? [];
    expect(
      dups.some(
        (d) =>
          d.sharedSymbols.includes('parseBrowserName') &&
          d.verifiedSimilarSymbols.includes('parseBrowserName') &&
          d.confidence === 'high'
      )
    ).toBe(true);

    // Filter by categories=['duplicateCandidates'] skips unusedComponents
    const onlyDups = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      categories: ['duplicateCandidates'],
    });
    expect(onlyDups.data.health?.unusedComponents).toEqual([]);
    expect(onlyDups.data.health?.duplicateCandidates?.length).toBeGreaterThanOrEqual(1);

    // Filter by pathPrefix scopes health candidates
    const scopedHealth = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      pathPrefix: 'src/components/',
    });
    expect(scopedHealth.data.health?.duplicateCandidates).toEqual([]);
    expect(scopedHealth.data.health?.unusedComponents.map((u) => u.name).sort()).toEqual([
      'UnusedA',
      'UnusedB',
    ]);

    // Invalid category fails explicitly
    await expect(
      mapWorkspace({
        workspaceRoot: root,
        view: 'health',
        categories: ['nonExistentCategory' as any],
      })
    ).rejects.toThrow();
  });
});
