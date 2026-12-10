import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../../src/cli/arguments';
import { StrataTelemetry } from '../../src/engine/telemetry';
import { resolveRelativeModuleFile } from '../../src/engine/v2/workspace-packages';
import { resolveEffectiveToolMaxBytes } from '../../src/tools/v2/handlers';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 4 bug remediations', () => {
  it('resolves dotted filenames without explicit source extension (e.g. ./user.store, ./Button.client)', () => {
    const root = makeTempDir('strata-dotted-');
    const srcDir = join(root, 'src');
    mkdirSync(srcDir, { recursive: true });

    const entryFile = join(srcDir, 'App.vue');
    const storeFile = join(srcDir, 'user.store.ts');
    const clientComp = join(srcDir, 'Button.client.vue');
    const serviceFile = join(srcDir, 'auth.service.ts');

    writeFileSync(entryFile, '<template><Button /></template>');
    writeFileSync(storeFile, 'export const useUserStore = () => ({});');
    writeFileSync(clientComp, '<template><button /></template>');
    writeFileSync(serviceFile, 'export const login = () => {};');

    expect(resolveRelativeModuleFile(entryFile, './user.store')).toBe(storeFile);
    expect(resolveRelativeModuleFile(entryFile, './Button.client')).toBe(clientComp);
    expect(resolveRelativeModuleFile(entryFile, './auth.service')).toBe(serviceFile);
    // Explicit extension still resolves directly
    expect(resolveRelativeModuleFile(entryFile, './user.store.ts')).toBe(storeFile);
  });

  it('aligns transport max_bytes budget with map_workspace(view="health") 32 KB default', () => {
    expect(resolveEffectiveToolMaxBytes('map_workspace', { view: 'health' })).toBe(32 * 1024);
    expect(resolveEffectiveToolMaxBytes('map_workspace', { view: 'health', max_bytes: 20_000 })).toBe(20_000);
    expect(resolveEffectiveToolMaxBytes('map_workspace', { view: 'overview' })).toBeUndefined();
    expect(resolveEffectiveToolMaxBytes('inspect_file', { path: 'src/App.vue' })).toBeUndefined();
  });

  it('filters telemetry summary by days without truncating to `days` log lines', () => {
    const root = makeTempDir('strata-stats-days-');
    const strataDir = join(root, '.strata');
    mkdirSync(strataDir, { recursive: true });

    const now = Date.now();
    const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
    const recentTs = new Date(now - 60 * 60 * 1000).toISOString();

    const makeEvent = (timestamp: string) =>
      JSON.stringify({
        timestamp,
        event: 'tool_call_completed',
        tool: 'map_workspace',
        duration_ms: 12,
        trace_id: 't1',
        status: 'success',
        metrics: { items_found: 1, bytes_out: 100, lines_out: 5, estimated_tokens: 25 },
      });

    // 1 stale event (10 days ago) + 12 recent events (1 hour ago)
    const logLines = [makeEvent(tenDaysAgo), ...Array.from({ length: 12 }, () => makeEvent(recentTs))];
    writeFileSync(join(strataDir, 'strata.log'), logLines.join('\n') + '\n');

    const summary7d = StrataTelemetry.getSummary(root, { days: 7 });
    // Must include all 12 recent events (not truncated to 7) and exclude the 10-day-old event
    expect(summary7d.totalCalls).toBe(12);

    const summary30d = StrataTelemetry.getSummary(root, { days: 30 });
    expect(summary30d.totalCalls).toBe(13);

    // Backwards-compatible numeric limit still works
    const summaryLimit5 = StrataTelemetry.getSummary(root, 5);
    expect(summaryLimit5.totalCalls).toBe(5);
  });

  it('parses --no-types so CLI inspect disables semantic type resolution', () => {
    const { flags } = parseArgs(['inspect', 'src/App.vue', '--no-types']);
    const resolveTypes = flags['types'] !== false && !flags['no-types'];
    expect(resolveTypes).toBe(false);

    const { flags: defaultFlags } = parseArgs(['inspect', 'src/App.vue']);
    expect(defaultFlags['types'] !== false && !defaultFlags['no-types']).toBe(true);
  });

  it('unwraps conditional guards and ternary templates in extractUrlText and uses symbol_id in validation errors', async () => {
    const ts = await import('typescript');
    const { extractUrlText } = await import('../../src/engine/v2/extractor/ast-utils');
    const { resolveTarget } = await import('../../src/engine/v2/graph-queries/shared');

    const parseExpr = (code: string) => {
      const sf = ts.createSourceFile('test.ts', `const x = ${code};`, ts.ScriptTarget.Latest, true);
      const stmt = sf.statements[0] as ts.VariableStatement;
      return { expr: stmt.declarationList.declarations[0]!.initializer!, sf };
    };

    const swr = parseExpr('slug && `/api/workspaces/${slug}`');
    expect(extractUrlText(swr.expr, swr.sf).url).toBe('/api/workspaces/:slug');

    const ternary = parseExpr('`/permissions/me/${collection}${pk ? `/${encodeURIComponent(pk)}` : ""}`');
    expect(extractUrlText(ternary.expr, ternary.sf).url).toBe('/permissions/me/:collection/:param');

    const encoded = parseExpr('`/api/passages/${encodeURIComponent(passageId)}/attempts`');
    expect(extractUrlText(encoded.expr, encoded.sf).url).toBe('/api/passages/:passageId/attempts');

    expect(() => resolveTarget({} as any, '/tmp', '/tmp', {})).toThrow(/symbol_id/);
  });
});
