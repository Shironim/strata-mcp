import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';
import type { QueryEnvelope } from '../../src/engine/v2/contracts';
import { createLocationItemBuilder } from '../../src/engine/v2/graph-queries/shared';
import { fitEnvelopeResponseToBudget } from '../../src/tools/v2/formatters/budget';
import { buildTaskPlan } from '../../src/tools/v2/planner';

describe('planner state_flow contract, relative path normalization, and inspect_file auto-trim', () => {
  it('emits search_code and target.symbol placeholder when planning state trace with file only', () => {
    const plan = buildTaskPlan({
      intent: 'audit unused props and state coupling in AlertsPage.tsx',
      target: { file: 'web/ui/src/AlertsPage.tsx' },
    });

    const searchIdx = plan.recommended_tools.findIndex((s) => s.tool === 'search_code');
    const stateFlowStep = plan.recommended_tools.find(
      (s) => s.tool === 'query_graph' && s.args.query === 'state_flow'
    );

    expect(searchIdx).toBeGreaterThanOrEqual(0);
    expect(stateFlowStep).toBeDefined();
    expect(searchIdx).toBeLessThan(plan.recommended_tools.indexOf(stateFlowStep!));
    expect((stateFlowStep!.args.target as Record<string, unknown>).symbol).toBe(
      '<resolved-symbol>'
    );
    expect((stateFlowStep!.args.target as Record<string, unknown>).file).toBe(
      'web/ui/src/AlertsPage.tsx'
    );
  });

  it('normalizes unindexed absolute paths inside absRoot to workspace-relative POSIX paths', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE packages (id INTEGER PRIMARY KEY, package_key TEXT NOT NULL);
      CREATE TABLE files (id INTEGER PRIMARY KEY, package_id INTEGER, path TEXT NOT NULL, rel_path TEXT NOT NULL, content_hash TEXT);
    `);

    const absRoot = resolve('/tmp/strata-rel-test');
    const builder = createLocationItemBuilder(db, absRoot);

    const insidePath = resolve(absRoot, 'web/ui/src/api/api.test.tsx');
    expect(builder.getFileMeta(insidePath).relPath).toBe('web/ui/src/api/api.test.tsx');

    const outsidePath = resolve('/opt/other/outside.ts');
    expect(builder.getFileMeta(outsidePath).relPath).toBe(outsidePath);
    db.close();
  });

  it('auto-trims inspect_file payloads to fit max_bytes and emits BUDGET_AUTO_TRIMMED', () => {
    const largeItems = Array.from({ length: 60 }, (_, i) => ({
      name: `symbolItem_${i}`,
      kind: 'function',
      line: i + 1,
      signature: `export function symbolItem_${i}(value: Record<string, unknown>): Promise<void>`,
    }));
    const env: QueryEnvelope<Record<string, unknown>> = {
      schemaVersion: 'v2',
      workspaceRevision: 'rev:1:abc',
      data: {
        filePath: 'src/Heavy.tsx',
        outline: largeItems,
        boundaries: largeItems,
        imports: largeItems,
        exports: largeItems,
      },
      diagnostics: [],
      omissions: [],
    };

    const res = fitEnvelopeResponseToBudget(
      env,
      'json',
      (e) => JSON.stringify(e),
      { maxBytes: 4096, includeStructured: false }
    );

    const text = res.content[0]?.text ?? '';
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(text).toContain('BUDGET_AUTO_TRIMMED');
  });
});
