import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeComponentTreeQuery } from '../../src/engine/v2/graph-queries/component-tree';
import { StrataTelemetry } from '../../src/engine/telemetry';

describe('componentTree iterative BFS', () => {
  test('traverses a dense cyclic diamond graph in O(V+E) without duplicating nodes', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE packages (id INTEGER PRIMARY KEY, package_key TEXT NOT NULL);
      CREATE TABLE files (
        id INTEGER PRIMARY KEY,
        package_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        is_page INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE symbols (
        id INTEGER PRIMARY KEY,
        file_id INTEGER NOT NULL,
        symbol_uid TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 1,
        is_exported INTEGER NOT NULL DEFAULT 1,
        start_offset INTEGER NOT NULL DEFAULT 0,
        parent_symbol_id INTEGER
      );
      CREATE TABLE symbol_edges (
        id INTEGER PRIMARY KEY,
        edge_kind TEXT NOT NULL,
        source_file_id INTEGER NOT NULL,
        source_symbol_id INTEGER,
        target_file_id INTEGER,
        target_symbol_id INTEGER,
        target_name TEXT,
        line_number INTEGER NOT NULL DEFAULT 1,
        start_offset INTEGER NOT NULL DEFAULT 0,
        end_offset INTEGER NOT NULL DEFAULT 0,
        confidence TEXT NOT NULL DEFAULT 'exact'
      );
      INSERT INTO packages (id, package_key) VALUES (1, 'app');
    `);

    // Build 5 layers x 6 nodes fully connected between adjacent layers + back-edges (6^4 = 1296+ paths per root)
    const layers = 5;
    const width = 6;
    const insertFile = db.query('INSERT INTO files (id, package_id, path, rel_path, is_page, content_hash) VALUES (?, 1, ?, ?, ?, ?)');
    const insertSym = db.query('INSERT INTO symbols (id, file_id, symbol_uid, name, kind) VALUES (?, ?, ?, ?, ?)');
    const insertEdge = db.query(
      `INSERT INTO symbol_edges (edge_kind, source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name, line_number)
       VALUES ('renders', ?, ?, ?, ?, ?, ?)`
    );

    const nodeId = (layer: number, col: number) => layer * width + col + 1;
    for (let l = 0; l < layers; l++) {
      for (let c = 0; c < width; c++) {
        const id = nodeId(l, c);
        insertFile.run(id, `app/src/L${l}C${c}.vue`, `src/L${l}C${c}.vue`, l === 0 ? 1 : 0, `hash${id}`);
        insertSym.run(id, id, `app/src/L${l}C${c}.vue#component:L${l}C${c}`, `L${l}C${c}`, 'component');
      }
    }
    for (let l = 0; l < layers - 1; l++) {
      for (let c = 0; c < width; c++) {
        const src = nodeId(l, c);
        for (let nc = 0; nc < width; nc++) {
          const dst = nodeId(l + 1, nc);
          insertEdge.run(src, src, dst, dst, `L${l + 1}C${nc}`, nc + 1);
          // Back-edge to force cycle handling
          if (l >= 1 && nc === c) {
            insertEdge.run(dst, dst, src, src, `L${l}C${c}`, 99);
          }
        }
      }
    }

    const start = performance.now();
    const env = executeComponentTreeQuery(
      {
        db,
        absRoot: '/tmp/synthetic-directus',
        request: { query: 'componentTree', direction: 'both', scope: { maxDepth: 4 }, limit: 30 } as any,
        omissions: [],
        diagnostics: [],
        workspaceRevision: 'rev:1:test',
        builder: { computeColumn: () => 1 } as any,
      },
      {
        fileId: 1,
        filePath: 'app/src/L0C0.vue',
        relPath: 'src/L0C0.vue',
        symbolId: 1,
        symbolName: 'L0C0',
        symbolKind: 'component',
        packageKey: 'app',
        isPage: true,
      } as any
    );
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(500);
    expect(env.data.tree?.children.length).toBe(width);
    expect(env.data.tree?.ancestors?.length).toBe(0);
    db.close();
  });
});

describe('StrataTelemetry tool_call_started', () => {
  test('records tool_call_started without skewing completed/failed summary counts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-telemetry-started-'));
    mkdirSync(join(dir, '.strata'), { recursive: true });
    try {
      StrataTelemetry.recordToolCall(
        {
          event: 'tool_call_started',
          tool: 'explain_component',
          trace_id: 'trace-1',
          session_id: 'sess-1',
          duration_ms: 0,
          input: { path: 'app/src/item.vue' },
          status: 'started',
        },
        dir
      );
      StrataTelemetry.recordToolCall(
        {
          event: 'tool_call_completed',
          tool: 'explain_component',
          trace_id: 'trace-1',
          session_id: 'sess-1',
          duration_ms: 42,
          input: { path: 'app/src/item.vue' },
          status: 'success',
          metrics: { bytes_out: 100, lines_out: 5, items_found: 1 },
        },
        dir
      );

      const rawLog = readFileSync(StrataTelemetry.getLogPath(dir), 'utf8');
      expect(rawLog).toContain('"event":"tool_call_started"');
      const summary = StrataTelemetry.getSummary(dir);
      expect(summary.totalCalls).toBe(1);
      expect(summary.errorCount).toBe(0);
      expect(summary.toolBreakdown.explain_component?.calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
