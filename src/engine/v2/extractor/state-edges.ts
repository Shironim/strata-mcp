import ts from 'typescript';
import { mapToOriginal } from './ast-utils';
import { isStoreCallName, type LocalStateBindings } from './state-bindings';
import { MUTATING_COLLECTION_METHODS, STORE_MUTATOR_METHODS } from './store-schema';
import type { Tier1ExtractionContext } from './types';

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

export interface StateEdgeTracker {
  ctx: Tier1ExtractionContext;
  bindings: LocalStateBindings;
  writeValueStartOffsets: Set<number>;
}

function unwrapAccessChain(
  expr: ts.Expression
): { rootIdent: ts.Identifier; segments: string[]; accessNodes: ts.Expression[] } | null {
  const segments: string[] = [];
  const accessNodes: ts.Expression[] = [];
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    accessNodes.push(cur);
    if (ts.isPropertyAccessExpression(cur)) {
      segments.unshift(cur.name.text);
    } else {
      segments.unshift('[]');
    }
    cur = cur.expression;
  }
  if (!ts.isIdentifier(cur)) return null;
  return { rootIdent: cur, segments, accessNodes };
}

function emitStateEdge(
  ctx: Tier1ExtractionContext,
  spanNode: ts.Node,
  targetName: string,
  edgeKind: 'reads_state' | 'writes_state',
  targetFilePath?: string,
  payload?: Record<string, unknown>
): void {
  const { doc, rawContent, rawLineStarts, sf, edges, findEnclosingSymbolUid } = ctx;
  const pos = mapToOriginal(doc, rawContent, rawLineStarts, spanNode.getStart(sf), spanNode.getEnd());
  edges.push({
    sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
    ...(targetFilePath ? { targetFilePath } : {}),
    targetName,
    edgeKind,
    isDynamic: false,
    confidence: 'syntax',
    lineNumber: pos.startLine,
    startOffset: pos.startOffset,
    endOffset: pos.endOffset,
    ...(payload ? { payload } : {}),
  });
}

function markChainHandled(
  sf: ts.SourceFile,
  writeValueStartOffsets: Set<number>,
  chain: { rootIdent: ts.Identifier; accessNodes: ts.Expression[] }
): void {
  writeValueStartOffsets.add(chain.rootIdent.getStart(sf));
  for (const an of chain.accessNodes) {
    writeValueStartOffsets.add(an.getStart(sf));
  }
}

function tryHandleStateMutationExpr(
  targetExpr: ts.Expression,
  outerNode: ts.Node,
  tracker: StateEdgeTracker
): boolean {
  const { ctx, bindings, writeValueStartOffsets } = tracker;
  const { sf, importTargetByLocal } = ctx;
  const { isSvelteFile, useStateVars, storeInstanceVars, destructuredStoreMembers, contextInstanceVars } =
    bindings;

  const chain = unwrapAccessChain(targetExpr);
  if (!chain) return false;
  const rootName = chain.rootIdent.text;

  // A. Nuxt useState var (.value = ...)
  if (useStateVars.has(rootName) && chain.segments[0] === 'value') {
    markChainHandled(sf, writeValueStartOffsets, chain);
    emitStateEdge(ctx, outerNode, useStateVars.get(rootName)!, 'writes_state', undefined, {
      stateVar: rootName,
    });
    return true;
  }

  // B. Pinia / Zustand store instance direct property write (store.items = ... / store.nested.x = ...)
  if (storeInstanceVars.has(rootName) && chain.segments.length >= 1) {
    const sb = storeInstanceVars.get(rootName)!;
    markChainHandled(sf, writeValueStartOffsets, chain);
    emitStateEdge(ctx, outerNode, sb.storeName, 'writes_state', sb.targetFilePath, {
      storeVar: rootName,
      member: chain.segments[0],
    });
    return true;
  }

  // C. Destructured storeToRefs ref (.value = ...) or destructured reactive store property
  if (destructuredStoreMembers.has(rootName)) {
    const dm = destructuredStoreMembers.get(rootName)!;
    if ((dm.isRef && chain.segments[0] === 'value') || chain.segments.length >= 1) {
      markChainHandled(sf, writeValueStartOffsets, chain);
      emitStateEdge(ctx, outerNode, dm.storeName, 'writes_state', dm.targetFilePath, {
        storeVar: rootName,
        member: dm.memberName,
      });
      return true;
    }
  }

  // D. React Context mutable property assignment (ctx.current = ...)
  if (contextInstanceVars.has(rootName) && chain.segments.length >= 1) {
    const cb = contextInstanceVars.get(rootName)!;
    markChainHandled(sf, writeValueStartOffsets, chain);
    emitStateEdge(ctx, outerNode, cb.ctxName, 'writes_state', cb.targetFilePath, {
      contextVar: rootName,
      member: chain.segments[0],
    });
    return true;
  }

  // E. Svelte $store auto-subscription write ($cart = ... / $cart.items = ...)
  if (isSvelteFile && rootName.startsWith('$') && rootName.length > 1) {
    const imp = importTargetByLocal.get(rootName.slice(1));
    if (imp?.targetFilePath) {
      markChainHandled(sf, writeValueStartOffsets, chain);
      emitStateEdge(ctx, outerNode, imp.exportedName, 'writes_state', imp.targetFilePath, {
        importedStateCandidate: true,
        isMutation: true,
        svelteAutoSub: true,
      });
      return true;
    }
  }

  // F. Imported workspace reactive singleton write (globalRef.value = ... / globalReactive.prop = ...)
  const imp = importTargetByLocal.get(rootName);
  if (imp?.targetFilePath && chain.segments.length >= 1) {
    markChainHandled(sf, writeValueStartOffsets, chain);
    emitStateEdge(ctx, outerNode, imp.exportedName, 'writes_state', imp.targetFilePath, {
      importedStateCandidate: true,
      isMutation: true,
      member: chain.segments[0],
    });
    return true;
  }

  return false;
}

