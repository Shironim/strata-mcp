import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeImpactQuery } from '../../src/engine/v2/graph-queries/impact';
import { searchCode } from '../../src/engine/v2/code-search-service';
import type { GraphQueryContext, ResolvedTarget } from '../../src/engine/v2/graph-queries/types';
import { initSchemaV3 } from '../../src/engine/v2/schema-v3';

function makeInMemoryGraphDb() {
  const db = new Database(':memory:');
  initSchemaV3(db);
  db.query(`INSERT INTO packages (id, package_key, root_path, name, framework, manifest_hash) VALUES (1, 'app', '/ws', 'app', 'nuxt', 'm1')`).run();
  db.query(
    `INSERT INTO files (id, package_id, path, rel_path, framework, mtime, size, content_hash)
     VALUES
       (1, 1, '/ws/app/composables/useAnalytics.ts', 'app/composables/useAnalytics.ts', 'nuxt', 0, 100, 'hash1'),
       (2, 1, '/ws/app/components/Admin.vue', 'app/components/Admin.vue', 'vue', 0, 100, 'hash2'),
       (3, 1, '/ws/app/components/DocsL10nEditor.vue', 'app/components/DocsL10nEditor.vue', 'vue', 0, 100, 'hash3'),
       (4, 1, '/ws/app/components/DocsL10nStatus.vue', 'app/components/DocsL10nStatus.vue', 'vue', 0, 100, 'hash4')`
  ).run();
  db.query(
    `INSERT INTO symbols (id, file_id, package_id, symbol_uid, name, kind, start_line, end_line, start_offset, end_offset)
     VALUES
       (10, 1, 1, './app/composables/useAnalytics.ts#composable:useAnalytics', 'useAnalytics', 'composable', 1, 5, 0, 80),
       (20, 3, 1, './app/components/DocsL10nEditor.vue#component:DocsL10nEditor', 'DocsL10nEditor', 'component', 1, 10, 0, 120)`
  ).run();
  db.query(
    `INSERT INTO symbol_edges (source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name, edge_kind, line_number, start_offset, end_offset, confidence, is_dynamic)
     VALUES
       (2, NULL, 1, 10, 'useAnalytics', 'calls', 12, 50, 64, 'syntax', 0),
       (4, NULL, 3, 20, 'LazyDocsL10nEditor', 'renders', 213, 100, 120, 'semantic', 0)`
  ).run();
  return db;
}

