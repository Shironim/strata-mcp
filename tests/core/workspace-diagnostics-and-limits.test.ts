import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createStrataEngine,
  defaultWarmDbPool,
  inspectFile,
  mapWorkspace,
  queryGraph,
  searchCode,
  SemanticProjectPool,
  ValidationError,
} from '../../src/engine/v2';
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

describe('Audit Improvements: Slice 1 (outline vs template_outline), Slice 2 (callHierarchy), Slice 3 (health signals)', () => {
  test('Slice 1: inspect_file decouples outline from template_outline and keeps large React components under 16KB', async () => {
    const root = createTempWorkspace('strata-slice1-outline-');
    const semanticPool = new SemanticProjectPool({ maxActiveProjects: 2 });

    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'slice1-app', dependencies: { react: '^18.3.0' } })
    );
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          jsx: 'react-jsx',
          strict: true,
          target: 'ES2022',
          moduleResolution: 'bundler',
        },
      })
    );
    writeFile(
      root,
      'src/NodeCard.tsx',
      `export function NodeCard({ title }: { title: string }) {\n  return <div>{title}</div>;\n}\n`
    );

    // Build a ~550-line React component with 45 >=9-line JSX conditional landmarks + realistic child renders.
    // Previously, requesting `outline` auto-injected up to 40 `templateOutline` items and bloated past 16KB.
    const jsxSections = Array.from({ length: 45 }, (_, i) => {
      const childTag = i < 6 ? `\n            <NodeCard title="Panel ${i}" />` : '\n            <div className="empty-state">Empty</div>';
      return `        {activeTab === 'tab${i}' && (
          <section className="panel-${i}" aria-label="Panel ${i}">${childTag}
            <header>
              <h3>Section ${i}</h3>
            </header>
            <div className="body">
              {items.map((item) => <span key={item}>{item}</span>)}
            </div>
          </section>
        )}`;
    }).join('\n');

    writeFile(
      root,
      'src/LargeGraphView.tsx',
      `import { useState } from 'react';
import { NodeCard } from './NodeCard';

export interface LargeGraphViewProps {
  items: string[];
  activeTab: string;
}

export function LargeGraphView({ items, activeTab }: LargeGraphViewProps) {
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <div onClick={() => setSelected(null)}>
${jsxSections}
    </div>
  );
}
`
    );

    const engine = createStrataEngine({ root, semanticPool });
    try {
      const defaultInspect = await engine.inspectFile({
        path: 'src/LargeGraphView.tsx',
        sections: ['outline', 'contract', 'boundaries'],
      });
      expect(defaultInspect.data.outline?.length).toBeGreaterThan(0);
      expect(defaultInspect.data.templateOutline).toBeUndefined();
      expect(defaultInspect.data.blockMetrics?.totalLines).toBeGreaterThan(200);
      expect(defaultInspect.data.blockMetrics?.templateLines).toBeGreaterThan(150);

      // Must fit cleanly inside default 16KB MCP response budget
      const server = createMcpServer();
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(sTransport), client.connect(cTransport)]);
      try {
        const mcpDefault = await client.callTool({
          name: 'inspect_file',
          arguments: {
            workspace_path: root,
            file_path: 'src/LargeGraphView.tsx',
            sections: ['outline', 'contract', 'boundaries'],
            format: 'json',
          },
        });
        expect(mcpDefault.isError).toBeFalsy();
        // Refactor 4: non-UI format='json' omits duplicate structuredContent unless include_structured=true
        expect((mcpDefault as any).structuredContent).toBeUndefined();
        const parsed = JSON.parse((mcpDefault.content[0] as { text: string }).text);
        expect(parsed.data.templateOutline).toBeUndefined();
        expect(parsed.data.outline.length).toBeGreaterThan(0);
        expect(parsed.data.contract.renderedEdges.length).toBeGreaterThan(0);

        const mcpWithStructured = await client.callTool({
          name: 'inspect_file',
          arguments: {
            workspace_path: root,
            file_path: 'src/LargeGraphView.tsx',
            sections: ['outline', 'contract'],
            format: 'json',
            include_structured: true,
          },
        });
        expect(mcpWithStructured.isError).toBeFalsy();
        expect((mcpWithStructured as any).structuredContent?.data?.outline?.length).toBeGreaterThan(0);

        const mcpTpl = await client.callTool({
          name: 'inspect_file',
          arguments: {
            workspace_path: root,
            file_path: 'src/LargeGraphView.tsx',
            sections: ['template_outline'],
            format: 'json',
          },
        });
        expect(mcpTpl.isError).toBeFalsy();
        const parsedTpl = JSON.parse((mcpTpl.content[0] as { text: string }).text);
        expect(parsedTpl.data.outline).toBeUndefined();
        expect(parsedTpl.data.templateOutline.length).toBeGreaterThan(0);
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    } finally {
      engine.dispose();
    }
  });

  test('Slice 2: call_hierarchy prioritizes internal workspace callees, supports internalOnly and groupBy=target', async () => {
    const root = createTempWorkspace('strata-slice2-callgraph-');
    const semanticPool = new SemanticProjectPool({ maxActiveProjects: 2 });

    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'slice2-callgraph', dependencies: { react: '^18.3.0' } })
    );
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          jsx: 'react-jsx',
          strict: true,
          target: 'ES2022',
          moduleResolution: 'bundler',
        },
      })
    );
    writeFile(
      root,
      'src/layout.ts',
      `export function computeHierarchicalLayout(count: number) {\n  return { count };\n}\nexport function formatNodeLabel(name: string) {\n  return name.trim();\n}\n`
    );
    writeFile(
      root,
      'src/View.tsx',
      `import { useState, useCallback, useEffect } from 'react';
import { computeHierarchicalLayout, formatNodeLabel } from './layout';

export function GraphView() {
  const [a, setA] = useState(1);
  const [b, setB] = useState(2);
  const [c, setC] = useState(3);
  const [d, setD] = useState(4);
  const onClick = useCallback(() => setA((x) => x + 1), []);
  useEffect(() => {
    setB(a + c + d);
  }, [a, c, d]);

  const layout = computeHierarchicalLayout(a);
  const label1 = formatNodeLabel('alpha');
  const label2 = formatNodeLabel('beta');
  const label3 = formatNodeLabel('gamma');
  return <button onClick={onClick}>{layout.count}-{label1}-{label2}-{label3}-{b}</button>;
}
`
    );

    // 1. Default down ordering puts internal workspace callees BEFORE external hooks (even though hooks are at lines 5-12)
    const defaultDown = await queryGraph({
      workspaceRoot: root,
      query: 'callHierarchy',
      direction: 'down',
      target: { file: 'src/View.tsx', symbol: 'GraphView' },
      semanticPool,
    });
    const items = defaultDown.data.items ?? [];
    expect(items.length).toBeGreaterThanOrEqual(8);
    const firstNonInternalIdx = items.findIndex((i) => !i.targetRelPath);
    const lastInternalIdx = items.reduce((acc, item, idx) => (item.targetRelPath ? idx : acc), -1);
    expect(lastInternalIdx).toBeGreaterThanOrEqual(0);
    expect(firstNonInternalIdx).toBeGreaterThan(lastInternalIdx);
    expect(items.slice(0, lastInternalIdx + 1).map((i) => i.targetName)).toContain(
      'computeHierarchicalLayout'
    );

    // 2. scope.internalOnly excludes external calls like useState/useCallback/useEffect
    const internalOnlyRes = await queryGraph({
      workspaceRoot: root,
      query: 'callHierarchy',
      direction: 'down',
      target: { file: 'src/View.tsx', symbol: 'GraphView' },
      scope: { internalOnly: true },
      semanticPool,
    });
    const internalItems = internalOnlyRes.data.items ?? [];
    expect(internalItems.length).toBe(4);
    expect(internalItems.every((i) => Boolean(i.targetRelPath))).toBe(true);

    // 3. groupBy='target' aggregates repeated calls to formatNodeLabel and useState
    const groupedRes = await queryGraph({
      workspaceRoot: root,
      query: 'callHierarchy',
      direction: 'down',
      target: { file: 'src/View.tsx', symbol: 'GraphView' },
      groupBy: 'target',
      semanticPool,
    });
    const grouped = groupedRes.data.items ?? [];
    const formatItem = grouped.find((i) => i.targetName === 'formatNodeLabel');
    expect(formatItem).toBeDefined();
    expect(formatItem?.callCount).toBe(3);
    expect(formatItem?.lines?.length).toBe(3);

    const useStateItem = grouped.find((i) => i.targetName === 'useState');
    expect(useStateItem).toBeDefined();
    expect(useStateItem?.callCount).toBe(4);
    expect(useStateItem?.lines).toEqual([5, 6, 7, 8]);

    // 4. Invalid groupBy fails loudly with ValidationError
    await expect(
      queryGraph({
        workspaceRoot: root,
        query: 'callHierarchy',
        direction: 'down',
        target: { file: 'src/View.tsx', symbol: 'GraphView' },
        groupBy: 'invalid_mode' as any,
        semanticPool,
      })
    ).rejects.toThrow(ValidationError);

    // 5. MCP protocol round-trip with snake_case params (scope.internal_only & group_by)
    const server = createMcpServer();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(sTransport), client.connect(cTransport)]);
    try {
      const mcpRes = await client.callTool({
        name: 'query_graph',
        arguments: {
          root,
          query: 'call_hierarchy',
          direction: 'down',
          target: { file: 'src/View.tsx', symbol: 'GraphView' },
          scope: { internal_only: true },
          group_by: 'target',
          format: 'json',
        },
      });
      expect(mcpRes.isError).toBeFalsy();
      const parsed = JSON.parse((mcpRes.content[0] as { text: string }).text);
      expect(parsed.data.items.length).toBe(2);
      const formatNode = parsed.data.items.find((i: any) => i.targetName === 'formatNodeLabel');
      expect(formatNode.callCount).toBe(3);
      expect(formatNode.lines).toEqual([15, 16, 17]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test('Slice 3: map_workspace(view="health") detects orphanFiles, couplingHotspots, and circularDependencies accurately', async () => {
    const root = createTempWorkspace('strata-slice3-health-');

    writeFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'slice3-health-app',
        exports: { '.': './src/publicApi.ts' },
        dependencies: { react: '^18.3.0' },
      })
    );
    writeFile(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          jsx: 'react-jsx',
          strict: true,
          target: 'ES2022',
          moduleResolution: 'bundler',
        },
      })
    );

    // Entrypoint / public export / test must NOT be flagged as orphanFiles
    writeFile(root, 'src/main.tsx', `import { AppPage } from './pages/AppPage';\nexport const mount = AppPage;\n`);
    writeFile(root, 'src/publicApi.ts', `export const VERSION = '1.0.0';\n`);
    writeFile(root, 'src/orphanHelper.test.ts', `export const testHelper = () => 1;\n`);

    // Real orphan utility file (non-component, non-entrypoint, zero incoming edges)
    writeFile(root, 'src/legacyUnusedHelper.ts', `export function deadUtility(x: number) { return x * 2; }\n`);

    // Runtime circular dependency: cycleA.ts <-> cycleB.ts
    writeFile(
      root,
      'src/cycleA.ts',
      `import { bValue } from './cycleB';\nexport function aValue() { return bValue() + 1; }\n`
    );
    writeFile(
      root,
      'src/cycleB.ts',
      `import { aValue } from './cycleA';\nexport function bValue() { return aValue() + 1; }\n`
    );

    // Type-only cycle: typeA.ts <-> typeB.ts (must be ignored by circularDependencies)
    writeFile(
      root,
      'src/typeA.ts',
      `import type { TypeB } from './typeB';\nexport interface TypeA { b?: TypeB; }\n`
    );
    writeFile(
      root,
      'src/typeB.ts',
      `import type { TypeA } from './typeA';\nexport interface TypeB { a?: TypeA; }\n`
    );

    // High fan-in hub shared by 8 leaf consumers
    writeFile(root, 'src/sharedCore.ts', `export function coreFn(v: string) { return v.toUpperCase(); }\n`);
    const leafImports = Array.from({ length: 8 }, (_, i) => {
      writeFile(
        root,
        `src/leaf${i}.ts`,
        `import { coreFn } from './sharedCore';\nexport const leaf${i} = () => coreFn('${i}');\n`
      );
      return `import { leaf${i} } from '../leaf${i}';`;
    }).join('\n');

    writeFile(
      root,
      'src/pages/AppPage.tsx',
      `${leafImports}\nimport { aValue } from '../cycleA';\nimport type { TypeA } from '../typeA';\nexport function AppPage(_props: { t?: TypeA }) {\n  return <div>{leaf0()}-{aValue()}</div>;\n}\n`
    );

    const health1 = await mapWorkspace({ workspaceRoot: root, view: 'health', snapshot: 'save' });
    const h = health1.data.health!;

    // 1. Orphan files: includes legacyUnusedHelper.ts, excludes main.tsx, publicApi.ts, *.test.ts, AppPage.tsx
    const orphanPaths = (h.orphanFiles ?? []).map((o) => o.relPath);
    expect(orphanPaths).toContain('src/legacyUnusedHelper.ts');
    expect(orphanPaths).not.toContain('src/main.tsx');
    expect(orphanPaths).not.toContain('src/publicApi.ts');
    expect(orphanPaths).not.toContain('src/orphanHelper.test.ts');
    expect(orphanPaths).not.toContain('src/pages/AppPage.tsx');

    // 2. Coupling hotspots: sharedCore.ts (fanIn=8) and AppPage.tsx (fanOut>=9)
    const hotspotMap = new Map((h.couplingHotspots ?? []).map((item) => [item.relPath, item]));
    const sharedCore = hotspotMap.get('src/sharedCore.ts');
    expect(sharedCore).toBeDefined();
    expect(sharedCore?.role).toBe('high-fan-in');
    expect(sharedCore?.fanIn).toBe(8);
    expect(sharedCore?.instability).toBe(0);

    const appPageHotspot = hotspotMap.get('src/pages/AppPage.tsx');
    expect(appPageHotspot).toBeDefined();
    expect(appPageHotspot?.role).toBe('high-fan-out');
    expect(appPageHotspot?.fanOut).toBeGreaterThanOrEqual(8);

    // 3. Circular dependencies: detects cycleA <-> cycleB, ignores typeA <-> typeB
    const cycles = h.circularDependencies ?? [];
    expect(cycles.length).toBe(1);
    expect(cycles[0]?.cycle).toEqual(['src/cycleA.ts', 'src/cycleB.ts']);
    expect(cycles[0]?.length).toBe(2);
    expect(cycles[0]?.severity).toBe('high');
    expect(cycles[0]?.edgeKinds).toContain('imports');

    // 4. Budget trimming guard on heavy health view handles orphanFiles/couplingHotspots/circularDependencies
    const heavyHealth = structuredClone(health1);
    heavyHealth.data.health!.orphanFiles = Array.from({ length: 30 }, (_, i) => ({
      packageKey: '.',
      filePath: `${root}/src/orphan${i}.ts`,
      relPath: `src/orphan${i}.ts`,
      framework: 'react',
      lineCount: 40 + i,
      primarySymbol: `orphanHelper${i}`,
      reason: 'No incoming import, re-export, render, call, or state edge found from other workspace files.',
      confidence: 'medium' as const,
    }));
    const fitted = fitEnvelopeResponseToBudget(heavyHealth, 'json', formatWorkspaceMapText, {
      maxBytes: 16384,
      includeStructured: true,
    });
    expect(Buffer.byteLength(JSON.stringify(fitted), 'utf8')).toBeLessThanOrEqual(16384);
    expect((fitted.structuredContent as any).data.health.orphanFiles.length).toBeLessThan(30);

    // 5. Resolve orphan + break cycle and verify snapshot diff reports resolution
    writeFile(
      root,
      'src/cycleB.ts',
      `export function bValue() { return 42; }\n`
    );
    writeFile(
      root,
      'src/main.tsx',
      `import { AppPage } from './pages/AppPage';\nimport { deadUtility } from './legacyUnusedHelper';\nexport const mount = [AppPage, deadUtility];\n`
    );

    const health2 = await mapWorkspace({ workspaceRoot: root, view: 'health', snapshot: 'diff' });
    const diff = health2.data.health?.diff;
    expect(diff?.orphanFiles?.resolved).toContain('src/legacyUnusedHelper.ts');
    expect(diff?.circularDependencies?.resolved).toContain('src/cycleA.ts -> src/cycleB.ts');
  });

  test('Refactor 3: searchCode(kind="text") async batched reads and offset snippets preserve exact matches and aggregates', async () => {
    const root = createTempWorkspace('strata-refactor3-textsearch-');
    writeFile(root, 'package.json', JSON.stringify({ name: 'text-search-app', dependencies: { react: '^18.3.0' } }));
    for (let i = 0; i < 40; i++) {
      writeFile(
        root,
        `src/mod${String(i).padStart(2, '0')}.ts`,
        `export const header${i} = 'ok';\nexport const token${i} = 'STRATA_NEEDLE_${i}';\nexport const tail${i} = true;\n`
      );
    }

    const literalRes = await searchCode({
      workspaceRoot: root,
      query: 'STRATA_NEEDLE_',
      kind: 'text',
      limit: 50,
    });
    expect(literalRes.data.matches.length).toBe(40);
    expect(literalRes.data.matches[0]?.relPath).toBe('src/mod00.ts');
    expect(literalRes.data.matches[0]?.line).toBe(2);
    expect(literalRes.data.matches[0]?.snippet).toContain('STRATA_NEEDLE_0');
    expect(literalRes.data.matches[0]?.sourceRef).toMatch(/^ref:[a-f0-9]{8}:\d+-\d+@.+$/);

    const aggRes = await searchCode({
      workspaceRoot: root,
      query: 'STRATA_NEEDLE_\\d+',
      kind: 'text',
      regex: true,
      aggregateOnly: true,
    });
    expect(aggRes.data.summary?.totalHits).toBe(40);
    expect(aggRes.data.summary?.totalFiles).toBe(40);
  });
});