/**
 * Emits `writes_state` edges for Vue `v-model` / Svelte `bind:*` two-way template bindings.
 */
export function tryHandleTemplateModelStateEdge(node: ts.Node, tracker: StateEdgeTracker): void {
  const { ctx, bindings, writeValueStartOffsets } = tracker;
  const { doc, sf, importTargetByLocal } = ctx;
  const { isSvelteFile, useStateVars, storeInstanceVars, destructuredStoreMembers } = bindings;

  if (
    !(ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) ||
    writeValueStartOffsets.has(node.getStart(sf))
  ) {
    return;
  }

  const spanInfo = doc.toOriginalSpan(node.getStart(sf), node.getEnd());
  if (spanInfo?.kind !== 'template-model') return;

  const chain = unwrapAccessChain(node as ts.Expression);
  if (!chain) return;
  const rootName = chain.rootIdent.text;

  if (useStateVars.has(rootName)) {
    markChainHandled(sf, writeValueStartOffsets, chain);
    emitStateEdge(ctx, node, useStateVars.get(rootName)!, 'writes_state', undefined, {
      stateVar: rootName,
      viaModel: true,
    });
  } else if (storeInstanceVars.has(rootName) && chain.segments.length >= 1) {
    const sb = storeInstanceVars.get(rootName)!;
    markChainHandled(sf, writeValueStartOffsets, chain);
    emitStateEdge(ctx, node, sb.storeName, 'writes_state', sb.targetFilePath, {
      storeVar: rootName,
      member: chain.segments[0],
      viaModel: true,
    });
  } else if (destructuredStoreMembers.has(rootName)) {
    const dm = destructuredStoreMembers.get(rootName)!;
    markChainHandled(sf, writeValueStartOffsets, chain);
    emitStateEdge(ctx, node, dm.storeName, 'writes_state', dm.targetFilePath, {
      storeVar: rootName,
      member: dm.memberName,
      viaModel: true,
    });
  } else if (isSvelteFile && rootName.startsWith('$') && rootName.length > 1) {
    const imp = importTargetByLocal.get(rootName.slice(1));
    if (imp?.targetFilePath) {
      markChainHandled(sf, writeValueStartOffsets, chain);
      emitStateEdge(ctx, node, imp.exportedName, 'writes_state', imp.targetFilePath, {
        importedStateCandidate: true,
        isMutation: true,
        svelteAutoSub: true,
        viaModel: true,
      });
    }
  } else {
    const imp = importTargetByLocal.get(rootName);
    if (imp?.targetFilePath) {
      markChainHandled(sf, writeValueStartOffsets, chain);
      emitStateEdge(ctx, node, imp.exportedName, 'writes_state', imp.targetFilePath, {
        importedStateCandidate: true,
        isMutation: true,
        viaModel: true,
      });
    }
  }
}

/**
 * Handles assignment expressions, increment/decrement mutations, and state read expressions.
 */
