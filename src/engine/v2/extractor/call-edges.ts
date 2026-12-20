import ts from 'typescript';
import { mapToOriginal } from './ast-utils';
import { extractEndpointOptionsFromCall, extractPositionalHttpArgs } from './http-edges';
import type { Tier1ExtractionContext } from './types';

const JS_BUILTIN_PASCAL_GLOBALS = new Set<string>([
  'Object', 'Number', 'String', 'Boolean', 'Array', 'Function', 'Symbol', 'BigInt',
  'Infinity', 'NaN', 'AggregateError', 'EvalError', 'URIError',
  'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Proxy', 'Reflect', 'Intl', 'JSON', 'Math',
  'URL', 'URLSearchParams', 'Headers', 'Request', 'Response', 'FormData', 'Blob', 'File',
  'AbortController', 'Event', 'CustomEvent', 'HTMLElement', 'Element', 'Node', 'Document',
  'Window', 'Buffer', 'Int8Array', 'Int16Array', 'Int32Array', 'Uint8Array', 'Uint16Array',
  'Uint32Array', 'Float32Array', 'Float64Array', 'ArrayBuffer', 'DataView', 'WeakRef',
]);

const VUE_MACRO_CALLEES = new Set<string>([
  'defineProps', 'defineEmits', 'withDefaults', 'defineModel', 'defineSlots', 'defineOptions',
]);

const NON_AUTOIMPORT_BUILTIN_CALLEES = new Set<string>([
  ...VUE_MACRO_CALLEES,
  'defineExpose', 'definePageMeta', 'defineNuxtComponent', 'defineNuxtPlugin',
  'defineNuxtRouteMiddleware', 'defineEventHandler', 'defineCachedEventHandler',
  'defineNitroPlugin', 'defineRouteRules',
  'ref', 'reactive', 'computed', 'watch', 'watchEffect', 'watchPostEffect', 'watchSyncEffect',
  'shallowRef', 'shallowReactive', 'readonly', 'toRef', 'toRefs', 'unref', 'isRef', 'nextTick',
  'onMounted', 'onUnmounted', 'onBeforeMount', 'onBeforeUnmount', 'onUpdated', 'onBeforeUpdate',
  'onActivated', 'onDeactivated', 'onErrorCaptured', 'onServerPrefetch', 'markRaw', 'toRaw',
  'h', 'resolveComponent', 'createApp', 'defineComponent', 'defineAsyncComponent',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'requestAnimationFrame', 'cancelAnimationFrame',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'decodeURI',
  'encodeURIComponent', 'decodeURIComponent', 'atob', 'btoa', 'structuredClone',
  'alert', 'confirm', 'prompt', 'eval', 'require', 'import', 'super',
  'Boolean', 'Number', 'String', 'Symbol', 'BigInt', 'Object', 'Array', 'Function',
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Date', 'RegExp', 'Map', 'Set',
  'WeakMap', 'WeakSet', 'Promise', 'URL', 'URLSearchParams', 'FormData', 'Headers',
  'Request', 'Response', 'Blob', 'File', 'AbortController',
]);

