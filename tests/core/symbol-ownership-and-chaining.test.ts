import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  defaultWarmDbPool,
  inspectFile,
  mapWorkspace,
  queryGraph,
  readSlice,
  searchCode,
  SemanticProjectPool,
  syncWorkspaceV3,
} from '../../src/engine/v2';
import { ANALYSIS_FINGERPRINT } from '../../src/version';
import { formatWorkspaceMapText } from '../../src/tools/v2/formatter';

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

describe('P1 & P2: Per-Symbol Ownership, Accurate Columns, and Multi-Framework Chaining', () => {
  test('P1 & P2 (React/Next): preserves direct render ownership in multi-component files, memo/forwardRef, incremental sync, and renderedEdges', async () => {
    const root = createTempWorkspace('strata-p12-react-');
    const semanticPool = new SemanticProjectPool({ maxActiveProjects: 2 });

    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'visual-arch', dependencies: { react: '^18.3.0', next: '^15.0.0' } })
    );
    writeFile(root, 'next.config.mjs', 'export default {};\n');
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true, target: 'ES2022', moduleResolution: 'bundler' } })
    );

    writeFile(
      root,
      'src/components/canvas/SimulationToolbar.tsx',
      `import { memo } from 'react';
export const SimulationToolbar = memo(function SimulationToolbar() {
  return <div role="toolbar">Simulate</div>;
});
`
    );

    writeFile(
      root,
      'src/components/ui/Badges.tsx',
      `import { forwardRef } from 'react';
export const ForwardBadge = forwardRef<HTMLSpanElement, { label: string }>(({ label }, ref) => (
  <span ref={ref}>{label}</span>
));
export function ActionChip() {
  return <span>chip</span>;
}
`
    );

    // Multi-component file: private CanvasInner defined BEFORE exported ArchitectureCanvas
    const canvasPath = writeFile(
      root,
      'src/components/canvas/ArchitectureCanvas.tsx',
      `import { SimulationToolbar } from './SimulationToolbar';
import { ForwardBadge as AliasedBadge } from '../ui/Badges';
import * as UI from '../ui/Badges';

function CanvasInner() {
  return (
    <div>
      <SimulationToolbar />
      <AliasedBadge label="ok" />
    </div>
  );
}

export function ArchitectureCanvas() {
  const renderAccessory = () => <UI.ActionChip />;
  return (
    <section>
      <CanvasInner />
      {renderAccessory()}
    </section>
  );
}
`
    );

    writeFile(
      root,
      'src/App.tsx',
      `import { ArchitectureCanvas } from './components/canvas/ArchitectureCanvas';

function AppContent() {
  return (
    <main>
      <ArchitectureCanvas />
    </main>
  );
}

export default function App() {
  return <AppContent />;
}
`
    );

    await syncWorkspaceV3(root, { force: true });

    // 1. componentTree(AppContent, down): AppContent -> ArchitectureCanvas -> CanvasInner -> SimulationToolbar
    //    NEVER compressed as AppContent -> CanvasInner!
    const appTree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'down',
      target: { file: 'src/App.tsx', symbol: 'AppContent' },
      semanticPool,
    });
    expect(appTree.data.tree?.componentName).toBe('AppContent');
    const level1 = appTree.data.tree?.children ?? [];
    expect(level1.map((c) => c.componentName)).toEqual(['ArchitectureCanvas']);
    const archNode = level1[0]!;
    expect(archNode.evidence?.line).toBe(6);
    expect(archNode.evidence?.column).toBe(8);

    const level2Names = archNode.children.map((c) => c.componentName).sort();
    expect(level2Names).toEqual(['ActionChip', 'CanvasInner']);
    const innerNode = archNode.children.find((c) => c.componentName === 'CanvasInner')!;
    const level3Names = innerNode.children.map((c) => c.componentName).sort();
    expect(level3Names).toEqual(['ForwardBadge', 'SimulationToolbar']);

    // 2. componentTree(ArchitectureCanvas, down): root MUST be ArchitectureCanvas (not CanvasInner!)
    const archTree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'down',
      target: { file: 'src/components/canvas/ArchitectureCanvas.tsx', symbol: 'ArchitectureCanvas' },
      skipSync: true,
      semanticPool,
    });
    expect(archTree.data.tree?.componentName).toBe('ArchitectureCanvas');
    expect(archTree.data.tree?.children.map((c) => c.componentName).sort()).toEqual([
      'ActionChip',
      'CanvasInner',
    ]);

    // File-only target on ArchitectureCanvas.tsx also prefers exported ArchitectureCanvas over private CanvasInner
    const archFileTree = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'down',
      target: { file: 'src/components/canvas/ArchitectureCanvas.tsx' },
      skipSync: true,
      semanticPool,
    });
    expect(archFileTree.data.tree?.componentName).toBe('ArchitectureCanvas');

    // 3. callHierarchy(CanvasInner, both):
    //    - caller is ONLY ArchitectureCanvas (not AppContent!)
    //    - callees are ONLY CanvasInner's own SimulationToolbar & AliasedBadge (not CanvasInner itself!)
    //    - callee sourceRef belongs to ArchitectureCanvas.tsx (caller site), not target file!
    const innerCalls = await queryGraph({
      workspaceRoot: root,
      query: 'callHierarchy',
      direction: 'both',
      target: { file: 'src/components/canvas/ArchitectureCanvas.tsx', symbol: 'CanvasInner' },
      skipSync: true,
      semanticPool,
    });
    const items = innerCalls.data.items ?? [];
    const callers = items.filter((i) => i.kind.startsWith('caller:'));
    const callees = items.filter((i) => i.kind.startsWith('callee:'));
    expect(callers.length).toBe(1);
    expect(callers[0]!.ownerName).toBe('ArchitectureCanvas');
    expect(callers[0]!.line).toBe(18);
    expect(callers[0]!.column).toBe(8);

    expect(callees.map((c) => c.targetName).sort()).toEqual(['ForwardBadge', 'SimulationToolbar']);
    for (const callee of callees) {
      expect(callee.relPath).toBe('src/components/canvas/ArchitectureCanvas.tsx');
      expect(callee.ownerName).toBe('CanvasInner');
      expect(callee.column).toBeGreaterThan(1);
      // Verify sourceRef is valid and readable via readSlice
      const slice = await readSlice({ workspaceRoot: root, sourceRef: callee.sourceRef, skipSync: true });
      expect(slice.data.content.length).toBeGreaterThan(0);
    }

    // 4. inspectFile(ArchitectureCanvas.tsx) returns per-symbol contract.renderedEdges without N+1 search
    const inspected = await inspectFile({
      workspaceRoot: root,
      path: 'src/components/canvas/ArchitectureCanvas.tsx',
      skipSync: true,
      semanticPool,
    });
    const edges = inspected.data.contract?.renderedEdges ?? [];
    expect(edges.length).toBe(4);
    expect(edges.find((e) => e.targetName === 'SimulationToolbar')?.ownerName).toBe('CanvasInner');
    expect(edges.find((e) => e.targetName === 'ForwardBadge')?.ownerName).toBe('CanvasInner');
    expect(edges.find((e) => e.targetName === 'CanvasInner')?.ownerName).toBe('ArchitectureCanvas');
    expect(edges.find((e) => e.targetName === 'ActionChip')?.ownerName).toBe('renderAccessory');

    // 5. searchCode(componentUsage) returns exact column + owner/target symbolIds and chains to definition
    const usageRes = await searchCode({
      workspaceRoot: root,
      query: 'ArchitectureCanvas',
      kind: 'componentUsage',
      skipSync: true,
    });
    expect(usageRes.data.matches.length).toBe(1);
    const match = usageRes.data.matches[0]!;
    expect(match.line).toBe(6);
    expect(match.column).toBe(8);
    expect(match.ownerName).toBe('AppContent');
    expect(match.targetRelPath).toBe('src/components/canvas/ArchitectureCanvas.tsx');
    expect(match.targetSymbolId).toContain('#component:ArchitectureCanvas');

    const defRes = await queryGraph({
      workspaceRoot: root,
      query: 'definition',
      target: { file: match.filePath, line: match.line, column: match.column },
      skipSync: true,
      semanticPool,
    });
    expect(defRes.data.items?.[0]?.relPath).toBe('src/components/canvas/ArchitectureCanvas.tsx');
    expect(defRes.data.items?.[0]?.line).toBe(14);

    // 6. Partial incremental edit on target file (ArchitectureCanvas.tsx) must preserve incoming target_symbol_id!
    writeFile(
      root,
      'src/components/canvas/ArchitectureCanvas.tsx',
      `// edited target\n` +
        `import { SimulationToolbar } from './SimulationToolbar';
import { ForwardBadge as AliasedBadge } from '../ui/Badges';
import * as UI from '../ui/Badges';

function CanvasInner() {
  return (
    <div>
      <SimulationToolbar />
      <AliasedBadge label="ok" />
    </div>
  );
}

export function ArchitectureCanvas() {
  const renderAccessory = () => <UI.ActionChip />;
  return (
    <section>
      <CanvasInner />
      {renderAccessory()}
    </section>
  );
}
`
    );
    await syncWorkspaceV3(root); // non-forced incremental sync

    const appTreeAfterEdit = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'down',
      target: { file: 'src/App.tsx', symbol: 'AppContent' },
      skipSync: true,
      semanticPool,
    });
    expect(appTreeAfterEdit.data.tree?.children.map((c) => c.componentName)).toEqual([
      'ArchitectureCanvas',
    ]);
    expect(canvasPath.length).toBeGreaterThan(0);
  });

  test('P1 & P2 (Vue, Nuxt, Svelte, Astro): accurate componentUsage columns & definition/tree resolution across SFC frameworks', async () => {
    const semanticPool = new SemanticProjectPool({ maxActiveProjects: 3 });

    // A. Vue + Nuxt SFC (both PascalCase and kebab-case tags with indentation)
    const vueRoot = createTempWorkspace('strata-p12-vue-');
    writeFile(
      vueRoot,
      'package.json',
      JSON.stringify({ name: 'nuxt-app', dependencies: { nuxt: '^4.0.0', vue: '^3.5.0' } })
    );
    writeFile(vueRoot, 'nuxt.config.ts', 'export default defineNuxtConfig({});\n');
    writeFile(
      vueRoot,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', moduleResolution: 'bundler' } })
    );
    writeFile(
      vueRoot,
      'components/ActionCard.vue',
      `<script setup lang="ts">
defineProps<{ title: string }>();
</script>
<template><div>{{ title }}</div></template>
`
    );
    writeFile(
      vueRoot,
      'components/AutoBanner.vue',
      `<script setup lang="ts">
defineProps<{ message: string }>();
</script>
<template><aside>{{ message }}</aside></template>
`
    );
    writeFile(
      vueRoot,
      'pages/index.vue',
      `<script setup lang="ts">
import ActionCard from '../components/ActionCard.vue';
</script>
<template>
  <main>
      <ActionCard title="Hello" />
      <action-card title="Kebab" />
      <AutoBanner message="Auto" />
  </main>
</template>
`
    );
    await syncWorkspaceV3(vueRoot, { force: true });

    const vueUsages = await searchCode({
      workspaceRoot: vueRoot,
      query: 'ActionCard',
      kind: 'componentUsage',
      skipSync: true,
    });
    expect(vueUsages.data.matches.length).toBe(2);
    for (const m of vueUsages.data.matches) {
      expect(m.column).toBe(8);
      expect(m.ownerName).toBe('index');
      expect(m.targetSymbolId).toContain('#component:ActionCard');
      const def = await queryGraph({
        workspaceRoot: vueRoot,
        query: 'definition',
        target: { file: m.filePath, line: m.line, column: m.column },
        skipSync: true,
        semanticPool,
      });
      expect(def.data.items?.[0]?.relPath).toBe('components/ActionCard.vue');
    }

    const nuxtAutoUsages = await searchCode({
      workspaceRoot: vueRoot,
      query: 'AutoBanner',
      kind: 'componentUsage',
      skipSync: true,
    });
    expect(nuxtAutoUsages.data.matches.length).toBe(1);
    const autoMatch = nuxtAutoUsages.data.matches[0]!;
    expect(autoMatch.column).toBe(8);
    const autoDef = await queryGraph({
      workspaceRoot: vueRoot,
      query: 'definition',
      target: { file: autoMatch.filePath, line: autoMatch.line, column: autoMatch.column },
      skipSync: true,
      semanticPool,
    });
    expect(autoDef.data.items?.[0]?.relPath).toBe('components/AutoBanner.vue');

    // B. Svelte SFC
    const svelteRoot = createTempWorkspace('strata-p12-svelte-');
    writeFile(
      svelteRoot,
      'package.json',
      JSON.stringify({ name: 'svelte-app', dependencies: { svelte: '^5.0.0' } })
    );
    writeFile(
      svelteRoot,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', moduleResolution: 'bundler' } })
    );
    writeFile(
      svelteRoot,
      'src/components/SvelteBadge.svelte',
      `<script lang="ts">
  export let label = 'ok';
</script>
<span>{label}</span>
`
    );
    writeFile(
      svelteRoot,
      'src/App.svelte',
      `<script lang="ts">
  import SvelteBadge from './components/SvelteBadge.svelte';
</script>
<main>
      <SvelteBadge label="hi" />
</main>
`
    );
    await syncWorkspaceV3(svelteRoot, { force: true });

    const svelteUsages = await searchCode({
      workspaceRoot: svelteRoot,
      query: 'SvelteBadge',
      kind: 'componentUsage',
      skipSync: true,
    });
    expect(svelteUsages.data.matches.length).toBe(1);
    const svelteMatch = svelteUsages.data.matches[0]!;
    expect(svelteMatch.line).toBe(5);
    expect(svelteMatch.column).toBe(8);
    expect(svelteMatch.ownerName).toBe('App');
    expect(svelteMatch.targetSymbolId).toContain('#component:SvelteBadge');

    const svelteDef = await queryGraph({
      workspaceRoot: svelteRoot,
      query: 'definition',
      target: { file: svelteMatch.filePath, line: svelteMatch.line, column: svelteMatch.column },
      skipSync: true,
      semanticPool,
    });
    expect(svelteDef.data.items?.[0]?.relPath).toBe('src/components/SvelteBadge.svelte');

    const svelteTree = await queryGraph({
      workspaceRoot: svelteRoot,
      query: 'componentTree',
      direction: 'down',
      target: { file: 'src/App.svelte' },
      skipSync: true,
      semanticPool,
    });
    expect(svelteTree.data.tree?.children.map((c) => c.componentName)).toEqual(['SvelteBadge']);

    // C. Astro SFC + React Island
    const astroRoot = createTempWorkspace('strata-p12-astro-');
    writeFile(
      astroRoot,
      'package.json',
      JSON.stringify({ name: 'astro-app', dependencies: { astro: '^5.0.0', react: '^18.3.0' } })
    );
    writeFile(astroRoot, 'astro.config.mjs', 'export default {};\n');
    writeFile(
      astroRoot,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true, target: 'ES2022', moduleResolution: 'bundler' } })
    );
    writeFile(
      astroRoot,
      'src/components/InteractiveWidget.tsx',
      `export function InnerPanel() { return <div>panel</div>; }
export function InteractiveWidget() { return <InnerPanel />; }
`
    );
    writeFile(
      astroRoot,
      'src/pages/index.astro',
      `---
import { InteractiveWidget } from '../components/InteractiveWidget';
---
<main>
        <InteractiveWidget client:load />
</main>
`
    );
    await syncWorkspaceV3(astroRoot, { force: true });

    const astroUsages = await searchCode({
      workspaceRoot: astroRoot,
      query: 'InteractiveWidget',
      kind: 'componentUsage',
      skipSync: true,
    });
    expect(astroUsages.data.matches.length).toBe(1);
    const astroMatch = astroUsages.data.matches[0]!;
    expect(astroMatch.line).toBe(5);
    expect(astroMatch.column).toBe(10);
    expect(astroMatch.ownerName).toBe('index');
    expect(astroMatch.targetSymbolId).toContain('#component:InteractiveWidget');

    const astroDef = await queryGraph({
      workspaceRoot: astroRoot,
      query: 'definition',
      target: { file: astroMatch.filePath, line: astroMatch.line, column: astroMatch.column },
      skipSync: true,
      semanticPool,
    });
    expect(astroDef.data.items?.[0]?.relPath).toBe('src/components/InteractiveWidget.tsx');

    const astroTree = await queryGraph({
      workspaceRoot: astroRoot,
      query: 'componentTree',
      direction: 'down',
      target: { file: 'src/pages/index.astro' },
      skipSync: true,
      semanticPool,
    });
    expect(astroTree.data.tree?.children.map((c) => c.componentName)).toEqual(['InteractiveWidget']);
    expect(astroTree.data.tree?.children[0]?.children.map((c) => c.componentName)).toEqual([
      'InnerPanel',
    ]);
  });

  test('3-Layer Versioning & Revision: engine_fingerprint auto-rebuilds without dropping meta, workspaceRevision aligns across all 5 services, and STALE_CURSOR flags revision skew', async () => {
    const root = createTempWorkspace('strata-rev-engine-');
    const semanticPool = new SemanticProjectPool({ maxActiveProjects: 2 });

    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'rev-app', dependencies: { react: '^18.3.0' } })
    );
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true } })
    );
    const cardV1 = `export function BadgeOne() { return <span>1</span>; }
export function BadgeTwo() { return <span>2</span>; }
`;
    writeFile(root, 'src/Badges.tsx', cardV1);
    writeFile(
      root,
      'src/App.tsx',
      `import { BadgeOne, BadgeTwo } from './Badges';
export function App() {
  return <div><BadgeOne /><BadgeTwo /></div>;
}
`
    );

    // 1. Initial sync sets engine_fingerprint & workspaceRevision
    const sync1 = await syncWorkspaceV3(root);
    expect(sync1.workspaceRevision).toMatch(/^rev:1:[a-f0-9]{8}$/);

    // No-op sync keeps workspaceRevision identical
    const syncNoop = await syncWorkspaceV3(root);
    expect(syncNoop.workspaceRevision).toBe(sync1.workspaceRevision);

    // Save a health snapshot in SQLite meta, then simulate stale engine_fingerprint
    await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      snapshot: 'save',
      snapshotLabel: 'v1-baseline',
      skipSync: true,
    });
    const db = defaultWarmDbPool.get(root);
    const storedFp = (
      db.query("SELECT value FROM meta WHERE key = 'engine_fingerprint'").get() as { value: string } | null
    )?.value;
    expect(storedFp).toBe(ANALYSIS_FINGERPRINT);

    db.run("UPDATE meta SET value = 'stale-engine-fingerprint' WHERE key = 'engine_fingerprint'");
    const syncAfterEngineUpgrade = await syncWorkspaceV3(root); // NOT forced!
    expect(syncAfterEngineUpgrade.mode).toBe('full');
    expect(syncAfterEngineUpgrade.workspaceRevision).toMatch(/^rev:2:[a-f0-9]{8}$/);
    const upgradedFp = (
      db.query("SELECT value FROM meta WHERE key = 'engine_fingerprint'").get() as { value: string } | null
    )?.value;
    expect(upgradedFp).toBe(ANALYSIS_FINGERPRINT);

    // Saved health snapshot in meta was NOT wiped by engine_fingerprint rebuild!
    const diffRes = await mapWorkspace({
      workspaceRoot: root,
      view: 'health',
      snapshot: 'diff',
      snapshotLabel: 'v1-baseline',
      skipSync: true,
    });
    expect(diffRes.diagnostics.some((d) => d.code === 'NO_BASELINE_SNAPSHOT')).toBe(false);

    // 2. All 5 services return the exact same workspaceRevision (including text formatter footer)
    const rev = syncAfterEngineUpgrade.workspaceRevision!;
    const mapRes = await mapWorkspace({ workspaceRoot: root, view: 'overview', skipSync: true });
    const inspectRes = await inspectFile({
      workspaceRoot: root,
      path: 'src/App.tsx',
      skipSync: true,
      semanticPool,
    });
    const graphRes = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      direction: 'down',
      target: { file: 'src/App.tsx' },
      skipSync: true,
      semanticPool,
    });
    const searchRes = await searchCode({
      workspaceRoot: root,
      query: 'Badge',
      kind: 'symbol',
      limit: 1,
      skipSync: true,
    });
    const sliceRes = await readSlice({
      workspaceRoot: root,
      sourceRef: inspectRes.data.outline![0]!.sourceRef,
      skipSync: true,
    });

    expect(mapRes.workspaceRevision).toBe(rev);
    expect(inspectRes.workspaceRevision).toBe(rev);
    expect(graphRes.workspaceRevision).toBe(rev);
    expect(searchRes.workspaceRevision).toBe(rev);
    expect(sliceRes.workspaceRevision).toBe(rev);
    expect(formatWorkspaceMapText(mapRes)).toContain(`REVISION: ${rev}`);
    expect(searchRes.pagination?.nextCursor).toBe(`o_1@${rev}`);

    // 3. Monotonic revision across A -> B -> A edits + STALE_CURSOR detection
    const oldCursor = searchRes.pagination!.nextCursor!;
    writeFile(
      root,
      'src/Badges.tsx',
      `export function BadgeOne() { return <span>changed</span>; }
export function BadgeTwo() { return <span>2</span>; }
`
    );
    const syncB = await syncWorkspaceV3(root);
    expect(syncB.workspaceRevision).toMatch(/^rev:3:[a-f0-9]{8}$/);
    expect(syncB.workspaceRevision).not.toBe(rev);

    const stalePage = await searchCode({
      workspaceRoot: root,
      query: 'Badge',
      kind: 'symbol',
      limit: 1,
      cursor: oldCursor,
      skipSync: true,
    });
    expect(stalePage.workspaceRevision).toBe(syncB.workspaceRevision);
    expect(stalePage.diagnostics.some((d) => d.code === 'STALE_CURSOR')).toBe(true);

    // Reverting back to cardV1 (B -> A) still advances epoch monotonically (rev:4:...)
    writeFile(root, 'src/Badges.tsx', cardV1);
    const syncA2 = await syncWorkspaceV3(root);
    expect(syncA2.workspaceRevision).toMatch(/^rev:4:[a-f0-9]{8}$/);
  });
});
