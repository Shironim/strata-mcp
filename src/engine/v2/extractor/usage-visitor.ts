import ts from 'typescript';
import {
  extractMethodFromOptionsArg,
  extractUrlText,
  HTTP_CLIENT_METHODS,
  mapToOriginal,
} from './ast-utils';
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

/**
 * Phase 3: Lightweight AST scan for function calls, Pinia/Nuxt `useState` reads & writes,
 * provide/inject & React context usage, outbound HTTP calls, and template event handlers.
 */
export function extractAstUsageEdges(ctx: Tier1ExtractionContext): void {
  const {
    filePath,
    rawContent,
    rawLineStarts,
    doc,
    sf,
    symbols,
    edges,
    importTargetByLocal,
    findEnclosingSymbolUid,
  } = ctx;

  const localCallableNames = new Set<string>(
    symbols
      .filter((s) => s.kind === 'function' || s.kind === 'composable' || s.kind === 'store')
      .map((s) => s.name)
  );

  const useStateVars = new Map<string, string>();
  const writeValueStartOffsets = new Set<number>();

  const collectUseStateDecls = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === 'useState'
    ) {
      const firstArg = node.initializer.arguments[0];
      const stateKey =
        firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))
          ? firstArg.text
          : node.name.text;
      useStateVars.set(node.name.text, stateKey);
    }
    ts.forEachChild(node, collectUseStateDecls);
  };
  collectUseStateDecls(sf);

  const findUseStateValueAccess = (
    expr: ts.Expression
  ): { varName: string; stateKey: string; accessNode: ts.PropertyAccessExpression } | null => {
    let cur: ts.Expression = expr;
    while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      if (
        ts.isPropertyAccessExpression(cur) &&
        cur.name.text === 'value' &&
        ts.isIdentifier(cur.expression) &&
        useStateVars.has(cur.expression.text)
      ) {
        return {
          varName: cur.expression.text,
          stateKey: useStateVars.get(cur.expression.text)!,
          accessNode: cur,
        };
      }
      cur = cur.expression;
    }
    return null;
  };

  const visitExpr = (node: ts.Node): void => {
    if (
      useStateVars.size > 0 &&
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)
    ) {
      const target = findUseStateValueAccess(node.left);
      if (target) {
        writeValueStartOffsets.add(target.accessNode.getStart(sf));
        const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
        edges.push({
          sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
          targetName: target.stateKey,
          edgeKind: 'writes_state',
          isDynamic: false,
          confidence: 'syntax',
          lineNumber: pos.startLine,
          startOffset: pos.startOffset,
          endOffset: pos.endOffset,
          payload: { stateVar: target.varName },
        });
      }
    } else if (
      useStateVars.size > 0 &&
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const target = findUseStateValueAccess(node.operand);
      if (target) {
        writeValueStartOffsets.add(target.accessNode.getStart(sf));
        const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
        edges.push({
          sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
          targetName: target.stateKey,
          edgeKind: 'writes_state',
          isDynamic: false,
          confidence: 'syntax',
          lineNumber: pos.startLine,
          startOffset: pos.startOffset,
          endOffset: pos.endOffset,
          payload: { stateVar: target.varName },
        });
      }
    } else if (
      useStateVars.size > 0 &&
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'value' &&
      ts.isIdentifier(node.expression) &&
      useStateVars.has(node.expression.text) &&
      !writeValueStartOffsets.has(node.getStart(sf))
    ) {
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
      edges.push({
        sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
        targetName: useStateVars.get(node.expression.text)!,
        edgeKind: 'reads_state',
        isDynamic: false,
        confidence: 'syntax',
        lineNumber: pos.startLine,
        startOffset: pos.startOffset,
        endOffset: pos.endOffset,
        payload: { stateVar: node.expression.text },
      });
    }

    // Track PascalCase component identifier references passed in object literals (e.g. `{ ProseImg: DocsProseImg }`)
    if (
      (ts.isPropertyAssignment(node) && ts.isIdentifier(node.initializer)) ||
      ts.isShorthandPropertyAssignment(node)
    ) {
      const refIdent = ts.isPropertyAssignment(node)
        ? (node.initializer as ts.Identifier)
        : node.name;
      const refName = refIdent.text;
      if (/^[A-Z][A-Za-z0-9]+$/.test(refName)) {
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

    if (ts.isCallExpression(node)) {
      const expr = node.expression;

      if (ts.isIdentifier(expr)) {
        const callee = expr.text;
        if (/^use[A-Z][A-Za-z0-9_$]*Store$/.test(callee)) {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
          const imp = importTargetByLocal.get(callee);
          edges.push({
            sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
            targetFilePath: imp?.targetFilePath,
            targetName: callee,
            edgeKind: 'reads_state',
            isDynamic: false,
            confidence: 'syntax',
            lineNumber: pos.startLine,
            startOffset: pos.startOffset,
            endOffset: pos.endOffset,
          });
        } else if (callee === 'fetch' || callee === '$fetch' || callee === 'useFetch' || callee === 'useLazyFetch') {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
          const { url, isDynamic } = extractUrlText(node.arguments[0], sf);
          const { method, isDynamicMethod } = extractMethodFromOptionsArg(node.arguments[1]);
          edges.push({
            sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
            targetName: url,
            edgeKind: 'outbound_http',
            isDynamic: isDynamic || isDynamicMethod,
            confidence: 'syntax',
            lineNumber: pos.startLine,
            startOffset: pos.startOffset,
            endOffset: pos.endOffset,
            payload: { client: callee, url, method, isDynamicMethod },
          });
        } else if (callee === 'useSWR' || callee === 'useSWRMutation') {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
          const { url, isDynamic } = extractUrlText(node.arguments[0], sf);
          const isMutation = callee === 'useSWRMutation';
          edges.push({
            sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
            targetName: url,
            edgeKind: 'outbound_http',
            isDynamic: isDynamic || isMutation,
            confidence: 'syntax',
            lineNumber: pos.startLine,
            startOffset: pos.startOffset,
            endOffset: pos.endOffset,
            payload: { client: callee, url, method: isMutation ? 'DYNAMIC' : 'GET', isDynamicMethod: isMutation },
          });
        } else if (callee === 'useContext' || callee === 'inject') {
          const arg0 = node.arguments[0];
          const ctxName =
            arg0 && ts.isIdentifier(arg0)
              ? arg0.text
              : arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))
                ? arg0.text
                : undefined;
          if (ctxName) {
            const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
            const imp = ts.isIdentifier(arg0!) ? importTargetByLocal.get(ctxName) : undefined;
            edges.push({
              sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
              targetFilePath: imp?.targetFilePath,
              targetName: ctxName,
              edgeKind: 'consumes_context',
              isDynamic: false,
              confidence: 'syntax',
              lineNumber: pos.startLine,
              startOffset: pos.startOffset,
              endOffset: pos.endOffset,
            });
          }
        } else if (callee === 'provide') {
          const arg0 = node.arguments[0];
          const ctxName =
            arg0 && ts.isIdentifier(arg0)
              ? arg0.text
              : arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))
                ? arg0.text
                : undefined;
          if (ctxName) {
            const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
            const imp = ts.isIdentifier(arg0!) ? importTargetByLocal.get(ctxName) : undefined;
            edges.push({
              sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
              targetFilePath: imp?.targetFilePath,
              targetName: ctxName,
              edgeKind: 'provides_context',
              isDynamic: false,
              confidence: 'syntax',
              lineNumber: pos.startLine,
              startOffset: pos.startOffset,
              endOffset: pos.endOffset,
            });
          }
        } else if (importTargetByLocal.has(callee)) {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
          const imp = importTargetByLocal.get(callee)!;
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
            ...(imp.exportedName !== callee ? { payload: { exportedName: imp.exportedName } } : {}),
          });
        } else if (localCallableNames.has(callee)) {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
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
          });
        } else if (callee !== 'useState' && /^use[A-Z][A-Za-z0-9_$]*$/.test(callee)) {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
          edges.push({
            sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
            targetName: callee,
            edgeKind: 'calls',
            isDynamic: false,
            confidence: 'heuristic',
            lineNumber: pos.startLine,
            startOffset: pos.startOffset,
            endOffset: pos.endOffset,
          });
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const methodProp = expr.name.text;
        if (methodProp === 'useContext') {
          const arg0 = node.arguments[0];
          const ctxName = arg0 && ts.isIdentifier(arg0) ? arg0.text : undefined;
          if (ctxName) {
            const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
            const imp = importTargetByLocal.get(ctxName);
            edges.push({
              sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
              targetFilePath: imp?.targetFilePath,
              targetName: ctxName,
              edgeKind: 'consumes_context',
              isDynamic: false,
              confidence: 'syntax',
              lineNumber: pos.startLine,
              startOffset: pos.startOffset,
              endOffset: pos.endOffset,
            });
          }
        }
        const lowerMethodProp = methodProp.toLowerCase();
        if (HTTP_CLIENT_METHODS.has(lowerMethodProp)) {
          const receiverText = expr.expression.getText(sf);
          const receiverLeaf = ts.isIdentifier(expr.expression)
            ? expr.expression.text
            : ts.isPropertyAccessExpression(expr.expression)
              ? expr.expression.name.text
              : '';
          const imp = receiverLeaf ? importTargetByLocal.get(receiverLeaf) : undefined;
          const isHttpClient =
            /^(?:\$?axios|\$?http|api|apiClient|httpClient|ky|got|request)$/i.test(receiverLeaf) ||
            Boolean(imp && /(?:^|\/)(?:api|axios|http|client)(?:\.[a-z]+)?$/i.test(imp.specifier));
          if (isHttpClient && node.arguments.length > 0) {
            const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
            let url: string;
            let isDynamic: boolean;
            let method = methodProp.toUpperCase();
            let isDynamicMethod = false;

            if (lowerMethodProp === 'request') {
              const arg0 = node.arguments[0];
              if (arg0 && ts.isObjectLiteralExpression(arg0)) {
                let urlPropExpr: ts.Expression | undefined;
                for (const p of arg0.properties) {
                  if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'url') {
                    urlPropExpr = p.initializer;
                  }
                }
                const extracted = extractUrlText(urlPropExpr, sf);
                url = extracted.url;
                isDynamic = extracted.isDynamic;
                const mRes = extractMethodFromOptionsArg(arg0);
                method = mRes.method;
                isDynamicMethod = mRes.isDynamicMethod;
              } else {
                const extracted = extractUrlText(arg0, sf);
                url = extracted.url;
                isDynamic = true;
                method = 'DYNAMIC';
                isDynamicMethod = true;
              }
            } else {
              const extracted = extractUrlText(node.arguments[0], sf);
              url = extracted.url;
              isDynamic = extracted.isDynamic;
            }

            edges.push({
              sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
              targetName: url,
              edgeKind: 'outbound_http',
              isDynamic: isDynamic || isDynamicMethod,
              confidence: 'syntax',
              lineNumber: pos.startLine,
              startOffset: pos.startOffset,
              endOffset: pos.endOffset,
              payload: { client: receiverText, url, method, isDynamicMethod },
            });
          }
        }
      }
    }
    ts.forEachChild(node, visitExpr);
  };
  visitExpr(sf);

  // Also scan __strata_template__ for local callable references (e.g. @submit.prevent="onSubmit")
  if (localCallableNames.size > 0) {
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
}