function isInsideVueMacroCall(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isCallExpression(cur) &&
      ts.isIdentifier(cur.expression) &&
      VUE_MACRO_CALLEES.has(cur.expression.text)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Tracks PascalCase component identifier references passed in object literals (e.g. `{ ProseImg: DocsProseImg }`).
 */
export function tryHandleObjectRefRenderEdge(node: ts.Node, ctx: Tier1ExtractionContext): void {
  if (!/\.(?:vue|tsx|jsx|svelte|astro)$/i.test(ctx.doc.originalPath)) {
    return;
  }
  if (
    !(ts.isPropertyAssignment(node) && ts.isIdentifier(node.initializer)) &&
    !ts.isShorthandPropertyAssignment(node)
  ) {
    return;
  }

  const { doc, rawContent, rawLineStarts, sf, edges, importTargetByLocal, findEnclosingSymbolUid } = ctx;
  const refIdent = ts.isPropertyAssignment(node) ? (node.initializer as ts.Identifier) : node.name;
  const refName = refIdent.text;

  if (
    /^[A-Z][A-Za-z0-9]+$/.test(refName) &&
    !/^[A-Z0-9_]+$/.test(refName) &&
    !JS_BUILTIN_PASCAL_GLOBALS.has(refName) &&
    !isInsideVueMacroCall(node)
  ) {
    const imp = importTargetByLocal.get(refName);
    if (!imp || imp.specifier === '#components' || imp.specifier === '#build/components') {
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, refIdent.getStart(sf), refIdent.getEnd());
      edges.push({
        sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
        targetFilePath: imp?.targetFilePath,
        targetName: imp?.exportedName ?? refName,
        edgeKind: 'renders',
        isDynamic: false,
        confidence: 'heuristic',
        lineNumber: pos.startLine,
        startOffset: pos.startOffset,
        endOffset: pos.endOffset,
        payload: { viaObjectRef: true },
      });
    }
  }
}

/**
 * Emits `consumes_context` / `provides_context` edges for `useContext`, `inject`, and `provide`.
 */
export function tryHandleContextCallEdge(
  node: ts.CallExpression,
  callee: string,
  allowStringLiteralArg: boolean,
  ctx: Tier1ExtractionContext
): boolean {
  if (callee !== 'useContext' && callee !== 'inject' && callee !== 'provide') {
    return false;
  }

  const { doc, rawContent, rawLineStarts, sf, edges, importTargetByLocal, findEnclosingSymbolUid } = ctx;
  const arg0 = node.arguments[0];
  const ctxName =
    arg0 && ts.isIdentifier(arg0)
      ? arg0.text
      : allowStringLiteralArg &&
          arg0 &&
          (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))
        ? arg0.text
        : undefined;

  if (ctxName) {
    const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
    const imp = arg0 && ts.isIdentifier(arg0) ? importTargetByLocal.get(ctxName) : undefined;
    edges.push({
      sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
      targetFilePath: imp?.targetFilePath,
      targetName: ctxName,
      edgeKind: callee === 'provide' ? 'provides_context' : 'consumes_context',
      isDynamic: false,
      confidence: 'syntax',
      lineNumber: pos.startLine,
      startOffset: pos.startOffset,
      endOffset: pos.endOffset,
    });
  }
  return true;
}

/**
 * Emits `calls` edges for namespace-imported calls (e.g. `import * as api from './api'; api.fetchUser()`).
 */
export function tryHandleNamespaceCallEdge(
  node: ts.CallExpression,
  expr: ts.PropertyAccessExpression,
  ctx: Tier1ExtractionContext
): boolean {
  if (!ts.isIdentifier(expr.expression)) return false;
  const nsName = expr.expression.text;
  const imp = ctx.importTargetByLocal.get(nsName);
  if (!imp || imp.exportedName !== '*') return false;

  const { doc, rawContent, rawLineStarts, sf, edges, findEnclosingSymbolUid } = ctx;
  const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
  const endpointOptions = extractEndpointOptionsFromCall(node.arguments);
  const positionalHttp = extractPositionalHttpArgs(node.arguments, sf);
  const payload: Record<string, unknown> = {
    viaNamespace: nsName,
    ...(endpointOptions ? { endpointOptions } : {}),
    ...(positionalHttp ?? {}),
  };
  edges.push({
    sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
    targetFilePath: imp.targetFilePath,
    targetName: expr.name.text,
    edgeKind: 'calls',
    isDynamic: false,
    confidence: 'syntax',
    lineNumber: pos.startLine,
    startOffset: pos.startOffset,
    endOffset: pos.endOffset,
    payload,
  });
  return true;
}

/**
 * Emits `calls` edges for imported, local, composable (`useX`), or Nuxt auto-imported identifier calls.
 */
