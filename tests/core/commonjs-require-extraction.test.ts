import { describe, expect, it } from 'bun:test';
import { extractTier1File } from '../../src/engine/v2/symbol-extractor';
import type { WorkspacePackageInfo } from '../../src/engine/workspace-packages';

describe('CommonJS require() and module.exports extraction', () => {
  it('extracts static require() imports including member access, destructuring, and side-effect calls', () => {
    const raw = [
      "const helper = require('./helper');",
      "const { parse, format } = require('./util');",
      "const internals = require('./handle-request.js')[Symbol.for('internals')];",
      "const init = require('avvio')(app);",
      "require('./side-effect');",
      '',
      'function handleRequest(err, req, reply) {',
      '  return helper(err, req, reply);',
      '}',
      '',
      'module.exports = handleRequest;',
    ].join('\n');

    const pkg = {
      packageKey: '.',
      name: 'fastify',
      rootPath: '/tmp/fastify',
      framework: 'ts',
      router: 'none',
      tsconfigPath: null,
      aliases: [],
      exports: {},
    } as unknown as WorkspacePackageInfo;

    const result = extractTier1File('/tmp/fastify/lib/route.js', raw, pkg, [pkg]);
    expect(result).not.toBeNull();
    const importEdges = result!.edges.filter((e) => e.edgeKind === 'imports');
    const specifiers = importEdges.map((e) => e.targetName);

    expect(specifiers).toEqual([
      './helper',
      './util',
      './handle-request.js',
      'avvio',
      './side-effect',
    ]);
    for (const edge of importEdges) {
      expect(edge.confidence).toBe('syntax');
      expect((edge.payload as { isCommonJs?: boolean } | undefined)?.isCommonJs).toBe(true);
    }

    const exported = result!.symbols.find((s) => s.name === 'handleRequest');
    expect(exported?.isExported).toBe(true);
    expect(exported?.isDefault).toBe(true);
  });
});
