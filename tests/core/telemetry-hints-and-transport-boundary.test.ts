import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractItemsFound, extractSourceBytes } from '../../src/mcp';
import { V2_TOOLS } from '../../src/tools/v2/handlers';

describe('Phase 4: Typed Telemetry & MCP Transport Boundary', () => {
  test('extractItemsFound reads explicit telemetryHint without inspecting structuredContent.data', () => {
    const response = {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        data: { items: [{ a: 1 }, { a: 2 }, { a: 3 }] },
      },
    };
    expect(extractItemsFound(response, { itemsFound: 7 })).toBe(7);
    expect(extractItemsFound(response)).toBeUndefined();
    expect(extractItemsFound({ isError: true }, { itemsFound: 7 })).toBe(0);
  });

  test('extractSourceBytes uses telemetryHint.sourceBytes without filesystem statSync', () => {
    const response = { content: [{ type: 'text', text: 'ok' }] };
    expect(
      extractSourceBytes(response, { itemsFound: 1, sourceBytes: 256, sourcePath: '/nonexistent/sample.ts' })
    ).toBe(256);
    expect(
      extractSourceBytes(response, { itemsFound: 1, sourcePath: '/nonexistent/sample.ts' })
    ).toBeUndefined();
    expect(
      extractSourceBytes({ isError: true }, { itemsFound: 1, sourceBytes: 256 })
    ).toBeUndefined();
  });

  test('V2 tool handlers populate telemetry hint on ToolCallResponse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-phase4-handler-'));
    try {
      const content = 'export const hello = "world";\n';
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p4-test' }), 'utf8');
      writeFileSync(join(dir, 'index.ts'), content, 'utf8');

      const readSliceTool = V2_TOOLS.find((t) => t.name === 'read_slice')!;
      const res = await readSliceTool.handler({ workspace_path: dir, file_path: 'index.ts', lines: [1, 1] });
      expect(res.isError).toBeFalsy();
      expect(res.telemetry).toEqual({
        itemsFound: 1,
        sourcePath: join(dir, 'index.ts'),
        sourceBytes: Buffer.byteLength(content, 'utf8'),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isFastReadOnlyJob normalizes camelCase and snake_case query_graph names', async () => {
    const { isFastReadOnlyJob } = await import('../../src/analysis-supervisor');
    expect(isFastReadOnlyJob('query_graph', { query: 'component_tree' })).toBe(true);
    expect(isFastReadOnlyJob('query_graph', { query: 'componentTree' })).toBe(true);
    expect(isFastReadOnlyJob('query_graph', { query: 'callHierarchy' })).toBe(true);
    expect(isFastReadOnlyJob('query_graph', { query: 'stateFlow' })).toBe(true);
    expect(isFastReadOnlyJob('query_graph', { query: 'impact' })).toBe(false);
  });
});
