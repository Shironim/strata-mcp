import { basename } from 'node:path';
import ts from 'typescript';
import type { VirtualDocument } from '../../../contracts/plugin-types';
import { assertSafeOffset, positionFromLineStarts } from '../../../utils/source-position';
import type { ExtractedSymbol, ExtractedSymbolKind } from './types';

export function hasExportModifier(node: ts.Node): { isExported: boolean; isDefault: boolean } {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  if (!mods) return { isExported: false, isDefault: false };
  let isExported = false;
  let isDefault = false;
  for (const m of mods) {
    if (m.kind === ts.SyntaxKind.ExportKeyword) isExported = true;
    if (m.kind === ts.SyntaxKind.DefaultKeyword) isDefault = true;
  }
  return { isExported, isDefault };
}

const NON_COMPONENT_UPPER_NAMES = new Set([
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
  'PROPFIND', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK',
]);

const COMPONENT_WRAPPER_NAMES = new Set(['memo', 'forwardRef', 'defineComponent']);

export function unwrapComponentInitializer(expr: ts.Expression | undefined): {
  isCallable: boolean;
  isExplicitComponent: boolean;
} {
  let cur = expr;
  let isExplicitComponent = false;
  for (let depth = 0; depth < 4 && cur; depth++) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      return { isCallable: true, isExplicitComponent };
    }
    if (ts.isCallExpression(cur)) {
      const calleeName = ts.isIdentifier(cur.expression)
        ? cur.expression.text
        : ts.isPropertyAccessExpression(cur.expression)
          ? cur.expression.name.text
          : '';
      if (COMPONENT_WRAPPER_NAMES.has(calleeName)) {
        isExplicitComponent = true;
        if (cur.arguments.length > 0) {
          cur = cur.arguments[0];
          continue;
        }
        return { isCallable: true, isExplicitComponent: true };
      }
    }
    break;
  }
  return { isCallable: false, isExplicitComponent };
}

export function containsJsxNode(root: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

export function classifyCallableKind(
  name: string,
  isJsxFile: boolean,
  isExplicitComponent = false
): ExtractedSymbolKind {
  if (/^use[A-Z][A-Za-z0-9_$]*Store$/.test(name)) return 'store';
  if (/^use[A-Z][A-Za-z0-9_$]*$/.test(name)) return 'composable';
  if (
    isExplicitComponent &&
    !NON_COMPONENT_UPPER_NAMES.has(name) &&
    !/^[A-Z0-9_]+$/.test(name) &&
    (/^[A-Z][A-Za-z0-9_$]*$/.test(name) || name === 'default')
  ) {
    return 'component';
  }
  if (
    isJsxFile &&
    !NON_COMPONENT_UPPER_NAMES.has(name) &&
    !/^[A-Z0-9_]+$/.test(name) &&
    /^[A-Z][A-Za-z0-9_$]*$/.test(name)
  ) {
    return 'component';
  }
  return 'function';
}

export function compactSignature(node: ts.Node, sf: ts.SourceFile): string {
  const text = node.getText(sf);
  const bodyIdx = text.indexOf('{');
  const head = bodyIdx > 0 ? text.slice(0, bodyIdx).trim() : (text.split('\n')[0] ?? '').trim();
  return head.replace(/\s+/g, ' ').slice(0, 180);
}

export function isPageOrLayoutPath(relPath: string): { isPage: boolean; isLayout: boolean } {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  const base = basename(norm);
  const segments = norm.split('/').filter(Boolean);
  const isPartialOrSubcomponent = segments.some(
    (seg) => seg === 'partials' || seg === 'components' || seg === 'private' || seg.startsWith('_')
  );
  const isLayout =
    base.startsWith('layout.') ||
    norm.includes('/layouts/') ||
    norm.startsWith('layouts/');
  const isPage =
    !isLayout &&
    !isPartialOrSubcomponent &&
    (norm.startsWith('pages/') ||
      norm.includes('/pages/') ||
      norm.startsWith('src/pages/') ||
      norm.startsWith('views/') ||
      norm.includes('/views/') ||
      /^app\/(?:.+\/)?page\.[a-z]+$/.test(norm) ||
      /^src\/app\/(?:.+\/)?page\.[a-z]+$/.test(norm) ||
      /\+page\.svelte$/.test(norm));
  return { isPage, isLayout };
}

export function posFromStarts(rawContent: string, rawLineStarts: number[], offset: number) {
  assertSafeOffset(rawContent, offset);
  return positionFromLineStarts(rawLineStarts, offset);
}

export function mapToOriginal(
  doc: VirtualDocument,
  rawContent: string,
  rawLineStarts: number[],
  virtStart: number,
  virtEnd: number
): { startOffset: number; endOffset: number; startLine: number; endLine: number } {
  const mapped = doc.toOriginalSpan(virtStart, virtEnd);
  const startOffset = mapped ? mapped.start : 0;
  const endOffset = mapped ? mapped.end : startOffset;
  const startPos = posFromStarts(rawContent, rawLineStarts, startOffset);
  const endPos = posFromStarts(rawContent, rawLineStarts, endOffset);
  return {
    startOffset,
    endOffset,
    startLine: startPos.line,
    endLine: Math.max(startPos.line, endPos.line),
  };
}

/**
 * Single-pass fast Tier-1 extractor that converts any supported frontend file
 * into normalized symbols and edges using the FrameworkPlugin VirtualDocument.
 */
export const OWNER_SYMBOL_KINDS: ReadonlySet<ExtractedSymbolKind> = new Set<ExtractedSymbolKind>([
  'component',
  'function',
  'method',
  'composable',
  'store',
]);

export const CONTAINER_SYMBOL_KINDS: ReadonlySet<ExtractedSymbolKind> = new Set<ExtractedSymbolKind>([
  ...OWNER_SYMBOL_KINDS,
  'class',
]);

export const HTTP_CLIENT_METHODS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'request',
]);