describe('executeImpactQuery graph edge merging and Lazy component search', () => {
  test('merges SQLite calls edges when TS semantic references return empty (Nuxt auto-import)', () => {
    const db = makeInMemoryGraphDb();
    try {
      const ctx: GraphQueryContext = {
        db,
        absRoot: '/ws',
        request: {
          workspaceRoot: '/ws',
          query: 'impact',
          target: { symbolId: './app/composables/useAnalytics.ts#composable:useAnalytics' },
        },
        semanticPool: {
          findReferencesAtOffset: () => [],
        } as unknown as GraphQueryContext['semanticPool'],
        limit: 50,
        omissions: [],
        diagnostics: [],
        workspaceRevision: 'rev:1:test',
        builder: {
          getFileMeta: (p: string) => ({
            packageKey: 'app',
            relPath: p.replace('/ws/', ''),
            contentHash: 'hash1',
          }),
          computeColumn: () => 0,
          buildFromDescriptor: (d) => ({
            packageKey: d.packageKey,
            filePath: d.filePath,
            relPath: d.relPath,
            line: d.line,
            column: d.column,
            kind: d.kind,
            edgeKind: d.edgeKind,
            sourceRef: `ref:hash:${d.startOffset}-${d.endOffset}`,
          }),
        },
      };
      const resolved: ResolvedTarget = {
        fileId: 1,
        filePath: '/ws/app/composables/useAnalytics.ts',
        symbolId: 10,
        symbolUid: './app/composables/useAnalytics.ts#composable:useAnalytics',
        symbolName: 'useAnalytics',
        symbolKind: 'composable',
        offset: 10,
        packageKey: 'app',
      };

      const env = executeImpactQuery(ctx, resolved);
      expect(env.data.items.length).toBe(1);
      expect(env.data.items[0]?.relPath).toBe('app/components/Admin.vue');
      expect(env.data.items[0]?.line).toBe(12);
      expect(env.data.items[0]?.edgeKind).toBe('calls');
    } finally {
      db.close();
    }
  });

  test('file-only impact includes inbound calls edges', () => {
    const db = makeInMemoryGraphDb();
    try {
      const ctx: GraphQueryContext = {
        db,
        absRoot: '/ws',
        request: {
          workspaceRoot: '/ws',
          query: 'impact',
          target: { file: 'app/composables/useAnalytics.ts' },
        },
        semanticPool: {
          findReferencesAtOffset: () => [],
        } as unknown as GraphQueryContext['semanticPool'],
        limit: 50,
        omissions: [],
        diagnostics: [],
        workspaceRevision: 'rev:1:test',
        builder: {
          getFileMeta: (p: string) => ({
            packageKey: 'app',
            relPath: p.replace('/ws/', ''),
            contentHash: 'hash1',
          }),
          computeColumn: () => 0,
          buildFromDescriptor: (d) => ({
            packageKey: d.packageKey,
            filePath: d.filePath,
            relPath: d.relPath,
            line: d.line,
            column: d.column,
            kind: d.kind,
            edgeKind: d.edgeKind,
            sourceRef: `ref:hash:${d.startOffset}-${d.endOffset}`,
          }),
        },
      };
      const resolved: ResolvedTarget = {
        fileId: 1,
        filePath: '/ws/app/composables/useAnalytics.ts',
        symbolId: null,
        symbolUid: null,
        symbolName: 'useAnalytics',
        symbolKind: 'file',
        offset: 0,
        packageKey: 'app',
      };

      const env = executeImpactQuery(ctx, resolved);
      expect(env.data.items.length).toBe(1);
      expect(env.data.items[0]?.relPath).toBe('app/components/Admin.vue');
      expect(env.data.items[0]?.edgeKind).toBe('calls');
    } finally {
      db.close();
    }
  });

  test('searchCode componentUsage matches Nuxt Lazy* prefix via linked symbol and target_name', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'strata-lazy-search-'));
    try {
      const dbPath = join(tmp, '.strata');
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(dbPath, { recursive: true });
      mkdirSync(join(tmp, 'app/components'), { recursive: true });
      writeFileSync(join(tmp, 'app/components/DocsL10nEditor.vue'), '<template><div>editor</div></template>\n');
      writeFileSync(join(tmp, 'app/components/DocsL10nStatus.vue'), '<template><LazyDocsL10nEditor /></template>\n');
      const db = new Database(join(dbPath, 'graph.db'));
      initSchemaV3(db);
      db.query(`INSERT INTO meta (key, value) VALUES ('workspace_revision', 'rev:1:test')`).run();
      db.query(`INSERT INTO packages (id, package_key, root_path, name, framework, manifest_hash) VALUES (1, '.', ?, 'app', 'nuxt', 'm1')`).run(tmp);
      db.query(
        `INSERT INTO files (id, package_id, path, rel_path, framework, mtime, size, content_hash)
         VALUES
           (3, 1, ?, 'app/components/DocsL10nEditor.vue', 'vue', 0, 100, 'hash3'),
           (4, 1, ?, 'app/components/DocsL10nStatus.vue', 'vue', 0, 100, 'hash4')`
      ).run(join(tmp, 'app/components/DocsL10nEditor.vue'), join(tmp, 'app/components/DocsL10nStatus.vue'));
      db.query(
        `INSERT INTO symbols (id, file_id, package_id, symbol_uid, name, kind, start_line, end_line, start_offset, end_offset)
         VALUES (20, 3, 1, './app/components/DocsL10nEditor.vue#component:DocsL10nEditor', 'DocsL10nEditor', 'component', 1, 10, 0, 120)`
      ).run();
      db.query(
        `INSERT INTO symbol_edges (source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name, edge_kind, line_number, start_offset, end_offset, confidence, is_dynamic)
         VALUES (4, NULL, 3, 20, 'LazyDocsL10nEditor', 'renders', 213, 100, 120, 'semantic', 0)`
      ).run();
      db.close();

      const env = await searchCode({
        workspaceRoot: tmp,
        query: 'DocsL10nEditor',
        kind: 'componentUsage',
        syncMode: 'none',
      });
      expect(env.data.matches.length).toBe(1);
      expect(env.data.matches[0]?.relPath).toBe('app/components/DocsL10nStatus.vue');
      expect(env.data.matches[0]?.line).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