test('explicit slices reject starts beyond EOF and clip an oversized end', async () => {
  const root = createTempWorkspace('strata-slice-eof-');
  writeFile(root, 'src/test.ts', 'first\nlast');
  writeFile(root, 'src/empty.ts', '');
  const engine = createStrataEngine({ root });
  await expect(engine.readSlice({ path: 'src/test.ts', lines: [3, 4] })).rejects.toThrow(/line/i);
  expect((await engine.readSlice({ path: 'src/test.ts', lines: [2, 99] })).data)
    .toMatchObject({ startLine: 2, endLine: 2 });
  expect((await engine.readSlice({ path: 'src/empty.ts', lines: [1, 1] })).data)
    .toMatchObject({ startLine: 1, endLine: 1, content: '1: ' });
  await expect(engine.readSlice({ path: 'src/empty.ts', lines: [2, 2] })).rejects.toThrow(/line/i);
});

test('literal case-insensitive search uses original source coordinates after İ', async () => {
  const root = createTempWorkspace('strata-search-unicode-');
  const code = '// İ A\nA\n';
  writeFile(root, 'src/test.ts', code);
  const result = await searchCode({ workspaceRoot: root, kind: 'text', query: 'a' });
  expect(result.data.matches.map(item => [item.line, item.column, item.sourceRef?.split('@')[0].split(':').at(-1)])).toEqual([
    [1, 6, '5-6'], [2, 1, '7-8'],
  ]);
});

test('path prefix treats SQL wildcard characters literally across search and map', async () => {
  const root = createTempWorkspace('strata-search-prefix-');
  for (const folder of ['foo_bar', 'fooXbar', 'foo%bar']) {
    writeFile(root, 'src/' + folder + '/item.ts', 'export const needle = 1;');
  }
  for (const folder of ['foo_bar', 'foo%bar']) {
    const pathPrefix = 'src/' + folder + '/';
    for (const kind of ['text', 'symbol'] as const) {
      const result = await searchCode({ workspaceRoot: root, kind, query: 'needle', pathPrefix });
      expect(result.data.matches.map(item => item.relPath)).toEqual([pathPrefix + 'item.ts']);
    }
    const result = await mapWorkspace({ workspaceRoot: root, view: 'files', pathPrefix });
    expect(JSON.stringify(result.data)).toContain(pathPrefix + 'item.ts');
    expect(JSON.stringify(result.data)).not.toContain('fooXbar/item.ts');
  }
});
