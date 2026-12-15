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
    expect(extractItemsFound('query_graph', {}, response, { itemsFound: 7 })).toBe(7);
    expect(extractItemsFound('query_graph', {}, response)).toBeUndefined();
    expect(extractItemsFound('query_graph', {}, { isError: true }, { itemsFound: 7 })).toBe(0);
  });

  test('extractSourceBytes uses telemetryHint.sourcePath and never touches structuredContent.data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-phase4-tele-'));
    try {
      const filePath = join(dir, 'sample.ts');
      writeFileSync(filePath, 'export const x = 42;\n', 'utf8');
      const bytes = extractSourceBytes(
        'inspect_file',
        {},
        { content: [{ type: 'text', text: 'ok' }] },
        dir,
        { itemsFound: 1, sourcePath: filePath }
      );
      expect(bytes).toBe(Buffer.byteLength('export const x = 42;\n'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('V2 tool handlers populate telemetry hint on ToolCallResponse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-phase4-handler-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p4-test' }), 'utf8');
      writeFileSync(join(dir, 'index.ts'), 'export const hello = "world";\n', 'utf8');

      const readSliceTool = V2_TOOLS.find((t) => t.name === 'read_slice')!;
      const res = await readSliceTool.handler({ root: dir, path: 'index.ts', lines: [1, 1] });
      expect(res.isError).toBeFalsy();
      expect(res.telemetry).toEqual({
        itemsFound: 1,
        sourcePath: join(dir, 'index.ts'),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