export function tryHandleStateReadWriteNode(node: ts.Node, tracker: StateEdgeTracker): void {
  const { ctx, bindings, writeValueStartOffsets } = tracker;
  const { sf, importTargetByLocal } = ctx;
  const { isSvelteFile, useStateVars, destructuredStoreMembers } = bindings;

  if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
    tryHandleStateMutationExpr(node.left, node, tracker);
  } else if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    tryHandleStateMutationExpr(node.operand, node, tracker);
  } else if (ts.isPropertyAccessExpression(node) && !writeValueStartOffsets.has(node.getStart(sf))) {
    if (node.name.text === 'props' && ts.isIdentifier(node.expression) && node.expression.text === '$page') {
      writeValueStartOffsets.add(node.getStart(sf));
      emitStateEdge(ctx, node, 'inertia:$page.props', 'reads_state', undefined, {
        inertiaSharedProps: true,
      });
    } else if (node.name.text === 'value' && ts.isIdentifier(node.expression)) {
      const rootName = node.expression.text;
      if (useStateVars.has(rootName)) {
        emitStateEdge(ctx, node, useStateVars.get(rootName)!, 'reads_state', undefined, {
          stateVar: rootName,
        });
      } else if (destructuredStoreMembers.has(rootName)) {
        const dm = destructuredStoreMembers.get(rootName)!;
        if (dm.isRef) {
          writeValueStartOffsets.add(node.getStart(sf));
          emitStateEdge(ctx, node, dm.storeName, 'reads_state', dm.targetFilePath, {
            storeVar: rootName,
            member: dm.memberName,
          });
        }
      } else {
        const imp = importTargetByLocal.get(rootName);
        if (imp?.targetFilePath) {
          writeValueStartOffsets.add(node.getStart(sf));
          emitStateEdge(ctx, node, imp.exportedName, 'reads_state', imp.targetFilePath, {
            importedStateCandidate: true,
            isMutation: false,
          });
        }
      }
    }
  } else if (
    isSvelteFile &&
    ts.isIdentifier(node) &&
    node.text.startsWith('$') &&
    node.text.length > 1 &&
    !writeValueStartOffsets.has(node.getStart(sf))
  ) {
    const imp = importTargetByLocal.get(node.text.slice(1));
    if (imp?.targetFilePath) {
      writeValueStartOffsets.add(node.getStart(sf));
      emitStateEdge(ctx, node, imp.exportedName, 'reads_state', imp.targetFilePath, {
        importedStateCandidate: true,
        isMutation: false,
        svelteAutoSub: true,
      });
    }
  }
}

/**
 * Handles state-related identifier calls (`useXStore()`, `storeMethod()`, `setContext()`, `usePage()`).
 * Returns true if the identifier call was consumed as a state edge.
 */
export function tryHandleIdentifierStateCall(
  node: ts.CallExpression,
  callee: string,
  tracker: StateEdgeTracker
): boolean {
  const { ctx, bindings } = tracker;
  const { importTargetByLocal } = ctx;
  const { destructuredStoreMembers, contextSetters, hasInertiaImport } = bindings;

  if (isStoreCallName(callee)) {
    const imp = importTargetByLocal.get(callee);
    const storeName = imp?.exportedName && imp.exportedName !== 'default' ? imp.exportedName : callee;
    emitStateEdge(ctx, node, storeName, 'reads_state', imp?.targetFilePath);
    return true;
  }
  if (destructuredStoreMembers.has(callee)) {
    const dm = destructuredStoreMembers.get(callee)!;
    emitStateEdge(ctx, node, dm.storeName, 'reads_state', dm.targetFilePath, {
      storeVar: callee,
      member: dm.memberName,
      isStoreMethodCall: true,
    });
    return true;
  }
  if (contextSetters.has(callee)) {
    const cb = contextSetters.get(callee)!;
    emitStateEdge(ctx, node, cb.ctxName, 'writes_state', cb.targetFilePath, {
      contextSetter: callee,
    });
    return true;
  }
  if (callee === 'usePage') {
    const imp = importTargetByLocal.get(callee);
    if (imp?.specifier.includes('@inertiajs/') || hasInertiaImport) {
      emitStateEdge(ctx, node, 'inertia:$page.props', 'reads_state', imp?.targetFilePath, {
        inertiaSharedProps: true,
      });
    }
    return true;
  }
  return false;
}

/**
 * Handles property-access state mutations and store method calls (e.g., `store.$patch()`, `arr.push()`).
 */