export function tryHandleIdentifierCallEdge(
  node: ts.CallExpression,
  callee: string,
  localCallableNames: Set<string>,
  ctx: Tier1ExtractionContext
): void {
  const {
    filePath,
    doc,
    rawContent,
    rawLineStarts,
    sf,
    edges,
    importTargetByLocal,
    findEnclosingSymbolUid,
    packageRouter,
  } = ctx;

  if (importTargetByLocal.has(callee)) {
    const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
    const imp = importTargetByLocal.get(callee)!;
    const endpointOptions = extractEndpointOptionsFromCall(node.arguments);
    const positionalHttp = extractPositionalHttpArgs(node.arguments, sf);
    const payload: Record<string, unknown> = {
      ...(imp.exportedName !== callee ? { exportedName: imp.exportedName } : {}),
      ...(endpointOptions ? { endpointOptions } : {}),
      ...(positionalHttp ?? {}),
    };
    edges.push({
      sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
      targetFilePath: imp.targetFilePath,
      targetName: callee,
      edgeKind: 'calls',
      isDynamic: false,
      confidence: 'syntax',
      lineNumber: pos.startLine,
      startOffset: pos.startOffset,
      endOffset: pos.endOffset,
      ...(Object.keys(payload).length > 0 ? { payload } : {}),
    });
  } else if (localCallableNames.has(callee)) {
    const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
    const positionalHttp = extractPositionalHttpArgs(node.arguments, sf);
    edges.push({
      sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
      targetFilePath: filePath,
      targetName: callee,
      edgeKind: 'calls',
      isDynamic: false,
      confidence: 'syntax',
      lineNumber: pos.startLine,
      startOffset: pos.startOffset,
      endOffset: pos.endOffset,
      ...(positionalHttp ? { payload: positionalHttp } : {}),
    });
  } else if (
    (callee !== 'useState' && /^use[A-Z][A-Za-z0-9_$]*$/.test(callee)) ||
    (packageRouter === 'nuxt' &&
      !NON_AUTOIMPORT_BUILTIN_CALLEES.has(callee) &&
      /^[a-z_$][A-Za-z0-9_$]*$/.test(callee))
  ) {
    const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
    const endpointOptions = extractEndpointOptionsFromCall(node.arguments);
    const positionalHttp = extractPositionalHttpArgs(node.arguments, sf);
    const payload: Record<string, unknown> = {
      ...(endpointOptions ? { endpointOptions } : {}),
      ...(positionalHttp ?? {}),
    };
    edges.push({
      sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
      targetName: callee,
      edgeKind: 'calls',
      isDynamic: false,
      confidence: 'heuristic',
      lineNumber: pos.startLine,
      startOffset: pos.startOffset,
      endOffset: pos.endOffset,
      ...(Object.keys(payload).length > 0 ? { payload } : {}),
    });
  }
}

/**
 * Scans `__strata_template__` for local callable references (e.g. `@submit.prevent="onSubmit"`).
 */
export function extractTemplateEventEdges(
  localCallableNames: Set<string>,
  ctx: Tier1ExtractionContext
): void {
  if (localCallableNames.size === 0) return;

  const { filePath, doc, rawContent, rawLineStarts, sf, edges, findEnclosingSymbolUid } = ctx;
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === '__strata_template__' && stmt.body) {
      const seenTemplateCalls = new Set<string>();
      const walkTpl = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && localCallableNames.has(n.text)) {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, n.getStart(sf), n.getEnd());
          const key = `${n.text}:${pos.startLine}`;
          if (!seenTemplateCalls.has(key)) {
            seenTemplateCalls.add(key);
            edges.push({
              sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
              targetFilePath: filePath,
              targetName: n.text,
              edgeKind: 'listens_event',
              isDynamic: false,
              confidence: 'syntax',
              lineNumber: pos.startLine,
              startOffset: pos.startOffset,
              endOffset: pos.endOffset,
            });
          }
        }
        ts.forEachChild(n, walkTpl);
      };
      walkTpl(stmt.body);
    }
  }
}
