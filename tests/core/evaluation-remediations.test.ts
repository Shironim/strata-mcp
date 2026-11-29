import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp';
import {
  clearLastKnownProjectRoot,
  canonicalizePath,
} from '../../src/engine/path-resolver';
import {
  defaultWarmDbPool,
  inspectFile,
  mapWorkspace,
  resolveMonorepoScope,
  type ComponentTreeNodeItem,
  type GraphQueryData,
  type QueryEnvelope,
  type WorkspaceMapData,
} from '../../src/engine/v2';
import {
  fitEnvelopeResponseToBudget,
  formatGraphQueryText,
  formatWorkspaceMapText,
} from '../../src/tools/v2/formatter';
import { handleStrataSync } from '../../src/cli/commands/sync';
import { measureResponseBytes } from '../../src/engine/context-budget';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

afterAll(() => {
  defaultWarmDbPool.closeAll();
  clearLastKnownProjectRoot();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('STRATA_MCP_EVALUATION_REPORT remediations (Phase 1 + Phase 2)', () => {
  test('1 & 2. Nuxt 4 ~/ aliases (.nuxt/tsconfig.app.json & app/ fallback) + single monorepo index', async () => {
    const monoRoot = makeTempDir('strata-eval-nuxt4-mono-');
    const retailRoot = join(monoRoot, 'apps', 'retail-pos');
    const webRoot = join(monoRoot, 'apps', 'web');

    writeFile(
      join(monoRoot, 'package.json'),
      JSON.stringify({ name: 'pos-platform-monorepo', private: true, workspaces: ['apps/*'] }, null, 2)
    );
    writeFile(
      join(retailRoot, 'package.json'),
      JSON.stringify({ name: '@pos/retail-pos', dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' } }, null, 2)
    );
    writeFile(join(retailRoot, 'nuxt.config.ts'), 'export default defineNuxtConfig({});\n');
    // Nuxt 4 project-references tsconfig.json
    writeFile(
      join(retailRoot, 'tsconfig.json'),
      JSON.stringify(
        {
          files: [],
          references: [{ path: './.nuxt/tsconfig.app.json' }],
        },
        null,
        2
      )
    );
    writeFile(
      join(retailRoot, '.nuxt', 'tsconfig.app.json'),
      JSON.stringify(
        {
          compilerOptions: {
            paths: {
              '~/*': ['../app/*'],
              '@/*': ['../app/*'],
              '~~/*': ['../*'],
              '#shared/*': ['../shared/*'],
            },
          },
        },
        null,
        2
      )
    );

    writeFile(
      join(retailRoot, 'app', 'composables', 'useCashierCustomersController.ts'),
      'export function useCashierCustomersController() { return { customers: [] }; }\n'
    );
    writeFile(
      join(retailRoot, 'app', 'components', 'shared', 'PageHeader.vue'),
      '<script setup lang="ts">\ndefineProps<{ title: string }>();\n</script>\n<template><h1>{{ title }}</h1></template>\n'
    );
    writeFile(
      join(retailRoot, 'shared', 'types', 'customer.ts'),
      'export interface Customer { id: string; name: string; }\n'
    );
    writeFile(
      join(retailRoot, 'root-helper.ts'),
      'export const ROOT_HELPER = true;\n'
    );
    writeFile(
      join(retailRoot, 'app', 'pages', 'cashier', 'customers', 'index.vue'),
      [
        '<script setup lang="ts">',
        "import { useCashierCustomersController } from '~/composables/useCashierCustomersController';",
        "import PageHeader from '~/components/shared/PageHeader.vue';",
        "import type { Customer } from '#shared/types/customer';",
        "import { ROOT_HELPER } from '~~/root-helper';",
        'const ctrl = useCashierCustomersController();',
        'const sample: Customer | null = null;',
        'void ctrl; void sample; void ROOT_HELPER;',
        '</script>',
        '<template><PageHeader title="Customers" /></template>',
      ].join('\n')
    );

    // Second package without .nuxt/ to test app/ fallback
    writeFile(
      join(webRoot, 'package.json'),
      JSON.stringify({ name: '@pos/web', dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' } }, null, 2)
    );
    writeFile(join(webRoot, 'nuxt.config.ts'), 'export default defineNuxtConfig({});\n');
    writeFile(join(webRoot, 'app', 'utils', 'format.ts'), 'export const fmt = (v: number) => String(v);\n');
    writeFile(
      join(webRoot, 'app', 'pages', 'index.vue'),
      "<script setup lang=\"ts\">\nimport { fmt } from '~/utils/format';\nconst out = fmt(42);\n</script>\n<template><div>{{ out }}</div></template>\n"
    );

    // Verify resolveMonorepoScope maps sub-package to root + impliedPackageKey
    const scope = resolveMonorepoScope(retailRoot);
    expect(scope.workspaceRoot).toBe(canonicalizePath(monoRoot));
    expect(scope.impliedPackageKey).toBe('apps/retail-pos');

    // Call mapWorkspace with sub-package root -> must use root .strata/graph.db and NOT create sub-package DB
    const subOverview = await mapWorkspace({ workspaceRoot: retailRoot, view: 'overview' });
    expect(subOverview.data.packages?.map((p) => p.packageKey)).toEqual(['apps/retail-pos']);
    expect(existsSync(join(monoRoot, '.strata', 'graph.db'))).toBe(true);
    expect(existsSync(join(retailRoot, '.strata', 'graph.db'))).toBe(false);

    // Call inspectFile with sub-package root + sub-package-relative path -> all Nuxt 4 aliases resolve!
    const inspection = await inspectFile({
      workspaceRoot: retailRoot,
      path: 'app/pages/cashier/customers/index.vue',
      sections: ['imports'],
      resolveTypes: false,
    });
    const bySpec = new Map(inspection.data.imports?.map((i) => [i.specifier, i.resolvedFilePath]));
    expect(bySpec.get('~/composables/useCashierCustomersController')).toBe(
      canonicalizePath(join(retailRoot, 'app', 'composables', 'useCashierCustomersController.ts'))
    );
    expect(bySpec.get('~/components/shared/PageHeader.vue')).toBe(
      canonicalizePath(join(retailRoot, 'app', 'components', 'shared', 'PageHeader.vue'))
    );
    expect(bySpec.get('#shared/types/customer')).toBe(
      canonicalizePath(join(retailRoot, 'shared', 'types', 'customer.ts'))
    );
    expect(bySpec.get('~~/root-helper')).toBe(
      canonicalizePath(join(retailRoot, 'root-helper.ts'))
    );

    // Also verify fallback without .nuxt/ in apps/web
    const webInspect = await inspectFile({
      workspaceRoot: monoRoot,
      path: 'apps/web/app/pages/index.vue',
      sections: ['imports'],
      resolveTypes: false,
    });
    expect(webInspect.data.imports?.[0]?.resolvedFilePath).toBe(
      canonicalizePath(join(webRoot, 'app', 'utils', 'format.ts'))
    );
  });

  test('3 & 4. Auto-pagination on large route list (no BUDGET_RESPONSE_TOO_LARGE) + isolated global root in strata://apps', async () => {
    const monoRoot = makeTempDir('strata-eval-budget-mono-');
    const retailRoot = join(monoRoot, 'apps', 'retail-pos');
    const adminRoot = join(monoRoot, 'apps', 'admin');

    writeFile(
      join(monoRoot, 'package.json'),
      JSON.stringify({ name: 'budget-mono', private: true, workspaces: ['apps/*'] }, null, 2)
    );
    writeFile(
      join(retailRoot, 'package.json'),
      JSON.stringify({ name: '@mono/retail-pos', dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' } }, null, 2)
    );
    writeFile(join(retailRoot, 'nuxt.config.ts'), 'export default defineNuxtConfig({});\n');

    // Create 120 routes so full default response (text + structuredContent) exceeds 16384 bytes
    for (let i = 0; i < 120; i++) {
      const padded = String(i).padStart(3, '0');
      writeFile(
        join(retailRoot, 'app', 'pages', 'cashier', `section-${padded}`, 'detail.vue'),
        `<template><div>Page ${padded}</div></template>\n`
      );
    }

    writeFile(
      join(adminRoot, 'package.json'),
      JSON.stringify({ name: '@mono/admin', dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' } }, null, 2)
    );
    writeFile(join(adminRoot, 'nuxt.config.ts'), 'export default defineNuxtConfig({});\n');
    writeFile(join(adminRoot, 'app', 'pages', 'index.vue'), '<template><div>Admin</div></template>\n');

    clearLastKnownProjectRoot();
    const server = createMcpServer();
    const client = new Client({ name: 'eval-test', version: '1.0.0' }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Call map_workspace(view="overview") at monorepo root
      const ov = await client.callTool({
        name: 'map_workspace',
        arguments: { root: monoRoot, view: 'overview' },
      });
      expect(ov.isError).not.toBe(true);

      // 2. Call map_workspace(view="routes") with default max_bytes (16384) -> must auto-paginate, NOT hard-fail!
      const routesPage1 = await client.callTool({
        name: 'map_workspace',
        arguments: { root: retailRoot, view: 'routes' },
      });
      expect(routesPage1.isError).not.toBe(true);
      const structured1 = routesPage1.structuredContent as any;
      expect(structured1.data.routes.length).toBeGreaterThan(0);
      expect(structured1.data.routes.length).toBeLessThan(120);
      expect(structured1.pagination.hasMore).toBe(true);
      expect(typeof structured1.pagination.nextCursor).toBe('string');
      expect(structured1.diagnostics.some((d: any) => d.code === 'BUDGET_AUTO_PAGINATED')).toBe(true);

      // 3. Follow nextCursor -> must advance cleanly without duplicates
      const routesPage2 = await client.callTool({
        name: 'map_workspace',
        arguments: {
          root: retailRoot,
          view: 'routes',
          cursor: structured1.pagination.nextCursor,
        },
      });
      expect(routesPage2.isError).not.toBe(true);
      const structured2 = routesPage2.structuredContent as any;
      expect(structured2.data.routes.length).toBeGreaterThan(0);
      const page1Paths = new Set(structured1.data.routes.map((r: any) => r.urlPath));
      for (const r of structured2.data.routes) {
        expect(page1Paths.has(r.urlPath)).toBe(false);
      }

      // 4. Verify strata://apps still points to monorepo root (NOT shifted to apps/retail-pos)
      const appsRes = await client.readResource({ uri: 'strata://apps' });
      const appsJson = JSON.parse((appsRes.contents[0] as { text: string }).text);
      expect(appsJson.workspace_root).toBe(canonicalizePath(monoRoot));
      expect(appsJson.packages.map((p: any) => p.packageKey).sort()).toEqual([
        'apps/admin',
        'apps/retail-pos',
      ]);
      expect(existsSync(join(retailRoot, '.strata', 'graph.db'))).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('4b. componentTree gracefully prunes to fit max_bytes instead of hard-failing', () => {
    const makeChildren = (prefix: string, count: number, depth: number): ComponentTreeNodeItem[] =>
      Array.from({ length: count }, (_, i) => ({
        packageKey: 'apps/retail-pos',
        filePath: `/repo/apps/retail-pos/app/components/${prefix}-${i}.vue`,
        relPath: `app/components/${prefix}-${i}.vue`,
        componentName: `${prefix}Component${i}`,
        depth,
        isPage: false,
        children: depth < 2 ? makeChildren(`${prefix}-${i}`, 8, depth + 1) : [],
      }));

    const env: QueryEnvelope<GraphQueryData> = {
      scope: '/repo',
      verification: 'graph',
      data: {
        query: 'componentTree',
        targetSummary: 'CustomersPage (component)',
        tree: {
          packageKey: 'apps/retail-pos',
          filePath: '/repo/apps/retail-pos/app/pages/customers.vue',
          relPath: 'app/pages/customers.vue',
          componentName: 'CustomersPage',
          depth: 0,
          isPage: true,
          children: makeChildren('Child', 15, 1),
        },
      },
      omissions: [],
      diagnostics: [],
    };

    const fitted = fitEnvelopeResponseToBudget(env, 'text', formatGraphQueryText, {
      maxBytes: 2048,
      includeStructured: false,
    });
    expect(fitted.isError).not.toBe(true);
    expect(measureResponseBytes({ content: fitted.content })).toBeLessThanOrEqual(2048);
    const structured = fitted.structuredContent as unknown as QueryEnvelope<GraphQueryData>;
    expect(structured.diagnostics.some((d) => d.code === 'COMPONENT_TREE_TRUNCATED')).toBe(true);
  });

  test('5. Health view: multi-signal extraction (no shadcn Dialog false positive) & 2-tier duplication confidence', async () => {
    const root = makeTempDir('strata-eval-health-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'health-app', dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' } }, null, 2)
    );
    writeFile(join(root, 'nuxt.config.ts'), 'export default defineNuxtConfig({});\n');

    // A. True positive: Large component (>300 lines + >=8 symbols) with 3 distinct overlay roots
    const fillerLines = Array.from({ length: 310 }, (_, i) => `  <div>Line ${i}</div>`).join('\n');
    writeFile(
      join(root, 'app', 'pages', 'customers.vue'),
      [
        '<script setup lang="ts">',
        'const s1 = 1; const s2 = 2; const s3 = 3; const s4 = 4;',
        'const s5 = 5; const s6 = 6; const s7 = 7; const s8 = 8;',
        '</script>',
        '<template>',
        '  <CreateCustomerDialog />',
        '  <DeleteCustomerModal />',
        '  <CustomerFilterSheet />',
        fillerLines,
        '</template>',
      ].join('\n')
    );

    // B. False-positive guard #1: Single shadcn/Radix Dialog with 6 compound sub-parts -> must NOT trigger extraction
    writeFile(
      join(root, 'app', 'components', 'SingleShadcnDialog.vue'),
      [
        '<script setup lang="ts">',
        'const isDialogVisible = true;',
        '</script>',
        '<template>',
        '  <Dialog>',
        '    <DialogTrigger />',
        '    <DialogContent>',
        '      <DialogHeader><DialogTitle /><DialogDescription /></DialogHeader>',
        '      <DialogFooter><DialogClose /></DialogFooter>',
        '    </DialogContent>',
        '  </Dialog>',
        '</template>',
      ].join('\n')
    );

    // C. False-positive guard #2: 320-line static markup component with almost no logic (<8 symbols) -> must NOT trigger
    const staticLines = Array.from({ length: 320 }, (_, i) => `  <p>Static copy ${i}</p>`).join('\n');
    writeFile(
      join(root, 'app', 'components', 'StaticTerms.vue'),
      `<script setup lang="ts">\nconst version = '1.0';\n</script>\n<template>\n${staticLines}\n</template>\n`
    );

    // D. High-confidence duplicate: identical body implementation across two navigation files
    writeFile(
      join(root, 'app', 'layouts', 'cashier.vue'),
      [
        '<script setup lang="ts">',
        'const menuItems = [{ label: "POS", to: "/cashier" }, { label: "Customers", to: "/cashier/customers" }];',
        'function isActiveRoute(currentPath: string, targetPath: string) { return currentPath.startsWith(targetPath); }',
        '</script>',
        '<template><AppNavLink /><slot /></template>',
      ].join('\n')
    );
    writeFile(
      join(root, 'app', 'components', 'CashierSidebarOverlay.vue'),
      [
        '<script setup lang="ts">',
        'const menuItems = [{ label: "POS", to: "/cashier" }, { label: "Customers", to: "/cashier/customers" }];',
        'function isActiveRoute(currentPath: string, targetPath: string) { return currentPath.startsWith(targetPath); }',
        '</script>',
        '<template><AppNavLink /></template>',
      ].join('\n')
    );

    // E. Medium-confidence duplicate: shares 2 domain symbol names but completely different bodies
    writeFile(
      join(root, 'app', 'pages', 'orders-list.vue'),
      [
        '<script setup lang="ts">',
        'const orderSummary = { count: 100, currency: "IDR", region: "west" };',
        'function computeOrderTotal(lines: number[]) { return lines.reduce((a, b) => a + b, 0); }',
        '</script>',
        '<template><div /></template>',
      ].join('\n')
    );
    writeFile(
      join(root, 'app', 'pages', 'orders-audit.vue'),
      [
        '<script setup lang="ts">',
        'const orderSummary = "archived-batch-2026-q4-verified-ledger";',
        'function computeOrderTotal(taxRate: number, discount: number) { return Math.max(0, taxRate * 10 - discount); }',
        '</script>',
        '<template><div /></template>',
      ].join('\n')
    );

    const healthEnv = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    expect(healthEnv.pagination).toBeDefined();

    const extractions = healthEnv.data.health?.extractionCandidates ?? [];
    const custCandidate = extractions.find((e) => e.relPath.endsWith('customers.vue'));
    expect(custCandidate).toBeDefined();
    expect(custCandidate!.lineCount).toBeGreaterThan(300);
    expect(custCandidate!.dialogRenderCount).toBe(3);
    expect(custCandidate!.severity).toBe('high');
    expect(custCandidate!.reasons.length).toBeGreaterThanOrEqual(2);

    // Verify false-positive guards
    expect(extractions.some((e) => e.relPath.endsWith('SingleShadcnDialog.vue'))).toBe(false);
    expect(extractions.some((e) => e.relPath.endsWith('StaticTerms.vue'))).toBe(false);

    const duplicates = healthEnv.data.health?.duplicateCandidates ?? [];
    const navDup = duplicates.find(
      (d) =>
        d.relPaths.some((p) => p.endsWith('cashier.vue')) &&
        d.relPaths.some((p) => p.endsWith('CashierSidebarOverlay.vue'))
    );
    expect(navDup).toBeDefined();
    expect(navDup!.confidence).toBe('high');
    expect(navDup!.sharedSymbols).toEqual(['isActiveRoute', 'menuItems']);
    expect(navDup!.verifiedSimilarSymbols).toEqual(['isActiveRoute', 'menuItems']);
    expect(navDup!.sharedRenderCount).toBe(1);

    const domainOnlyDup = duplicates.find(
      (d) =>
        d.relPaths.some((p) => p.endsWith('orders-list.vue')) &&
        d.relPaths.some((p) => p.endsWith('orders-audit.vue'))
    );
    expect(domainOnlyDup).toBeDefined();
    expect(domainOnlyDup!.confidence).toBe('medium');
    expect(domainOnlyDup!.verifiedSimilarSymbols).toEqual([]);
  });

  test('6. CLI strata sync from monorepo sub-package uses unified root index & health budget trimming prevents overflow', async () => {
    const monoRoot = makeTempDir('strata-eval-cli-sync-mono-');
    const retailRoot = join(monoRoot, 'apps', 'retail-pos');
    writeFile(
      join(monoRoot, 'package.json'),
      JSON.stringify({ name: 'sync-mono', private: true, workspaces: ['apps/*'] }, null, 2)
    );
    writeFile(
      join(retailRoot, 'package.json'),
      JSON.stringify({ name: '@sync/retail', dependencies: { vue: '^3.5.0' } }, null, 2)
    );
    writeFile(join(retailRoot, 'src', 'App.vue'), '<template><div>Hello</div></template>\n');

    const origLog = console.log;
    console.log = () => {};
    try {
      await handleStrataSync({ cwd: retailRoot, json: true });
    } finally {
      console.log = origLog;
    }
    expect(existsSync(join(monoRoot, '.strata', 'graph.db'))).toBe(true);
    expect(existsSync(join(retailRoot, '.strata', 'graph.db'))).toBe(false);

    // Health budget trimming when extractionCandidates + duplicateCandidates exceed 16384 bytes
    const heavyHealthEnv: QueryEnvelope<WorkspaceMapData> = {
      scope: '/repo',
      verification: 'graph',
      data: {
        view: 'health',
        health: {
          unusedComponents: [],
          unusedExports: [],
          extractionCandidates: Array.from({ length: 25 }, (_, i) => ({
            packageKey: 'apps/retail-pos',
            filePath: `/repo/apps/retail-pos/app/pages/section-${i}/VeryLongComponentName${i}.vue`,
            relPath: `app/pages/section-${i}/VeryLongComponentName${i}.vue`,
            componentName: `VeryLongComponentName${i}`,
            lineCount: 600 + i,
            symbolCount: 24,
            renderedComponentCount: 16,
            dialogRenderCount: 4,
            inlineHttpCount: 3,
            score: 9,
            severity: 'high' as const,
            reasons: [
              `Very large component (${600 + i} lines > 500)`,
              'High local symbol density (24 symbols) — candidate for composable/hook extraction',
            ],
          })),
          duplicateCandidates: Array.from({ length: 20 }, (_, i) => ({
            packageKey: 'apps/retail-pos',
            files: [
              `/repo/apps/retail-pos/app/components/FeatureA${i}.vue`,
              `/repo/apps/retail-pos/app/components/FeatureB${i}.vue`,
            ],
            relPaths: [
              `app/components/FeatureA${i}.vue`,
              `app/components/FeatureB${i}.vue`,
            ],
            sharedSymbols: [`menuItems${i}`, `isActiveRoute${i}`, `resolveBadge${i}`],
            verifiedSimilarSymbols: [`menuItems${i}`, `isActiveRoute${i}`],
            sharedRenderCount: 3,
            confidence: 'high' as const,
            reason: `Shares 3 typed symbol(s) + 3 shared rendered component(s); 2 body-verified.`,
          })),
        },
      },
      pagination: { total: 0, limit: 100, offset: 0, hasMore: false, nextCursor: null },
      omissions: [],
      diagnostics: [],
    };

    const fitted = fitEnvelopeResponseToBudget(heavyHealthEnv, 'text', formatWorkspaceMapText, {
      maxBytes: 16384,
      includeStructured: true,
    });
    expect(fitted.isError).not.toBe(true);
    expect(measureResponseBytes(fitted)).toBeLessThanOrEqual(16384);
    const structured = fitted.structuredContent as unknown as QueryEnvelope<WorkspaceMapData>;
    expect(structured.diagnostics.some((d) => d.code === 'BUDGET_AUTO_PAGINATED')).toBe(true);
  });
});