export function tryHandlePropertyStateCall(
  node: ts.CallExpression,
  expr: ts.PropertyAccessExpression,
  tracker: StateEdgeTracker
): void {
  const { ctx, bindings, writeValueStartOffsets } = tracker;
  const { sf, importTargetByLocal } = ctx;
  const { isSvelteFile, useStateVars, storeInstanceVars, destructuredStoreMembers, contextInstanceVars } =
    bindings;

  const methodProp = expr.name.text;
  const receiverChain = unwrapAccessChain(expr.expression);
  if (!receiverChain) return;

  const rootName = receiverChain.rootIdent.text;
  const isCollectionMutator = MUTATING_COLLECTION_METHODS.has(methodProp);

  if (useStateVars.has(rootName) && receiverChain.segments[0] === 'value' && isCollectionMutator) {
    markChainHandled(sf, writeValueStartOffsets, receiverChain);
    writeValueStartOffsets.add(expr.getStart(sf));
    emitStateEdge(ctx, node, useStateVars.get(rootName)!, 'writes_state', undefined, {
      stateVar: rootName,
      method: methodProp,
    });
  } else if (storeInstanceVars.has(rootName)) {
    const sb = storeInstanceVars.get(rootName)!;
    if (receiverChain.segments.length === 0) {
      markChainHandled(sf, writeValueStartOffsets, receiverChain);
      writeValueStartOffsets.add(expr.getStart(sf));
      if (STORE_MUTATOR_METHODS.has(methodProp)) {
        emitStateEdge(ctx, node, sb.storeName, 'writes_state', sb.targetFilePath, {
          storeVar: rootName,
          member: methodProp,
        });
      } else {
        emitStateEdge(ctx, node, sb.storeName, 'reads_state', sb.targetFilePath, {
          storeVar: rootName,
          member: methodProp,
          isStoreMethodCall: true,
        });
      }
    } else if (isCollectionMutator) {
      markChainHandled(sf, writeValueStartOffsets, receiverChain);
      writeValueStartOffsets.add(expr.getStart(sf));
      emitStateEdge(ctx, node, sb.storeName, 'writes_state', sb.targetFilePath, {
        storeVar: rootName,
        member: receiverChain.segments[0],
        method: methodProp,
      });
    }
  } else if (
    receiverChain.segments.length === 0 &&
    isStoreCallName(rootName) &&
    STORE_MUTATOR_METHODS.has(methodProp)
  ) {
    const imp = importTargetByLocal.get(rootName);
    const storeName = imp?.exportedName && imp.exportedName !== 'default' ? imp.exportedName : rootName;
    markChainHandled(sf, writeValueStartOffsets, receiverChain);
    writeValueStartOffsets.add(expr.getStart(sf));
    emitStateEdge(ctx, node, storeName, 'writes_state', imp?.targetFilePath, {
      member: methodProp,
    });
  } else if (destructuredStoreMembers.has(rootName) && isCollectionMutator) {
    const dm = destructuredStoreMembers.get(rootName)!;
    if (!dm.isRef || receiverChain.segments[0] === 'value') {
      markChainHandled(sf, writeValueStartOffsets, receiverChain);
      writeValueStartOffsets.add(expr.getStart(sf));
      emitStateEdge(ctx, node, dm.storeName, 'writes_state', dm.targetFilePath, {
        storeVar: rootName,
        member: dm.memberName,
        method: methodProp,
      });
    }
  } else if (
    contextInstanceVars.has(rootName) &&
    receiverChain.segments.length === 0 &&
    /^(?:set[A-Z]|dispatch)/.test(methodProp)
  ) {
    const cb = contextInstanceVars.get(rootName)!;
    markChainHandled(sf, writeValueStartOffsets, receiverChain);
    writeValueStartOffsets.add(expr.getStart(sf));
    emitStateEdge(ctx, node, cb.ctxName, 'writes_state', cb.targetFilePath, {
      contextVar: rootName,
      contextSetter: methodProp,
    });
  } else if (isSvelteFile && rootName.startsWith('$') && rootName.length > 1 && isCollectionMutator) {
    const imp = importTargetByLocal.get(rootName.slice(1));
    if (imp?.targetFilePath) {
      markChainHandled(sf, writeValueStartOffsets, receiverChain);
      writeValueStartOffsets.add(expr.getStart(sf));
      emitStateEdge(ctx, node, imp.exportedName, 'writes_state', imp.targetFilePath, {
        importedStateCandidate: true,
        isMutation: true,
        svelteAutoSub: true,
        method: methodProp,
      });
    }
  } else {
    const imp = importTargetByLocal.get(rootName);
    if (imp?.targetFilePath) {
      const isSvelteOrNanostoreWrite =
        receiverChain.segments.length === 0 &&
        (methodProp === 'set' || methodProp === 'update' || methodProp === 'setKey');
      if (isSvelteOrNanostoreWrite || (receiverChain.segments.length >= 1 && isCollectionMutator)) {
        markChainHandled(sf, writeValueStartOffsets, receiverChain);
        writeValueStartOffsets.add(expr.getStart(sf));
        emitStateEdge(ctx, node, imp.exportedName, 'writes_state', imp.targetFilePath, {
          importedStateCandidate: true,
          isMutation: true,
          method: methodProp,
        });
      }
    }
  }
}
