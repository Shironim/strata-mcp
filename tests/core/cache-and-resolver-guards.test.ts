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
} from '../../src/engine/v2';
import { normalizeHttpUrl } from '../../src/engine/v2/http-boundaries';
import { createMcpServer } from '../../src/mcp';
import { fitEnvelopeResponseToBudget, formatWorkspaceMapText } from '../../src/tools/v2/formatter';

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

describe('Audit v0.13.0 Remediations (P0.1, P1.3, P2.4, R1, R2)', () => {
  test('P0.1: read_slice supports format="json" alongside default "text" and preserves STALE_SOURCE error mapping', async () => {
    const root = createTempWorkspace('strata-p01-read-slice-');
    writeFile(root, 'package.json', JSON.stringify({ name: 'p01-app', dependencies: { vue: '^3.5.0' } }));
    const targetPath = writeFile(
      root,
      'src/math.ts',
      [
        'export function add(a: number, b: number): number {',
        '  return a + b;',
        '}',
        '',
        'export function multiply(a: number, b: number): number {',
        '  return a * b;',
        '}',
      ].join('\n')
    );

    const server = createMcpServer();
    const client = new Client({ name: 'p01-test-client', version: '0.13.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      // 1. Default format stays compact markdown text
      const defaultRes = await client.callTool({
        name: 'read_slice',
        arguments: { workspace_path: root, file_path: 'src/math.ts', symbol: 'add' },
      });
      expect(defaultRes.isError).toBeFalsy();
      const defaultText = (defaultRes.content as Array<{ text: string }>)[0]!.text;
      expect(defaultText).toContain('SLICE:');
      expect(defaultText).toContain('return a + b;');

      // 2. format="json" returns full QueryEnvelope<SourceSliceData>
      const jsonRes = await client.callTool({
        name: 'read_slice',
        arguments: { workspace_path: root, file_path: 'src/math.ts', symbol: 'multiply', format: 'json' },
      });
      expect(jsonRes.isError).toBeFalsy();
      const envelope = JSON.parse((jsonRes.content as Array<{ text: string }>)[0]!.text) as {
        schemaVersion: string;
        verification: string;
        data: {
          filePath: string;
          startLine: number;
          endLine: number;
          totalLines: number;
          truncated: boolean;
          sourceRef: string;
          content: string;
        };
        omissions: unknown[];
        diagnostics: unknown[];
      };
      expect(envelope.schemaVersion).toBeTruthy();
      expect(envelope.verification).toBe('graph');
      expect(envelope.data.filePath).toBe(targetPath);
      expect(envelope.data.startLine).toBeGreaterThanOrEqual(1);
      expect(envelope.data.endLine).toBeGreaterThanOrEqual(envelope.data.startLine);
      expect(envelope.data.totalLines).toBe(7);
      expect(envelope.data.truncated).toBe(false);
      expect(envelope.data.sourceRef).toStartWith('ref:');
      expect(envelope.data.content).toContain('return a * b;');

      // 3. Modify file on disk -> stale sourceRef triggers STALE_SOURCE structured error
      writeFile(
        root,
        'src/math.ts',
        [
          'export function add(a: number, b: number): number {',
          '  return a + b + 1;',
          '}',
          '',
          'export function multiply(a: number, b: number): number {',
          '  return a * b * 2;',
          '}',
        ].join('\n')
      );
      const staleRes = await client.callTool({
        name: 'read_slice',
        arguments: { workspace_path: root, source_ref: envelope.data.sourceRef, format: 'json' },
      });
      expect(staleRes.isError).toBe(true);
      expect((staleRes.structuredContent as { error?: { code?: string } })?.error?.code).toBe(
        'STALE_SOURCE'
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('P1.3: duplicateCandidates excludes adapter/service classes with overlapping method names but 0 body similarity and 0 shared renders', async () => {
    const root = createTempWorkspace('strata-p13-dups-');
    writeFile(root, 'package.json', JSON.stringify({ name: 'p13-app' }));
    writeFile(
      root,
      'src/adapters/StrataAdapter.ts',
      `export class StrataAdapter {
  async getOverview(root: string) {
    const res = await fetch('/api/strata/overview?root=' + encodeURIComponent(root));
    return res.json();
  }
  async inspectFile(filePath: string) {
    return { kind: 'strata', filePath, sections: ['outline', 'contract'] };
  }
}
`
    );
    writeFile(
      root,
      'src/adapters/SeptumAdapter.ts',
      `export class SeptumAdapter {
  async getOverview(domain: string) {
    return { domains: [domain], boundaryStatus: 'clean', rulesChecked: 42 };
  }
  async inspectFile(targetModule: string) {
    const parts = targetModule.split('/');
    return { slice: parts[0], symbolCount: parts.length * 3, verified: true };
  }
}
`
    );
    // Genuine body duplicate to ensure real duplicates are still detected
    writeFile(
      root,
      'src/utils/invoiceA.ts',
      `export function calculateLedgerBalance(entries: Array<{ debit: number; credit: number; fee: number }>) {
  let running = 0;
  for (const item of entries) {
    running += item.credit - item.debit - item.fee;
  }
  return Math.round(running * 100) / 100;
}
export function formatLedgerSummary(entries: Array<{ debit: number; credit: number; fee: number }>) {
  const total = calculateLedgerBalance(entries);
  return total >= 0 ? '+' + total.toFixed(2) : total.toFixed(2);
}
`
    );
    writeFile(
      root,
      'src/utils/invoiceB.ts',
      `export function calculateLedgerBalance(entries: Array<{ debit: number; credit: number; fee: number }>) {
  let running = 0;
  for (const item of entries) {
    running += item.credit - item.debit - item.fee;
  }
  return Math.round(running * 100) / 100;
}
export function formatLedgerSummary(entries: Array<{ debit: number; credit: number; fee: number }>) {
  const total = calculateLedgerBalance(entries);
  return total >= 0 ? '+' + total.toFixed(2) : total.toFixed(2);
}
`
    );

    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const dups = health.data.health?.duplicateCandidates ?? [];

    expect(
      dups.some(
        (d) =>
          d.relPaths.some((p) => p.endsWith('StrataAdapter.ts')) &&
          d.relPaths.some((p) => p.endsWith('SeptumAdapter.ts'))
      )
    ).toBe(false);

    const realDup = dups.find(
      (d) =>
        d.relPaths.some((p) => p.endsWith('invoiceA.ts')) &&
        d.relPaths.some((p) => p.endsWith('invoiceB.ts'))
    );
    expect(realDup).toBeDefined();
    expect(realDup!.confidence).toBe('high');
    expect(realDup!.verifiedSimilarSymbols.length).toBeGreaterThan(0);
  });

  test('P2.4: component_tree sets explicit nodeKind ("component" | "file" | "route")', async () => {
    const root = createTempWorkspace('strata-p24-nodekind-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'p24-react-app', dependencies: { react: '^18.3.0' } })
    );
    writeFile(
      root,
      'src/components/Badge.tsx',
      `export function Badge({ label }: { label: string }) {\n  return <span>{label}</span>;\n}\n`
    );
    writeFile(
      root,
      'src/App.tsx',
      `import { Badge } from './components/Badge';\nexport function App() {\n  return <main><Badge label="ok" /></main>;\n}\n`
    );
    writeFile(
      root,
      'src/main.tsx',
      `import { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);\n`
    );

    const upTree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'up',
      target: { file: 'src/App.tsx' },
    });

    const appNode = upTree.data.tree!;
    expect(appNode.nodeKind).toBe('component');
    expect(appNode.symbolId).toBeTruthy();

    const mainNode = appNode.children.find((c) => c.relPath === 'src/main.tsx');
    expect(mainNode).toBeDefined();
    expect(mainNode!.nodeKind).toBe('file');
    expect(mainNode!.symbolId).toBeUndefined();
    expect(mainNode!.isPage).toBe(false);

    // Also verify 'route' nodeKind on a Next.js page file without a component symbol
    const nextRoot = createTempWorkspace('strata-p24-next-route-');
    writeFile(
      nextRoot,
      'package.json',
      JSON.stringify({ name: 'p24-next-app', dependencies: { next: '^15.0.0', react: '^19.0.0' } })
    );
    writeFile(
      nextRoot,
      'src/components/AppChip.tsx',
      `export function AppChip({ label }: { label?: string }) {\n  return <span>{label ?? 'chip'}</span>;\n}\n`
    );
    writeFile(
      nextRoot,
      'src/app/page.tsx',
      `import { AppChip } from '../components/AppChip';\nexport function renderPage() { return <div><AppChip /></div>; }\n`
    );

    const nextUp = await queryGraph({
      workspaceRoot: nextRoot,
      query: 'componentTree',
      direction: 'up',
      target: { file: 'src/components/AppChip.tsx' },
    });
    const pageNode = nextUp.data.tree!.children.find((c) => c.relPath === 'src/app/page.tsx');
    expect(pageNode).toBeDefined();
    expect(pageNode!.isPage).toBe(true);
    expect(pageNode!.nodeKind).toBe('route');
  });

  test('R1: map_workspace(view="flows") aggregates workspace outboundHttp with backendTargetHint, filters, and pagination', async () => {
    // 1. Empty workspace edge case
    const emptyRoot = createTempWorkspace('strata-r1-empty-');
    writeFile(emptyRoot, 'package.json', JSON.stringify({ name: 'r1-empty' }));
    writeFile(emptyRoot, 'src/index.ts', 'export const ok = true;\n');
    const emptyFlows = await mapWorkspace({ workspaceRoot: emptyRoot, view: 'flows' });
    expect(emptyFlows.data.view).toBe('flows');
    expect(emptyFlows.data.flows).toEqual([]);

    // 2. Fullstack Nuxt workspace with matching & non-matching routes
    const root = createTempWorkspace('strata-r1-flows-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'r1-nuxt-app', dependencies: { nuxt: '^3.14.0', vue: '^3.5.0' } })
    );
    writeFile(
      root,
      'server/api/orders/[id].post.ts',
      `export default defineEventHandler(() => ({ ok: true }));\n`
    );
    writeFile(
      root,
      'server/api/users.get.ts',
      `export default defineEventHandler(() => []);\n`
    );
    writeFile(
      root,
      'composables/useOrdersApi.ts',
      `export async function submitOrder(orderId: string) {
  return await $fetch(\`/api/orders/\${orderId}\`, { method: 'POST' });
}
export async function loadUsers() {
  return await fetch('/api/users');
}
`
    );
    writeFile(
      root,
      'services/externalHealth.ts',
      `export async function checkExternal() {
  return await fetch('https://status.example.com/ping');
}
`
    );

    const allFlowsEnv = await mapWorkspace({ workspaceRoot: root, view: 'flows' });
    const flows = allFlowsEnv.data.flows ?? [];
    expect(flows.length).toBe(3);

    const postOrder = flows.find((f) => f.method === 'POST' && f.url === '/api/orders/:orderId');
    expect(postOrder).toBeDefined();
    expect(postOrder!.sourceSymbol).toBe('submitOrder');
    expect(postOrder!.sourceRef).toStartWith('ref:');
    expect(postOrder!.backendTargetHint?.endpoint).toBe('/api/orders/[id]');
    expect(postOrder!.backendTargetHint?.relPath).toBe('server/api/orders/[id].post.ts');

    const getUsers = flows.find((f) => f.method === 'GET' && f.url === '/api/users');
    expect(getUsers).toBeDefined();
    expect(getUsers!.backendTargetHint?.relPath).toBe('server/api/users.get.ts');

    const externalFlow = flows.find((f) => f.url.startsWith('https://'));
    expect(externalFlow).toBeDefined();
    expect(externalFlow!.backendTargetHint).toBeUndefined();

    // pathPrefix + excludeGlob filtering
    const filteredEnv = await mapWorkspace({
      workspaceRoot: root,
      view: 'flows',
      pathPrefix: 'composables/',
    });
    expect(filteredEnv.data.flows?.length).toBe(2);

    const excludedEnv = await mapWorkspace({
      workspaceRoot: root,
      view: 'flows',
      excludeGlob: 'services/**',
    });
    expect(excludedEnv.data.flows?.length).toBe(2);

    // Pagination
    const page1 = await mapWorkspace({ workspaceRoot: root, view: 'flows', limit: 2 });
    expect(page1.data.flows?.length).toBe(2);
    expect(page1.pagination?.hasMore).toBe(true);
    const page2 = await mapWorkspace({
      workspaceRoot: root,
      view: 'flows',
      limit: 2,
      cursor: page1.pagination?.nextCursor ?? undefined,
    });
    expect(page2.data.flows?.length).toBe(1);
    expect(page2.pagination?.hasMore).toBe(false);

    // Text formatter output
    const text = formatWorkspaceMapText(allFlowsEnv);
    expect(text).toContain('FLOWS (3):');
    expect(text).toContain('server/api/orders/[id].post.ts');
  });

  test('R2: health stateCouplingHotspots detects multi-writer shared state, ignores read-only stores, and supports snapshot diff + budget trim', async () => {
    const root = createTempWorkspace('strata-r2-state-coupling-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'r2-nuxt-app', dependencies: { nuxt: '^3.14.0', vue: '^3.5.0' } })
    );

    // 1. High-severity hotspot: 'cart-items' written by 5 distinct files
    for (let i = 1; i <= 5; i++) {
      writeFile(
        root,
        `components/CartWriter${i}.vue`,
        `<script setup lang="ts">
const cart = useState<string[]>('cart-items', () => []);
function addItem() {
  cart.value = [...cart.value, 'item-${i}'];
}
</script>
<template><button @click="addItem">Add</button></template>
`
      );
    }

    // 2. Medium-severity hotspot: 'theme-mode' written by 3 distinct files
    for (let i = 1; i <= 3; i++) {
      writeFile(
        root,
        `components/ThemeToggle${i}.vue`,
        `<script setup lang="ts">
const theme = useState('theme-mode', () => 'light');
function toggle() {
  theme.value = 'dark';
}
</script>
<template><button @click="toggle">Toggle</button></template>
`
      );
    }

    // 3. False-positive guard A: read-only shared Pinia store used across 7 files (0 writes)
    writeFile(
      root,
      'stores/auth.ts',
      `export function useAuthStore() { return { user: 'alice' }; }\n`
    );
    for (let i = 1; i <= 7; i++) {
      writeFile(
        root,
        `components/AuthReader${i}.vue`,
        `<script setup lang="ts">
import { useAuthStore } from '../stores/auth';
const auth = useAuthStore();
</script>
<template><div>{{ auth.user }}</div></template>
`
      );
    }

    // 4. False-positive guard B: single writer + 4 readers (writerFileCount = 1 < 2)
    writeFile(
      root,
      'components/SessionOwner.vue',
      `<script setup lang="ts">
const banner = useState('global-banner', () => '');
function setBanner() { banner.value = 'hi'; }
</script>
<template><div @click="setBanner" /></template>
`
    );
    for (let i = 1; i <= 4; i++) {
      writeFile(
        root,
        `components/BannerReader${i}.vue`,
        `<script setup lang="ts">
const banner = useState('global-banner', () => '');
const msg = banner.value;
</script>
<template><div>{{ msg }}</div></template>
`
      );
    }

    // Save baseline snapshot
    const baselineEnv = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      snapshot: 'save',
      snapshotLabel: 'r2-base',
    });
    const hotspots = baselineEnv.data.health?.stateCouplingHotspots ?? [];

    const cartHotspot = hotspots.find((h) => h.stateName === 'cart-items');
    expect(cartHotspot).toBeDefined();
    expect(cartHotspot!.severity).toBe('high');
    expect(cartHotspot!.writerFileCount).toBe(5);
    expect(cartHotspot!.sampleWriters.length).toBe(5);

    const themeHotspot = hotspots.find((h) => h.stateName === 'theme-mode');
    expect(themeHotspot).toBeDefined();
    expect(themeHotspot!.severity).toBe('medium');
    expect(themeHotspot!.writerFileCount).toBe(3);

    expect(hotspots.some((h) => h.stateName === 'useAuthStore')).toBe(false);
    expect(hotspots.some((h) => h.stateName === 'global-banner')).toBe(false);

    const healthText = formatWorkspaceMapText(baselineEnv);
    expect(healthText).toContain('STATE COUPLING HOTSPOTS');
    expect(healthText).toContain('cart-items');

    // Budget fitting trims stateCouplingHotspots cleanly under tight maxBytes
    const trimmed = fitEnvelopeResponseToBudget(baselineEnv, 'json', formatWorkspaceMapText, {
      maxBytes: 1200,
      includeStructured: false,
    });
    const trimmedJson = JSON.parse(trimmed.content[0]!.text) as {
      data: { health: { stateCouplingHotspots: unknown[] } };
    };
    expect(trimmedJson.data.health.stateCouplingHotspots.length).toBeLessThanOrEqual(
      hotspots.length
    );

    // Refactor away writes in ThemeToggle1..3 -> verify snapshot diff resolves 'theme-mode'
    for (let i = 1; i <= 3; i++) {
      writeFile(
        root,
        `components/ThemeToggle${i}.vue`,
        `<script setup lang="ts">
const theme = useState('theme-mode', () => 'light');
const current = theme.value;
</script>
<template><div>{{ current }}</div></template>
`
      );
    }

    const diffEnv = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      snapshot: 'diff',
      snapshotLabel: 'r2-base',
    });
    expect(diffEnv.data.health?.diff?.stateCouplingHotspots?.before).toBe(2);
    expect(diffEnv.data.health?.diff?.stateCouplingHotspots?.after).toBe(1);
    expect(diffEnv.data.health?.diff?.stateCouplingHotspots?.resolved).toContain('.:theme-mode');
    expect(formatWorkspaceMapText(diffEnv)).toContain('State coupling hotspots: 2 -> 1');
  });

  test('monorepo workspacePath consistency, package-relative inspect/query fallback, dynamic URL normalization, and UI-primitive duplicate guard', async () => {
    expect(normalizeHttpUrl('/api/passages/${encodeURIComponent(passageId)}/attempts')).toBe(
      '/api/passages/:passageId/attempts'
    );
    expect(normalizeHttpUrl('/api/items/${String(item.id)}')).toBe('/api/items/:id');

    const root = createTempWorkspace('strata-monorepo-p1-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'mono-root', private: true, workspaces: ['web'] })
    );
    writeFile(
      root,
      'web/package.json',
      JSON.stringify({ name: 'web-app', dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' } })
    );
    writeFile(root, 'web/nuxt.config.ts', 'export default defineNuxtConfig({});\n');
    writeFile(
      root,
      'web/app/components/ui/Button.vue',
      '<script setup lang="ts">\nconst props = defineProps<{ label: string }>();\n</script>\n<template><button>{{ props.label }}</button></template>\n'
    );
    writeFile(
      root,
      'web/app/pages/index.vue',
      `<script setup lang="ts">
import { ref } from 'vue';
const answerInput = ref('');
const phase = ref<'idle' | 'done'>('idle');
async function loadHome(passageId: string) {
  return $fetch(\`/api/passages/\${encodeURIComponent(passageId)}/attempts\`, { method: 'POST' });
}
void answerInput; void phase; void loadHome;
</script>
<template><Button label="Start" /></template>
`
    );
    writeFile(
      root,
      'web/app/pages/login.vue',
      `<script setup lang="ts">
import { ref } from 'vue';
const answerInput = ref(0);
const phase = ref<'email' | 'otp'>('email');
function submitLogin(code: string) {
  return code.trim().toUpperCase();
}
void answerInput; void phase; void submitLogin;
</script>
<template><Button label="Sign in" /></template>
`
    );

    const filesEnv = await mapWorkspace({ workspaceRoot: root, view: 'files' });
    const indexItem = filesEnv.data.files?.find((f) => f.relPath === 'app/pages/index.vue');
    expect(indexItem?.workspacePath).toBe('web/app/pages/index.vue');
    expect(formatWorkspaceMapText(filesEnv)).toContain('[web] web/app/pages/index.vue');

    const routesEnv = await mapWorkspace({ workspaceRoot: root, view: 'routes' });
    const indexRoute = routesEnv.data.routes?.find((r) => r.relPath === 'app/pages/index.vue');
    expect(indexRoute?.workspacePath).toBe('web/app/pages/index.vue');

    const flowsEnv = await mapWorkspace({ workspaceRoot: root, view: 'flows' });
    const attemptFlow = flowsEnv.data.flows?.find((f) => f.url.includes('attempts'));
    expect(attemptFlow?.workspacePath).toBe('web/app/pages/index.vue');
    expect(attemptFlow?.url).toBe('/api/passages/:passageId/attempts');

    // Both workspace-relative and unambiguous package-relative paths resolve in inspectFile & queryGraph
    const viaRoot = await inspectFile({ workspaceRoot: root, path: 'web/app/pages/index.vue' });
    const viaPkgRel = await inspectFile({ workspaceRoot: root, path: 'app/pages/index.vue' });
    expect(viaPkgRel.data.filePath).toBe(viaRoot.data.filePath);

    const graphRes = await queryGraph({
      workspaceRoot: root,
      query: 'impact',
      target: { file: 'app/components/ui/Button.vue' },
      direction: 'up',
    });
    expect(graphRes.data.items?.length).toBeGreaterThanOrEqual(1);

    // Pages sharing ref names + shared <Button> render with 0 body similarity must NOT trigger duplicateCandidates
    const healthEnv = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const dups = healthEnv.data.health?.duplicateCandidates ?? [];
    expect(
      dups.some(
        (d) =>
          d.relPaths.includes('app/pages/index.vue') &&
          d.relPaths.includes('app/pages/login.vue')
      )
    ).toBe(false);
    const orphanOrExtraction = [
      ...(healthEnv.data.health?.orphanFiles ?? []),
      ...(healthEnv.data.health?.unusedComponents ?? []),
    ];
    for (const item of orphanOrExtraction) {
      expect(item.workspacePath?.startsWith('web/')).toBe(true);
    }

    // Health cache hits on same workspaceRevision and invalidates when a file changes
    const healthCached = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    expect(healthCached.workspaceRevision).toBe(healthEnv.workspaceRevision);
    expect(healthCached.data.health?.unusedComponents.length).toBe(
      healthEnv.data.health?.unusedComponents.length
    );
    writeFile(
      root,
      'web/app/components/ui/ExtraUnused.vue',
      '<template><div>Extra</div></template>\n'
    );
    const healthInvalidated = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    expect(healthInvalidated.workspaceRevision).not.toBe(healthEnv.workspaceRevision);
    expect(
      healthInvalidated.data.health?.unusedComponents.some((u) => u.name === 'ExtraUnused')
    ).toBe(true);
  });
});
