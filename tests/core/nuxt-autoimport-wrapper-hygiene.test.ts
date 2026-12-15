import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapWorkspace } from '../../src/engine/v2/workspace-map-service';
import { parseNuxtComponentsDts, parseNuxtImportsDts } from '../../src/engine/v2/graph-linker';

const tempDirs: string[] = [];

function createTempWorkspace(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Nuxt auto-import resolver, wrapper HTTP flows, and architecture hygiene', () => {
  test('parses .nuxt/components.d.ts and .nuxt/imports.d.ts and eliminates unusedComponents/orphanFiles false positives', async () => {
    const root = createTempWorkspace('strata-nuxt-autoimport-');
    writeFiles(root, {
      'package.json': JSON.stringify({
        name: 'nuxt-autoimport-fixture',
        dependencies: { nuxt: '^3.14.0', vue: '^3.5.0' },
      }),
      'nuxt.config.ts': 'export default defineNuxtConfig({})\n',
      '.nuxt/components.d.ts': [
        "declare module 'vue' {",
        '  export interface GlobalComponents {',
        `    'StorageForm': typeof import("../app/components/storage/CustomForm.vue")['default']`,
        `    'LazyStorageForm': typeof import("../app/components/storage/CustomForm.vue")['default']`,
        '  }',
        '}',
      ].join('\n'),
      '.nuxt/imports.d.ts': [
        'export {}',
        'declare global {',
        `  const formatCurrency: typeof import('../app/utils/format')['formatCurrency']`,
        '}',
      ].join('\n'),
      'app/components/storage/CustomForm.vue': [
        '<script setup lang="ts">',
        'const label = formatCurrency(100)',
        '</script>',
        '<template><form>{{ label }}</form></template>',
      ].join('\n'),
      'app/utils/format.ts': [
        'export function formatCurrency(amount: number): string {',
        '  return `$${amount.toFixed(2)}`',
        '}',
      ].join('\n'),
      'app/pages/index.vue': [
        '<script setup lang="ts">',
        'const total = formatCurrency(42)',
        '</script>',
        '<template><main><StorageForm /><span>{{ total }}</span></main></template>',
      ].join('\n'),
    });

    // Unit-check the .nuxt parsers directly
    const nuxtDir = join(root, '.nuxt');
    const compMap = parseNuxtComponentsDts(
      `'StorageForm': typeof import("../app/components/storage/CustomForm.vue")['default']`,
      nuxtDir
    );
    expect(compMap.get('StorageForm')).toEndWith('/app/components/storage/CustomForm.vue');

    const impMap = parseNuxtImportsDts(
      `const formatCurrency: typeof import('../app/utils/format')['formatCurrency']`,
      nuxtDir
    );
    expect(impMap.get('formatCurrency')?.exportedName).toBe('formatCurrency');

    // Integration-check mapWorkspace(view="health")
    const health = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      categories: ['unusedComponents', 'orphanFiles'],
      forceSync: true,
    });

    const unusedPaths = (health.data.health?.unusedComponents ?? []).map((c) => c.relPath);
    const orphanPaths = (health.data.health?.orphanFiles ?? []).map((o) => o.relPath);

    expect(unusedPaths).not.toContain('app/components/storage/CustomForm.vue');
    expect(orphanPaths).not.toContain('app/components/storage/CustomForm.vue');
    expect(orphanPaths).not.toContain('app/utils/format.ts');
  });

  test('traces 1-hop and 2-hop HTTP wrapper functions without false positives on non-HTTP helpers', async () => {
    const root = createTempWorkspace('strata-wrapper-http-');
    writeFiles(root, {
      'package.json': JSON.stringify({
        name: 'nuxt-wrapper-http-fixture',
        dependencies: { nuxt: '^3.14.0', vue: '^3.5.0' },
      }),
      'nuxt.config.ts': 'export default defineNuxtConfig({})\n',
      'server/api/sales.post.ts': 'export default defineEventHandler(() => ({ ok: true }))\n',
      'server/api/orders.get.ts': 'export default defineEventHandler(() => ([]))\n',
      'utils/api.ts': [
        'export function apiRequest<T>(path: string, opts?: Record<string, unknown>) {',
        '  return $fetch<T>(path, opts)',
        '}',
      ].join('\n'),
      'utils/orderApi.ts': [
        "import { apiRequest } from './api'",
        'export function orderApi<T>(path: string, opts?: Record<string, unknown>) {',
        '  return apiRequest<T>(path, opts)',
        '}',
      ].join('\n'),
      'utils/nav.ts': [
        'export function goTo(path: string): string {',
        '  return path',
        '}',
      ].join('\n'),
      'composables/useOrders.ts': [
        "import { apiRequest } from '../utils/api'",
        "import { goTo } from '../utils/nav'",
        'export function createOrder() {',
        "  goTo('/dashboard')",
        "  return apiRequest('/api/sales', { method: 'POST' })",
        '}',
      ].join('\n'),
      'pages/orders.vue': [
        '<script setup lang="ts">',
        "import { orderApi } from '../utils/orderApi'",
        "const list = () => orderApi('/api/orders')",
        '</script>',
        '<template><div /></template>',
      ].join('\n'),
    });

    const flowsRes = await mapWorkspace({ workspaceRoot: root, view: 'flows', forceSync: true });
    const flows = flowsRes.data.flows ?? [];

    // 1-hop wrapper flow
    const oneHop = flows.find(
      (f) => f.relPath === 'composables/useOrders.ts' && f.url === '/api/sales' && f.method === 'POST'
    );
    expect(oneHop).toBeDefined();
    expect(oneHop?.client).toBe('apiRequest -> $fetch');
    expect(oneHop?.backendTargetHint?.relPath).toBe('server/api/sales.post.ts');

    // 2-hop wrapper flow
    const twoHop = flows.find(
      (f) => f.relPath === 'pages/orders.vue' && f.url === '/api/orders' && f.method === 'GET'
    );
    expect(twoHop).toBeDefined();
    expect(twoHop?.client).toBe('orderApi -> $fetch');
    expect(twoHop?.backendTargetHint?.relPath).toBe('server/api/orders.get.ts');

    // Non-HTTP helper must NOT produce a flow
    const falsePositive = flows.find((f) => f.url === '/dashboard');
    expect(falsePositive).toBeUndefined();
  });

  test('reports untypedVueScripts and directStorageAccess in view="health"', async () => {
    const root = createTempWorkspace('strata-hygiene-');
    writeFiles(root, {
      'package.json': JSON.stringify({
        name: 'hygiene-fixture',
        dependencies: { vue: '^3.5.0' },
      }),
      'src/components/UntypedCard.vue': [
        '<script setup>',
        "const token = localStorage.getItem('auth_token')",
        '</script>',
        '<template><div>{{ token }}</div></template>',
      ].join('\n'),
      'src/components/TypedCard.vue': [
        '<script setup lang="ts">',
        '// localStorage.getItem("commented")',
        'const count: number = 1',
        '</script>',
        '<template><div>{{ count }}</div></template>',
      ].join('\n'),
      'src/repositories/authRepo.ts': [
        'export function readToken() {',
        "  return localStorage.getItem('auth_token')",
        '}',
      ].join('\n'),
      'src/stores/session.ts': [
        'export function saveSession(v: string) {',
        "  sessionStorage.setItem('sid', v)",
        '}',
      ].join('\n'),
      'src/pages/Home.vue': [
        '<script setup lang="ts">',
        "sessionStorage.setItem('visited', '1')",
        '</script>',
        '<template><div /></template>',
      ].join('\n'),
    });

    const health = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      categories: ['untypedVueScripts', 'directStorageAccess'],
      forceSync: true,
    });

    const untyped = health.data.health?.untypedVueScripts ?? [];
    expect(untyped.map((u) => u.relPath)).toEqual(['src/components/UntypedCard.vue']);
    expect(untyped[0]?.line).toBe(1);

    const storage = health.data.health?.directStorageAccess ?? [];
    expect(storage.map((s) => `${s.relPath}:${s.storageKind}`)).toEqual([
      'src/components/UntypedCard.vue:localStorage',
      'src/pages/Home.vue:sessionStorage',
    ]);
  });
});
