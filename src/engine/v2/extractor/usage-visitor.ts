import ts from 'typescript';
import { mapToOriginal } from './ast-utils';
import {
  extractTemplateEventEdges,
  tryHandleContextCallEdge,
  tryHandleIdentifierCallEdge,
  tryHandleNamespaceCallEdge,
  tryHandleObjectRefRenderEdge,
} from './call-edges';
import {
  tryHandleFetchOrSwrCall,
  tryHandleInertiaLinkJsx,
  tryHandlePropertyHttpOrInertiaCall,
} from './http-edges';
import { collectLocalStateBindings } from './state-bindings';
import {
  tryHandleIdentifierStateCall,
  tryHandlePropertyStateCall,
  tryHandleStateReadWriteNode,
  tryHandleTemplateModelStateEdge,
  type StateEdgeTracker,
} from './state-edges';
import type { Tier1ExtractionContext } from './types';

/**
 * Phase 3: Lightweight AST scan for function calls, Pinia/Nuxt `useState` reads & writes,
 * provide/inject & React context usage, outbound HTTP calls, and template event handlers.
 */
export function extractAstUsageEdges(ctx: Tier1ExtractionContext): void {
  const { sf, symbols } = ctx;

  const localCallableNames = new Set<string>(
    symbols
      .filter((s) => s.kind === 'function' || s.kind === 'composable' || s.kind === 'store')
      .map((s) => s.name)
  );

  const bindings = collectLocalStateBindings(ctx);
  const tracker: StateEdgeTracker = {
    ctx,
    bindings,
    writeValueStartOffsets: new Set<number>(),
  };

  const visitExpr = (node: ts.Node): void => {
    // 0. Two-way template binding (Vue v-model="..." / Svelte bind:value="...")
    tryHandleTemplateModelStateEdge(node, tracker);

    // 1. Assignments, ++/--, and reads on tracked state bindings
    tryHandleStateReadWriteNode(node, tracker);

    // 2. PascalCase component identifier references passed in object literals
    tryHandleObjectRefRenderEdge(node, ctx);

    // 3. Call expressions (state, HTTP/Inertia, context, function calls)
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        const callee = expr.text;
        const handled =
          tryHandleIdentifierStateCall(node, callee, tracker) ||
          tryHandleFetchOrSwrCall(node, callee, ctx) ||
          tryHandleContextCallEdge(node, callee, true, ctx);
        if (!handled) {
          tryHandleIdentifierCallEdge(node, callee, localCallableNames, ctx);
        }
      } else if (expr.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const arg = node.arguments[0]!;
        if (ts.isStringLiteralLike(arg) && arg.text.trim()) {
          const specifier = arg.text;
          const pos = mapToOriginal(
            ctx.doc,
            ctx.rawContent,
            ctx.rawLineStarts,
            node.getStart(sf),
            node.getEnd()
          );
          ctx.edges.push({
            sourceSymbolUid: ctx.findEnclosingSymbolUid(node.getStart(sf)) ?? ctx.rootComponentUid,
            targetFilePath: ctx.resolveImportTarget(specifier),
            targetName: specifier,
            edgeKind: 'imports',
            isDynamic: true,
            confidence: 'syntax',
            lineNumber: pos.startLine,
            startOffset: pos.startOffset,
            endOffset: pos.endOffset,
            payload: { isDynamicImport: true },
          });
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        tryHandlePropertyStateCall(node, expr, tracker);
        if (expr.name.text === 'useContext') {
          tryHandleContextCallEdge(node, 'useContext', false, ctx);
        }
        tryHandlePropertyHttpOrInertiaCall(node, expr, bindings, ctx);
        tryHandleNamespaceCallEdge(node, expr, ctx);
      }
    }

    // 4. Inertia <Link href="..." /> / <InertiaLink href="..." /> navigation boundaries
    tryHandleInertiaLinkJsx(node, bindings.hasInertiaImport, ctx);

    ts.forEachChild(node, visitExpr);
  };

  visitExpr(sf);

  // 5. Scan __strata_template__ for local callable references (e.g. @submit.prevent="onSubmit")
  extractTemplateEventEdges(localCallableNames, ctx);
}
