import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  defaultWarmDbPool,
  inspectFile,
  mapWorkspace,
  queryGraph,
  searchCode,
  ValidationError,
} from '../../src/engine/v2';
import { findV2Tool } from '../../src/tools/v2';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

afterAll(() => {
  defaultWarmDbPool.closeAll();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 1 + Phase 2: Vue HTML-homonym components, search enhancements, health scoring, and template outline', () => {
  test('1. Indexes PascalCase HTML-homonym Vue components (<Button>, <Select>, <Dialog>) and links barrel re-exports', async () => {
    const root = makeTempDir('strata-vue-homonym-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'retail-pos-fixture', dependencies: { vue: '^3.5.0' } }, null, 2)
    );

    // Barrel-exported UI primitives
    writeFile(
      join(root, 'app', 'components', 'ui', 'button', 'Button.vue'),
      '<script setup lang="ts">\ndefineProps<{ variant?: string }>();\n</script>\n<template><button><slot /></button></template>\n'
    );
    writeFile(
      join(root, 'app', 'components', 'ui', 'button', 'index.ts'),
      "export { default as Button } from './Button.vue';\n"
    );
    writeFile(
      join(root, 'app', 'components', 'ui', 'select', 'Select.vue'),
      '<script setup lang="ts">\ndefineProps<{ modelValue?: string }>();\n</script>\n<template><select><slot /></select></template>\n'
    );
    writeFile(
      join(root, 'app', 'components', 'ui', 'select', 'index.ts'),
      "export { default as Select } from './Select.vue';\n"
    );
    writeFile(
      join(root, 'app', 'components', 'ui', 'dialog', 'Dialog.vue'),
      '<script setup lang="ts">\ndefineProps<{ open?: boolean }>();\n</script>\n<template><div><slot /></div></template>\n'
    );
    writeFile(
      join(root, 'app', 'components', 'ui', 'dialog', 'index.ts'),
      "export { default as Dialog } from './Dialog.vue';\n"
    );

    // Consumer page mixing PascalCase UI components, native HTML tags, and Vue built-ins
    writeFile(
      join(root, 'app', 'pages', 'pos.vue'),
      [
        '<script setup lang="ts">',
        "import { Button } from '../components/ui/button';",
        "import { Select } from '../components/ui/select';",
        "import { Dialog } from '../components/ui/dialog';",
        'const open = false;',
        '</script>',
        '<template>',
        '  <Transition name="fade">',
        '    <KeepAlive>',
        '      <div>',
        '        <Button variant="primary">Pay</Button>',
        '        <Button variant="outline">Hold</Button>',
        '        <button type="button">Raw HTML</button>',
        '        <Select model-value="cash" />',
        '        <select><option>raw</option></select>',
        '        <Dialog :open="open">Modal</Dialog>',
        '      </div>',
        '    </KeepAlive>',
        '  </Transition>',
        '</template>',
      ].join('\n')
    );

    const buttonUsage = await searchCode({
      workspaceRoot: root,
      query: 'Button',
      kind: 'componentUsage',
    });
    expect(buttonUsage.data.matches.length).toBe(2);
    expect(buttonUsage.data.matches.every((m) => m.relPath === 'app/pages/pos.vue')).toBe(true);

    const selectUsage = await searchCode({
      workspaceRoot: root,
      query: 'Select',
      kind: 'componentUsage',
    });
    expect(selectUsage.data.matches.length).toBe(1);

    const dialogUsage = await searchCode({
      workspaceRoot: root,
      query: 'Dialog',
      kind: 'componentUsage',
    });
    expect(dialogUsage.data.matches.length).toBe(1);

    // Vue built-ins must NOT be indexed as custom components
    const transitionUsage = await searchCode({
      workspaceRoot: root,
      query: 'Transition',
      kind: 'componentUsage',
    });
    expect(transitionUsage.data.matches.length).toBe(0);

    // Barrel re-export resolution: Button.vue should have pos.vue as upstream consumer & not be unused
    const tree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'up',
      target: { file: 'app/components/ui/button/Button.vue' },
    });
    expect(tree.data.tree?.children.some((c) => c.relPath === 'app/pages/pos.vue')).toBe(true);

    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const unusedNames = (health.data.health?.unusedComponents ?? []).map((c) => c.name);
    expect(unusedNames).not.toContain('Button');
    expect(unusedNames).not.toContain('Select');
    expect(unusedNames).not.toContain('Dialog');
  });

  test('2. search_code supports case_sensitive, regex, and aggregate_only modes', async () => {
    const root = makeTempDir('strata-search-modes-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'search-fixture', dependencies: { vue: '^3.5.0' } }, null, 2)
    );
    writeFile(
      join(root, 'src', 'PageA.vue'),
      '<template><Button>A1</Button><Button>A2</Button><button>raw</button><Select /></template>\n'
    );
    writeFile(
      join(root, 'src', 'PageB.vue'),
      '<template><Button>B1</Button><button>raw1</button><button>raw2</button></template>\n'
    );

    // Case-sensitive literal text search distinguishes <Button from <button
    const csButton = await searchCode({
      workspaceRoot: root,
      query: '<Button',
      kind: 'text',
      caseSensitive: true,
    });
    expect(csButton.data.matches.length).toBe(3);

    const csLowerButton = await searchCode({
      workspaceRoot: root,
      query: '<button',
      kind: 'text',
      caseSensitive: true,
    });
    expect(csLowerButton.data.matches.length).toBe(3);

    // Case-insensitive default finds all 6
    const ciButton = await searchCode({
      workspaceRoot: root,
      query: '<Button',
      kind: 'text',
    });
    expect(ciButton.data.matches.length).toBe(6);

    // Regex search with case_sensitive
    const regexRes = await searchCode({
      workspaceRoot: root,
      query: '<(Button|Select)\\b',
      kind: 'text',
      caseSensitive: true,
      regex: true,
    });
    expect(regexRes.data.matches.length).toBe(4);

    // Aggregate-only mode returns per-file counts without raw match lines
    const aggText = await searchCode({
      workspaceRoot: root,
      query: '<Button',
      kind: 'text',
      caseSensitive: true,
      aggregateOnly: true,
    });
    expect(aggText.data.matches).toEqual([]);
    expect(aggText.data.summary).toBeDefined();
    expect(aggText.data.summary!.totalHits).toBe(3);
    expect(aggText.data.summary!.totalFiles).toBe(2);
    expect(aggText.data.summary!.topFiles[0]!.relPath).toBe('src/PageA.vue');
    expect(aggText.data.summary!.topFiles[0]!.hits).toBe(2);

    // Aggregate-only also works for componentUsage
    const aggComp = await searchCode({
      workspaceRoot: root,
      query: 'Button',
      kind: 'componentUsage',
      aggregateOnly: true,
    });
    expect(aggComp.data.summary?.totalHits).toBe(3);
    expect(aggComp.data.summary?.totalFiles).toBe(2);

    // Validation guards
    await expect(
      searchCode({ workspaceRoot: root, query: '[invalid', kind: 'text', regex: true })
    ).rejects.toThrow(ValidationError);
    await expect(
      searchCode({ workspaceRoot: root, query: 'Button', kind: 'symbol', regex: true })
    ).rejects.toThrow(ValidationError);
  });

  test('3. Template-heavy monolith SFC surfaces in health extractionCandidates; map_workspace supports sort_by & exclude_glob', async () => {
    const root = makeTempDir('strata-health-monolith-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'monolith-fixture', dependencies: { vue: '^3.5.0' } }, null, 2)
    );

    // UI primitive to be excluded via exclude_glob
    writeFile(
      join(root, 'app', 'components', 'ui', 'Button.vue'),
      '<template><button><slot /></button></template>\n'
    );

    // Large template-heavy page (1,050+ lines, only 2 script symbols, 6 inline <Dialog> blocks)
    const dialogBlock = (idx: number) =>
      [
        `  <Dialog v-model:open="showModal${idx}">`,
        `    <DialogContent>`,
        `      <DialogHeader><DialogTitle>Modal ${idx}</DialogTitle></DialogHeader>`,
        ...Array.from({ length: 165 }, (_, i) => `      <div class="row-${i}">Field ${idx}-${i}</div>`),
        `    </DialogContent>`,
        `  </Dialog>`,
      ].join('\n');

    writeFile(
      join(root, 'app', 'pages', 'cashier', 'supplier', 'index.vue'),
      [
        '<script setup lang="ts">',
        'const ctrl = useSupplierController();',
        'const title = "Suppliers";',
        '</script>',
        '<template>',
        '  <div class="supplier-page">',
        '    <Button>Add</Button>',
        '    <Table><TableRow /></Table>',
        ...[1, 2, 3, 4, 5, 6].map(dialogBlock),
        '  </div>',
        '</template>',
      ].join('\n')
    );

    // Smaller file with moderate logic
    writeFile(
      join(root, 'app', 'pages', 'small.vue'),
      '<script setup lang="ts">\nconst a = 1;\n</script>\n<template><div><Button>Ok</Button></div></template>\n'
    );

    const health = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      excludeGlob: 'app/components/ui/**',
    });
    const extractions = health.data.health?.extractionCandidates ?? [];
    const supplier = extractions.find((e) => e.relPath === 'app/pages/cashier/supplier/index.vue');
    expect(supplier).toBeDefined();
    expect(supplier!.lineCount).toBeGreaterThan(1000);
    expect(supplier!.templateLines).toBeGreaterThan(950);
    expect(supplier!.dialogRenderCount).toBe(6);
    expect(supplier!.score).toBeGreaterThanOrEqual(10);
    expect(supplier!.severity).toBe('high');
    // Excluded ui component must not appear in unusedComponents
    expect(
      (health.data.health?.unusedComponents ?? []).some((u) => u.relPath.startsWith('app/components/ui/'))
    ).toBe(false);

    // map_workspace(view="files", sortBy="templateLines", excludeGlob="app/components/ui/**")
    const filesSorted = await mapWorkspace({
      workspaceRoot: root,
      view: 'files',
      sortBy: 'templateLines',
      excludeGlob: 'app/components/ui/**',
    });
    const files = filesSorted.data.files ?? [];
    expect(files.some((f) => f.relPath.startsWith('app/components/ui/'))).toBe(false);
    expect(files[0]!.relPath).toBe('app/pages/cashier/supplier/index.vue');
    expect(files[0]!.lineCount).toBeGreaterThan(1000);
    expect(files[0]!.templateLines).toBeGreaterThan(950);
  });

  test('4. inspect_file returns SFC blockMetrics and Vue templateOutline with exact line ranges', async () => {
    const root = makeTempDir('strata-template-outline-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'outline-fixture', dependencies: { vue: '^3.5.0' } }, null, 2)
    );

    const stepLines = (n: number) =>
      [
        `    <div v-show="currentStep === ${n}">`,
        ...Array.from({ length: 12 }, (_, i) => `      <p>Step ${n} line ${i}</p>`),
        `    </div>`,
      ].join('\n');

    writeFile(
      join(root, 'src', 'ProductFormWizard.vue'),
      [
        '<script setup lang="ts">',
        'import { ref } from "vue";',
        'const currentStep = ref(1);',
        'const showConfirm = ref(false);',
        '</script>',
        '',
        '<template>',
        '  <div class="wizard">',
        stepLines(1),
        stepLines(2),
        '    <Tabs default-value="pricing">',
        '      <TabsContent value="pricing">',
        '        <div>Pricing</div>',
        '      </TabsContent>',
        '    </Tabs>',
        '    <Dialog v-model:open="showConfirm">',
        '      <DialogContent>Confirm save?</DialogContent>',
        '    </Dialog>',
        '  </div>',
        '</template>',
        '',
        '<style scoped>',
        '.wizard { display: flex; }',
        '</style>',
      ].join('\n')
    );

    const env = await inspectFile({
      workspaceRoot: root,
      path: 'src/ProductFormWizard.vue',
      sections: ['template_outline'],
      resolveTypes: false,
    });

    expect(env.data.blockMetrics).toBeDefined();
    expect(env.data.blockMetrics!.scriptSetupLines).toBe(5);
    expect(env.data.blockMetrics!.templateLines).toBeGreaterThan(30);
    expect(env.data.blockMetrics!.styleLines).toBe(3);

    const outline = env.data.templateOutline ?? [];
    const step1 = outline.find((i) => i.kind === 'conditional' && i.condition?.includes('currentStep === 1'));
    const step2 = outline.find((i) => i.kind === 'conditional' && i.condition?.includes('currentStep === 2'));
    const tabs = outline.find((i) => i.kind === 'tabs' && i.tag === 'Tabs');
    const tabsContent = outline.find((i) => i.kind === 'tabs' && i.tag === 'TabsContent');
    const dialog = outline.find((i) => i.kind === 'overlay' && i.tag === 'Dialog');

    expect(step1).toBeDefined();
    expect(step1!.startLine).toBe(9);
    expect(step1!.endLine).toBe(22);

    expect(step2).toBeDefined();
    expect(step2!.startLine).toBe(23);
    expect(step2!.endLine).toBe(36);

    expect(tabs).toBeDefined();
    expect(tabsContent?.label).toBe('value="pricing"');

    expect(dialog).toBeDefined();
    expect(dialog!.condition).toBe('v-model:open="showConfirm"');
    expect(dialog!.startLine).toBe(42);
    expect(dialog!.endLine).toBe(44);

    // MCP handler integration check
    const inspectTool = findV2Tool('inspect_file')!;
    const inspectResp = await inspectTool.handler({
      workspace_path: root,
      file_path: 'src/ProductFormWizard.vue',
      sections: ['template_outline'],
      resolve_types: false,
    });
    expect(inspectResp.isError).not.toBe(true);
    const text = inspectResp.content[0]!.text;
    expect(text).toContain('BLOCKS: total=');
    expect(text).toContain('TEMPLATE OUTLINE');
    expect(text).toContain('[overlay] <Dialog> v-model:open="showConfirm"');

    const searchTool = findV2Tool('search_code')!;
    const searchResp = await searchTool.handler({
      workspace_path: root,
      query: '<Dialog\\b',
      kind: 'text',
      case_sensitive: true,
      regex: true,
      aggregate_only: true,
    });
    expect(searchResp.isError).not.toBe(true);
    expect(searchResp.content[0]!.text).toContain('SEARCH (text, aggregate): 1 hit(s) across 1 file(s)');

    const mapTool = findV2Tool('map_workspace')!;
    const mapResp = await mapTool.handler({
      workspace_path: root,
      view: 'files',
      sort_by: 'template_lines',
    });
    expect(mapResp.isError).not.toBe(true);
    expect(mapResp.content[0]!.text).toContain('tpl=');
  });

  test('5. Phase 3A: Structural template clone detection clusters copy-pasted UI blocks across pages with different variable names', async () => {
    const root = makeTempDir('strata-template-clones-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'clones-fixture', dependencies: { vue: '^3.5.0' } }, null, 2)
    );

    const kpiGridTemplate = (prefix: string) =>
      [
        `<script setup lang="ts">`,
        `const ${prefix}Stats = [];`,
        `const ${prefix}Search = '';`,
        `function ${prefix}Export() {}`,
        `</script>`,
        `<template>`,
        `  <div class="page-wrapper">`,
        `    <header><h1>${prefix} Dashboard</h1></header>`,
        `    <section class="grid grid-cols-4 gap-4">`,
        `      <Card v-for="item in ${prefix}Stats" :key="item.id">`,
        `        <CardHeader>`,
        `          <CardTitle>{{ item.label }}</CardTitle>`,
        `          <Badge :variant="item.tone">{{ item.delta }}</Badge>`,
        `        </CardHeader>`,
        `        <CardContent>`,
        `          <div class="text-2xl">{{ item.value }}</div>`,
        `          <div class="flex items-center">`,
        `            <Button variant="outline" @click="${prefix}Export(item.id)">Details</Button>`,
        `            <Input v-model="${prefix}Search" />`,
        `          </div>`,
        `        </CardContent>`,
        `      </Card>`,
        `    </section>`,
        `  </div>`,
        `</template>`,
      ].join('\n');

    writeFile(join(root, 'app', 'pages', 'sales.vue'), kpiGridTemplate('sales'));
    writeFile(join(root, 'app', 'pages', 'inventory.vue'), kpiGridTemplate('inventory'));
    writeFile(join(root, 'app', 'pages', 'customers.vue'), kpiGridTemplate('customers'));

    // Small boilerplate page must NOT be clustered
    writeFile(
      join(root, 'app', 'pages', 'tiny.vue'),
      '<template><div><Card><CardContent>Hi</CardContent></Card></div></template>\n'
    );

    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const clones = health.data.health?.templateClones ?? [];
    expect(clones.length).toBeGreaterThanOrEqual(1);

    const kpiCluster = clones.find((c) => c.fileCount === 3);
    expect(kpiCluster).toBeDefined();
    expect(kpiCluster!.confidence).toBe('high');
    expect(kpiCluster!.similarity).toBe(1);
    expect(kpiCluster!.samples.map((s) => s.relPath)).toEqual([
      'app/pages/customers.vue',
      'app/pages/inventory.vue',
      'app/pages/sales.vue',
    ]);
    expect(kpiCluster!.samples[0]!.startLine).toBeGreaterThanOrEqual(9);
  });

  test('6. Phase 3B: Explicit force_sync and Before/After health snapshot save/diff/clear workflow', async () => {
    const root = makeTempDir('strata-health-diff-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'diff-fixture', dependencies: { vue: '^3.5.0' } }, null, 2)
    );

    writeFile(
      join(root, 'app', 'components', 'UnusedLegacyCard.vue'),
      '<template><div>Legacy</div></template>\n'
    );
    writeFile(
      join(root, 'app', 'pages', 'monolith.vue'),
      [
        '<script setup lang="ts">',
        'const ctrl = useCtrl();',
        '</script>',
        '<template>',
        '  <div>',
        ...Array.from({ length: 550 }, (_, i) => `    <Button>Row ${i}</Button>`),
        '  </div>',
        '</template>',
      ].join('\n')
    );

    // 1. Save baseline snapshot
    const saved = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      snapshot: 'save',
      snapshotLabel: 'pre-refactor',
    });
    expect(saved.data.health?.snapshotSaved?.label).toBe('pre-refactor');
    expect(saved.diagnostics.some((d) => d.code === 'HEALTH_SNAPSHOT_SAVED')).toBe(true);

    // 2. Refactor: remove UnusedLegacyCard.vue and shrink monolith.vue
    rmSync(join(root, 'app', 'components', 'UnusedLegacyCard.vue'));
    writeFile(
      join(root, 'app', 'pages', 'monolith.vue'),
      '<script setup lang="ts">\nconst ctrl = useCtrl();\n</script>\n<template><div><Button>Clean</Button></div></template>\n'
    );

    // 3. Force re-index + diff against baseline via MCP handler
    const mapTool = findV2Tool('map_workspace')!;
    const diffResp = await mapTool.handler({
      workspace_path: root,
      view: 'health',
      force_sync: true,
      snapshot: 'diff',
      snapshot_label: 'pre-refactor',
    });
    expect(diffResp.isError).not.toBe(true);
    const diffText = diffResp.content[0]!.text;
    expect(diffText).toContain('HEALTH DIFF (vs "pre-refactor"');
    expect(diffText).toContain('[SYNC_FORCED]');

    const diffEnv = diffResp.structuredContent as any;
    const diff = diffEnv.data.health.diff;
    expect(diff.unusedComponents.before).toBe(1);
    expect(diff.unusedComponents.after).toBe(0);
    expect(diff.unusedComponents.resolved).toContain('app/components/UnusedLegacyCard.vue#UnusedLegacyCard');
    expect(diff.extractionCandidates.before).toBe(1);
    expect(diff.extractionCandidates.after).toBe(0);
    expect(diff.extractionCandidates.resolved).toContain('app/pages/monolith.vue');

    // 4. Clear snapshot & verify NO_BASELINE_SNAPSHOT diagnostic on subsequent diff
    const cleared = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      snapshot: 'clear',
      snapshotLabel: 'pre-refactor',
    });
    expect(cleared.data.health?.snapshotCleared?.existed).toBe(true);

    const missingDiff = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      snapshot: 'diff',
      snapshotLabel: 'pre-refactor',
    });
    expect(missingDiff.data.health?.diff).toBeUndefined();
    expect(missingDiff.diagnostics.some((d) => d.code === 'NO_BASELINE_SNAPSHOT')).toBe(true);
  });

  test('7. Multi-framework parity: React/Next.js (.tsx), Svelte (.svelte), and Astro (.astro) support blockMetrics, templateOutline, and templateClones', async () => {
    const root = makeTempDir('strata-multiframework-parity-');
    writeFile(
      join(root, 'package.json'),
      JSON.stringify(
        {
          name: 'multi-fw-fixture',
          dependencies: { react: '^19.0.0', svelte: '^5.0.0', astro: '^5.0.0' },
        },
        null,
        2
      )
    );

    // 1. React / Next.js (.tsx): JSX blockMetrics + templateOutline + JSX structural clone
    const reactPage = (prefix: string) =>
      [
        `import React from 'react';`,
        `export function ${prefix}Page() {`,
        `  const ${prefix}Items = [{ id: 1, label: 'A', delta: '+5%', value: 100 }];`,
        `  const ${prefix}Open = false;`,
        `  const ${prefix}Step = 1;`,
        `  const on${prefix}Click = (id: number) => id;`,
        `  return (`,
        `    <div className="page-shell">`,
        `      <section className="grid grid-cols-4 gap-4">`,
        `        {${prefix}Items.map((item) => (`,
        `          <Card key={item.id}>`,
        `            <CardHeader>`,
        `              <CardTitle>{item.label}</CardTitle>`,
        `              <Badge variant="default">{item.delta}</Badge>`,
        `            </CardHeader>`,
        `            <CardContent>`,
        `              <div className="text-2xl">{item.value}</div>`,
        `              <div className="flex items-center">`,
        `                <Button variant="outline" onClick={() => on${prefix}Click(item.id)}>Open</Button>`,
        `                <Input value={item.label} />`,
        `              </div>`,
        `            </CardContent>`,
        `          </Card>`,
        `        ))}`,
        `      </section>`,
        `      {${prefix}Step === 1 && (`,
        `        <div className="step-one">`,
        ...Array.from({ length: 10 }, (_, i) => `          <p>Step line ${i}</p>`),
        `        </div>`,
        `      )}`,
        `      <Dialog open={${prefix}Open}>`,
        `        <DialogContent>Confirm</DialogContent>`,
        `      </Dialog>`,
        `    </div>`,
        `  );`,
        `}`,
      ].join('\n');

    writeFile(join(root, 'src', 'SalesPage.tsx'), reactPage('Sales'));
    writeFile(join(root, 'src', 'OrdersPage.tsx'), reactPage('Orders'));

    // 2. Svelte (.svelte): blockMetrics + templateOutline + Svelte structural clone
    const sveltePage = (prefix: string) =>
      [
        `<script lang="ts">`,
        `  let ${prefix}Rows = [{ id: 1, title: 'X', total: 42 }];`,
        `  let ${prefix}Open = false;`,
        `  let ${prefix}ShowDetails = true;`,
        `</script>`,
        `<div class="svelte-page">`,
        `  <section class="grid grid-cols-4">`,
        `    {#each ${prefix}Rows as row}`,
        `      <Card>`,
        `        <CardHeader>`,
        `          <CardTitle>{row.title}</CardTitle>`,
        `          <Badge variant="default">{row.total}</Badge>`,
        `        </CardHeader>`,
        `        <CardContent>`,
        `          <div class="flex">`,
        `            <Button variant="outline">View</Button>`,
        `            <Input bind:value={row.title} />`,
        `          </div>`,
        `        </CardContent>`,
        `      </Card>`,
        `    {/each}`,
        `  </section>`,
        `  {#if ${prefix}ShowDetails}`,
        `    <div class="details">`,
        ...Array.from({ length: 10 }, (_, i) => `      <p>Detail ${i}</p>`),
        `    </div>`,
        `  {/if}`,
        `  <Dialog open={${prefix}Open}>`,
        `    <DialogContent>Svelte Modal</DialogContent>`,
        `  </Dialog>`,
        `</div>`,
        `<style>`,
        `  .svelte-page { display: block; }`,
        `</style>`,
      ].join('\n');

    writeFile(join(root, 'src', 'BillingView.svelte'), sveltePage('billing'));
    writeFile(join(root, 'src', 'ReportsView.svelte'), sveltePage('reports'));

    // 3. Astro (.astro): blockMetrics + templateOutline
    writeFile(
      join(root, 'src', 'Landing.astro'),
      [
        '---',
        'const title = "Storefront";',
        'const featured = true;',
        '---',
        '<main>',
        '  <Dialog>',
        '    <div>Promo modal</div>',
        '  </Dialog>',
        '  <section>',
        ...Array.from({ length: 26 }, (_, i) => `    <p>Hero item ${i}</p>`),
        '  </section>',
        '</main>',
        '<style>',
        '  main { padding: 1rem; }',
        '</style>',
      ].join('\n')
    );

    // Inspect React .tsx
    const reactInspect = await inspectFile({
      workspaceRoot: root,
      path: 'src/SalesPage.tsx',
      sections: ['template_outline'],
      resolveTypes: false,
    });
    expect(reactInspect.data.blockMetrics!.templateLines).toBeGreaterThan(25);
    expect(reactInspect.data.blockMetrics!.scriptLines).toBeGreaterThan(5);
    const reactOutline = reactInspect.data.templateOutline ?? [];
    expect(reactOutline.some((i) => i.kind === 'overlay' && i.tag === 'Dialog' && i.condition?.includes('SalesOpen'))).toBe(true);
    expect(reactOutline.some((i) => i.kind === 'conditional' && i.condition?.includes('SalesStep === 1'))).toBe(true);

    // Inspect Svelte .svelte
    const svelteInspect = await inspectFile({
      workspaceRoot: root,
      path: 'src/BillingView.svelte',
      sections: ['template_outline'],
      resolveTypes: false,
    });
    expect(svelteInspect.data.blockMetrics!.scriptSetupLines).toBe(5);
    expect(svelteInspect.data.blockMetrics!.templateLines).toBeGreaterThan(20);
    expect(svelteInspect.data.blockMetrics!.styleLines).toBe(3);
    const svelteOutline = svelteInspect.data.templateOutline ?? [];
    expect(svelteOutline.some((i) => i.kind === 'overlay' && i.tag === 'Dialog')).toBe(true);
    expect(svelteOutline.some((i) => i.kind === 'conditional' && i.condition?.includes('billingShowDetails'))).toBe(true);

    // Inspect Astro .astro
    const astroInspect = await inspectFile({
      workspaceRoot: root,
      path: 'src/Landing.astro',
      sections: ['template_outline'],
      resolveTypes: false,
    });
    expect(astroInspect.data.blockMetrics!.scriptSetupLines).toBeGreaterThanOrEqual(2);
    expect(astroInspect.data.blockMetrics!.templateLines).toBeGreaterThan(25);
    expect(astroInspect.data.blockMetrics!.styleLines).toBeGreaterThanOrEqual(1);
    const astroOutline = astroInspect.data.templateOutline ?? [];
    expect(astroOutline.some((i) => i.kind === 'overlay' && i.tag === 'Dialog')).toBe(true);
    expect(astroOutline.some((i) => i.kind === 'section' && i.tag === 'section')).toBe(true);

    // Health templateClones detects BOTH React JSX clones and Svelte template clones
    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const clones = health.data.health?.templateClones ?? [];
    const reactClone = clones.find(
      (c) =>
        c.samples.some((s) => s.relPath === 'src/SalesPage.tsx') &&
        c.samples.some((s) => s.relPath === 'src/OrdersPage.tsx')
    );
    const svelteClone = clones.find(
      (c) =>
        c.samples.some((s) => s.relPath === 'src/BillingView.svelte') &&
        c.samples.some((s) => s.relPath === 'src/ReportsView.svelte')
    );
    expect(reactClone).toBeDefined();
    expect(reactClone!.confidence).toBe('high');
    expect(svelteClone).toBeDefined();
    expect(svelteClone!.confidence).toBe('high');
  });
});
