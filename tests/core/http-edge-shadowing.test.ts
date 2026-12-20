import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
import { tryHandleFetchOrSwrCall } from '../../src/engine/v2/extractor/http-edges';
import { tryHandleObjectRefRenderEdge } from '../../src/engine/v2/extractor/call-edges';
import type { Tier1ExtractionContext } from '../../src/engine/v2/extractor/types';

function collectFetchEdges(source: string) {
  const sf = ts.createSourceFile('sample.ts', source, ts.ScriptTarget.Latest, true);
  const edges: Array<{ targetName: string; lineNumber: number; payload?: Record<string, unknown> }> = [];
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') lineStarts.push(i + 1);
  }
  const ctx = {
    doc: {
      originalPath: 'sample.ts',
      originalContent: source,
      scripts: [{ content: source, startOffset: 0, endOffset: source.length, startLine: 1, lang: 'ts' }],
      toOriginalSpan: (start: number, end: number) => ({ start, end }),
    },
    rawContent: source,
    rawLineStarts: lineStarts,
    sf,
    edges,
    findEnclosingSymbolUid: () => 'sample.ts#function:fn',
  } as unknown as Tier1ExtractionContext;

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      tryHandleFetchOrSwrCall(node, node.expression.text, ctx);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return edges;
}

describe('tryHandleFetchOrSwrCall shadowing guard', () => {
  test('ignores fetch shadowed by callback parameter or local declaration', () => {
    const code = `
      export async function loadDynamic(fetch: (f: string[]) => Promise<unknown>, fields: string[]) {
        return await fetch(fields);
      }
      export async function loadLocal() {
        const fetch = (url: string) => url;
        return fetch('/not-http');
      }
    `;
    expect(collectFetchEdges(code)).toEqual([]);
  });

  test('still records unshadowed global fetch calls', () => {
    const code = `
      export async function loadUsers() {
        return await fetch('/api/users');
      }
    `;
    const edges = collectFetchEdges(code);
    expect(edges.length).toBe(1);
    expect(edges[0]?.targetName).toBe('/api/users');
  });
});

describe('tryHandleObjectRefRenderEdge file-type guard', () => {
  test('does not emit renders edges for PascalCase shorthand properties in backend .ts files', () => {
    const code = `export function mockFilesService() { const FilesService = {}; return { FilesService }; }`;
    const sf = ts.createSourceFile('files-service.ts', code, ts.ScriptTarget.Latest, true);
    const edges: unknown[] = [];
    const ctx = {
      doc: { originalPath: 'api/src/test-utils/services/files-service.ts', toOriginalSpan: (s: number, e: number) => ({ start: s, end: e }) },
      rawContent: code,
      rawLineStarts: [0],
      sf,
      edges,
      importTargetByLocal: new Map(),
      findEnclosingSymbolUid: () => 'sym',
    } as unknown as Tier1ExtractionContext;
    const visit = (node: ts.Node) => {
      tryHandleObjectRefRenderEdge(node, ctx);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(edges).toEqual([]);
  });
});
