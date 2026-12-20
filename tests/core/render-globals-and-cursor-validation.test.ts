import { describe, expect, test } from 'bun:test';
import { decodeCursorMetadata, paginateItems, type DiagnosticRecord } from '../../src/engine/v2/contracts';
import { extractTier1File } from '../../src/engine/v2/symbol-extractor';
import type { WorkspacePackageInfo } from '../../src/engine/workspace-packages';

describe('Built-in render globals and cursor validation', () => {
  test('does not emit heuristic renders edge for JS built-in globals like Infinity or NaN', () => {
    const content = `
      export function useSuspenseAPIQuery() {
        return {
          staleTime: Infinity,
          retryDelay: NaN,
          view: CustomPanel,
        };
      }
    `;
    const pkg = {
      packageKey: '.',
      name: 'prometheus-ui',
      rootPath: '/tmp/prom-test',
      framework: 'ts',
      router: 'none',
    } as WorkspacePackageInfo;
    const result = extractTier1File(
      '/tmp/prom-test/src/api/View.tsx',
      content,
      pkg,
      new Map(),
    );

    const renderTargets = result.edges
      .filter((edge) => edge.edgeKind === 'renders')
      .map((edge) => edge.targetName);

    expect(renderTargets).not.toContain('Infinity');
    expect(renderTargets).not.toContain('NaN');
    expect(renderTargets).toContain('CustomPanel');
  });

  test('flags malformed pagination cursors with INVALID_CURSOR diagnostic', () => {
    const meta = decodeCursorMetadata('malformed_cursor_!!!');
    expect(meta.offset).toBe(0);
    expect(meta.invalid).toBe(true);

    const diagnostics: DiagnosticRecord[] = [];
    const { page } = paginateItems(['a', 'b', 'c'], 2, 'malformed_cursor_!!!', 'rev:1:abc', diagnostics);
    expect(page).toEqual(['a', 'b']);
    expect(diagnostics.some((d) => d.code === 'INVALID_CURSOR')).toBe(true);

    const validDiagnostics: DiagnosticRecord[] = [];
    const valid = paginateItems(['a', 'b', 'c'], 2, 'o_1@rev:1:abc', 'rev:1:abc', validDiagnostics);
    expect(valid.page).toEqual(['b', 'c']);
    expect(validDiagnostics).toHaveLength(0);
  });
});
