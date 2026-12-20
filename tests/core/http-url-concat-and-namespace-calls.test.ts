import { describe, expect, it } from 'bun:test';
import ts from 'typescript';
import { extractUrlText } from '../../src/engine/v2/extractor/ast-utils';
import { extractTier1File } from '../../src/engine/v2/symbol-extractor';
import '../../src/plugins';

function parseFirstArgUrl(code: string) {
  const sf = ts.createSourceFile('test.ts', code, ts.ScriptTarget.Latest, true);
  let arg: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && !arg) {
      arg = node.arguments[0];
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return extractUrlText(arg, sf);
}

describe('HTTP URL concatenation and namespace import call edges', () => {
  it('extracts normalized URLs from binary + concatenation', () => {
    expect(parseFirstArgUrl(`http.post(this.host + '/', body)`)).toEqual({
      url: ':host/',
      isDynamic: true,
    });
    expect(parseFirstArgUrl(`fetch(this.host + '/api/users/' + id)`)).toEqual({
      url: ':host/api/users/:id',
      isDynamic: true,
    });
    expect(parseFirstArgUrl(`fetch('/api/' + 'health')`)).toEqual({
      url: '/api/health',
      isDynamic: false,
    });
  });

  it('emits calls edges for namespace-imported functions (import * as ns)', () => {
    const code = `
      import * as api from './api';
      export function load() {
        return api.fetchUser();
      }
    `;
    const extracted = extractTier1File('/tmp/example/view.ts', code, {
      packageKey: '.',
      rootPath: '/tmp/example',
      relativePath: '.',
      name: 'example',
      framework: 'ts',
      router: 'none',
      sourceDir: '.',
    });
    const nsCall = extracted.edges.find(
      (e) => e.edgeKind === 'calls' && e.targetName === 'fetchUser',
    );
    expect(nsCall).toBeDefined();
    expect(nsCall?.payload?.viaNamespace).toBe('api');
  });
});