export function extractMethodFromOptionsArg(
  optArg: ts.Expression | undefined
): { method: string; isDynamicMethod: boolean } {
  if (!optArg) return { method: 'GET', isDynamicMethod: false };
  if (!ts.isObjectLiteralExpression(optArg)) {
    return { method: 'DYNAMIC', isDynamicMethod: true };
  }
  for (const prop of optArg.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      prop.name &&
      (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
      prop.name.text === 'method'
    ) {
      if (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer)) {
        return { method: prop.initializer.text.toUpperCase(), isDynamicMethod: false };
      }
      return { method: 'DYNAMIC', isDynamicMethod: true };
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'method') {
      return { method: 'DYNAMIC', isDynamicMethod: true };
    }
  }
  return { method: 'GET', isDynamicMethod: false };
}

export function extractUrlText(
  arg: ts.Expression | undefined,
  sf: ts.SourceFile
): { url: string; isDynamic: boolean } {
  if (!arg) return { url: 'unknown', isDynamic: true };
  if (ts.isParenthesizedExpression(arg)) {
    return extractUrlText(arg.expression, sf);
  }
  // Unwrap conditional guards like `slug && \`/api/workspaces/${slug}\`` or `url ?? '/fallback'`
  if (ts.isBinaryExpression(arg)) {
    const op = arg.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const inner = extractUrlText(arg.right, sf);
      return { url: inner.url, isDynamic: true };
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      const inner = extractUrlText(arg.left, sf);
      return { url: inner.url, isDynamic: true };
    }
    if (op === ts.SyntaxKind.PlusToken) {
      const formatPart = (node: ts.Expression): { text: string; dynamic: boolean } => {
        if (ts.isParenthesizedExpression(node)) return formatPart(node.expression);
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          return { text: node.text, dynamic: false };
        }
        if (ts.isBinaryExpression(node) || ts.isTemplateExpression(node)) {
          const inner = extractUrlText(node, sf);
          return { text: inner.url, dynamic: inner.isDynamic };
        }
        if (ts.isPropertyAccessExpression(node)) {
          return { text: `:${node.name.text}`, dynamic: true };
        }
        if (ts.isIdentifier(node)) {
          return { text: `:${node.text}`, dynamic: true };
        }
        return { text: ':param', dynamic: true };
      };
      const left = formatPart(arg.left);
      const right = formatPart(arg.right);
      return {
        url: `${left.text}${right.text}`.replace(/\/{2,}/g, '/').slice(0, 120),
        isDynamic: left.dynamic || right.dynamic,
      };
    }
  }
  // Unwrap ternary expressions like `cond ? '/a' : null`
  if (ts.isConditionalExpression(arg)) {
    const whenTrueNullish =
      arg.whenTrue.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(arg.whenTrue) && arg.whenTrue.text === 'undefined') ||
      (ts.isStringLiteral(arg.whenTrue) && arg.whenTrue.text === '');
    const branch = whenTrueNullish ? arg.whenFalse : arg.whenTrue;
    const inner = extractUrlText(branch, sf);
    return { url: inner.url, isDynamic: true };
  }
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
    return { url: arg.text, isDynamic: false };
  }
  if (ts.isTemplateExpression(arg)) {
    let out = arg.head.text;
    for (const span of arg.templateSpans) {
      let expr: ts.Expression = span.expression;
      if (ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (ts.isCallExpression(expr) && expr.arguments.length === 1) {
        expr = expr.arguments[0]!;
      }
      if (ts.isIdentifier(expr)) {
        out += `:${expr.text}`;
      } else if (ts.isPropertyAccessExpression(expr)) {
        out += `:${expr.name.text}`;
      } else if (ts.isConditionalExpression(expr)) {
        out += '/:param';
      } else {
        out += ':param';
      }
      out += span.literal.text;
    }
    return { url: out.replace(/\/{2,}/g, '/').slice(0, 120), isDynamic: true };
  }
  if (
    ts.isCallExpression(arg) &&
    ts.isIdentifier(arg.expression) &&
    arg.expression.text === 'route' &&
    arg.arguments[0] &&
    (ts.isStringLiteral(arg.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(arg.arguments[0]))
  ) {
    return { url: `route('${arg.arguments[0].text}')`, isDynamic: arg.arguments.length > 1 };
  }
  return { url: arg.getText(sf).slice(0, 120), isDynamic: true };
}

export function buildOwnerSpanIndex(symbols: readonly ExtractedSymbol[]) {
  const sorted = symbols
    .filter((s) => OWNER_SYMBOL_KINDS.has(s.kind) && s.endOffset >= s.startOffset)
    .sort((a, b) => a.startOffset - b.startOffset);
  const prefixMaxEnd = new Array<number>(sorted.length);
  let runningMax = -1;
  for (let i = 0; i < sorted.length; i++) {
    const end = sorted[i]!.endOffset;
    if (end > runningMax) runningMax = end;
    prefixMaxEnd[i] = runningMax;
  }
  return { sorted, prefixMaxEnd };
}

export function lookupEnclosingOwner(
  index: { sorted: readonly ExtractedSymbol[]; prefixMaxEnd: readonly number[] },
  offset: number,
  rootComponentUid: string | undefined
): string | undefined {
  const { sorted, prefixMaxEnd } = index;
  if (sorted.length === 0) return rootComponentUid;
  // Upper bound: last symbol with startOffset <= offset
  let lo = 0;
  let hi = sorted.length - 1;
  let upper = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]!.startOffset <= offset) {
      upper = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  let best: ExtractedSymbol | undefined;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (let i = upper; i >= 0; i--) {
    if (prefixMaxEnd[i]! < offset) break;
    const s = sorted[i]!;
    if (offset > s.endOffset) continue;
    const span = s.endOffset - s.startOffset;
    if (
      span < bestSpan ||
      (span === bestSpan && best && best.symbolUid === rootComponentUid && s.symbolUid !== rootComponentUid)
    ) {
      best = s;
      bestSpan = span;
    }
  }
  return best?.symbolUid ?? rootComponentUid;
}
