import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeImpactQuery } from '../../src/engine/v2/graph-queries/impact';
import { createLocationItemBuilder } from '../../src/engine/v2/graph-queries/shared';
import type { GraphQueryContext } from '../../src/engine/v2/graph-queries/types';
import { discoverWorkspacePackages } from '../../src/engine/workspace-packages';
import { formatWorkspaceMapText } from '../../src/tools/v2/formatters/workspace-map';

describe('file-level impact aggregation, JS framework detection, and file_tpl labeling', () => {
  it('aggregates file-level import consumers when query_graph(impact) is called with file only', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE packages (id INTEGER PRIMARY KEY, package_key TEXT NOT NULL);
      CREATE TABLE files (id INTEGER PRIMARY KEY, package_id INTEGER, path TEXT NOT NULL, rel_path TEXT NOT NULL, content_hash TEXT);
      CREATE TABLE symbols (id INTEGER PRIMARY KEY, file_id INTEGER, symbol_uid TEXT, name TEXT, kind TEXT);
      CREATE TABLE symbol_edges (
        id INTEGER PRIMARY KEY,
        source_file_id INTEGER,
        source_symbol_id INTEGER,
        target_file_id INTEGER,
        target_symbol_id INTEGER,
        target_name TEXT,
        edge_kind TEXT,
        line_number INTEGER,
        start_offset INTEGER,
        end_offset INTEGER,
        is_dynamic INTEGER DEFAULT 0,
        payload_json TEXT,
        confidence TEXT
      );
      INSERT INTO packages (id, package_key) VALUES (1, '.');
      INSERT INTO files (id, package_id, path, rel_path, content_hash) VALUES
        (1, 1, '/repo/api.ts', 'api.ts', 'h1'),
        (2, 1, '/repo/PageA.tsx', 'PageA.tsx', 'h2'),
        (3, 1, '/repo/PageB.tsx', 'PageB.tsx', 'h3');
      INSERT INTO symbols (id, file_id, symbol_uid, name, kind) VALUES
        (1, 1, 'api.ts#helper', 'helper', 'function');
      INSERT INTO symbol_edges (source_file_id, target_file_id, target_name, edge_kind, line_number, start_offset, end_offset, confidence) VALUES
        (2, 1, './api', 'imports', 1, 0, 20, 'syntax'),
        (3, 1, './api', 'imports', 2, 0, 20, 'syntax');
    `);

    const ctx: GraphQueryContext = {
      db,
      absRoot: '/repo',
      requestedRoot: '/repo',
      request: {
        workspaceRoot: '/repo',
        query: 'impact',
        target: { file: 'api.ts' },
        direction: 'up',
      },
      semanticPool: {
        findReferencesAtOffset: () => {
          throw new Error('should not invoke semantic pool for file-only impact');
        },
      } as unknown as GraphQueryContext['semanticPool'],
      limit: 50,
      omissions: [],
      diagnostics: [],
      workspaceRevision: 'rev:1:test',
      builder: createLocationItemBuilder(db, '/repo'),
    };

    const env = executeImpactQuery(ctx, {
      fileId: 1,
      filePath: '/repo/api.ts',
      packageKey: '.',
      symbolId: 1,
      symbolUid: 'api.ts#helper',
      symbolName: 'helper',
      symbolKind: 'function',
      offset: 0,
    });

    expect(env.data.targetSummary).toBe('api.ts (file-level)');
    expect(env.data.items.map((i) => i.relPath).sort()).toEqual(['PageA.tsx', 'PageB.tsx']);
    db.close();
  });

  it('labels pure JS packages with only .d.ts declarations as framework "js"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-js-pkg-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pure-js-lib' }));
      writeFileSync(join(dir, 'index.js'), 'module.exports = {};\n');
      writeFileSync(join(dir, 'index.d.ts'), 'export declare const x: number;\n');
      const pkgs = discoverWorkspacePackages(dir);
      expect(pkgs[0]?.framework).toBe('js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores examples/ and test/types/ TS files when classifying JS packages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-js-examples-'));
    try {
      mkdirSync(join(dir, 'examples'), { recursive: true });
      mkdirSync(join(dir, 'test', 'types'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fastify-like' }));
      writeFileSync(join(dir, 'fastify.js'), 'module.exports = {};\n');
      writeFileSync(join(dir, 'examples', 'ts-server.ts'), 'export const s = 1;\n');
      writeFileSync(join(dir, 'test', 'types', 'app.tst.ts'), 'export const t = 1;\n');
      const pkgs = discoverWorkspacePackages(dir);
      expect(pkgs[0]?.framework).toBe('js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects Angular projects with @angular/core and @angular/router', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-angular-pkg-'));
    try {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'ng-app',
          dependencies: { '@angular/core': '^22.0.0', '@angular/router': '^22.0.0' },
        })
      );
      const pkgs = discoverWorkspacePackages(dir);
      expect(pkgs[0]?.framework).toBe('angular');
      expect(pkgs[0]?.router).toBe('angular-router');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders displayed/total ratios in health SUMMARY when summaryTotals are present', () => {
    const text = formatWorkspaceMapText({
      schemaVersion: 'v2',
      workspaceRevision: 'rev:1:abc',
      data: {
        view: 'health',
        health: {
          unusedComponents: [],
          orphanFiles: [
            { packageKey: '.', relPath: 'orphan.ts', framework: 'ts', lineCount: 10 },
          ],
          couplingHotspots: [],
          circularDependencies: [],
          extractionCandidates: [],
          summaryTotals: {
            unused: 0,
            orphans: 50,
            hotspots: 0,
            cycles: 0,
            extraction: 0,
            duplicates: 0,
            templateClones: 0,
            untypedVue: 0,
            directStorage: 109,
          },
          directStorageAccess: [
            { packageKey: '.', relPath: 'a.ts', line: 1, api: 'localStorage', code: 'localStorage.getItem("a")' },
          ],
        },
      },
      diagnostics: [],
      omissions: [],
    } as Parameters<typeof formatWorkspaceMapText>[0]);

    expect(text).toContain('orphans=1/50');
    expect(text).toContain('directStorage=1/109');
  });

  it('renders file_tpl= instead of ambiguous tpl= in health output', () => {
    const text = formatWorkspaceMapText({
      schemaVersion: 'v2',
      workspaceRevision: 'rev:1:abc',
      data: {
        view: 'health',
        health: {
          unusedComponents: [],
          orphanFiles: [],
          couplingHotspots: [],
          circularDependencies: [],
          extractionCandidates: [
            {
              packageKey: '.',
              componentName: 'BigView',
              relPath: 'src/BigView.tsx',
              lineCount: 336,
              templateLines: 529,
              score: 90,
              severity: 'high',
              reasons: ['large component'],
            },
          ],
        },
      },
      diagnostics: [],
      omissions: [],
    } as Parameters<typeof formatWorkspaceMapText>[0]);

    expect(text).toContain('file_tpl=529L');
    expect(text).not.toContain(', tpl=529L');
  });

  it('discovers nested frontend workspace packages under web/ui/*', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-nested-ws-'));
    try {
      mkdirSync(join(dir, 'web', 'ui', 'mantine-ui'), { recursive: true });
      mkdirSync(join(dir, 'web', 'ui', 'module', 'codemirror-promql'), { recursive: true });
      writeFileSync(
        join(dir, 'web', 'ui', 'package.json'),
        JSON.stringify({
          name: 'ui-monorepo',
          private: true,
          workspaces: ['mantine-ui', 'module/*'],
        })
      );
      writeFileSync(
        join(dir, 'web', 'ui', 'mantine-ui', 'package.json'),
        JSON.stringify({
          name: '@ui/mantine',
          dependencies: { react: '^19.0.0', 'react-router-dom': '^7.0.0' },
        })
      );
      writeFileSync(
        join(dir, 'web', 'ui', 'module', 'codemirror-promql', 'package.json'),
        JSON.stringify({ name: '@ui/codemirror-promql' })
      );

      const pkgs = discoverWorkspacePackages(dir);
      const keys = pkgs.map((p) => p.packageKey).sort();
      expect(keys).toEqual(['web/ui/mantine-ui', 'web/ui/module/codemirror-promql']);
      const mantine = pkgs.find((p) => p.packageKey === 'web/ui/mantine-ui');
      expect(mantine?.framework).toBe('react');
      expect(mantine?.router).toBe('react-router');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
