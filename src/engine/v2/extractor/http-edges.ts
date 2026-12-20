import ts from 'typescript';
import {
  extractMethodFromOptionsArg,
  extractUrlText,
  HTTP_CLIENT_METHODS,
  mapToOriginal,
} from './ast-utils';
import type { LocalStateBindings } from './state-bindings';
import type { Tier1ExtractionContext } from './types';

const ENDPOINT_OPTION_KEYS = new Set([
  'apiEndpoint',
  'endpoint',
  'url',
  'path',
  'baseUrl',
  'apiBase',
]);

export function extractEndpointOptionsFromCall(
  args: ts.NodeArray<ts.Expression>
): Record<string, string> | undefined {
  let found: Record<string, string> | undefined;
  for (const arg of args) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : undefined;
      if (!key || !ENDPOINT_OPTION_KEYS.has(key)) continue;
      if (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer)) {
        const val = prop.initializer.text.trim();
        if (val) {
          if (!found) found = {};
          found[key] = val;
        }
      }
    }
  }
  return found;
}

export function extractPositionalHttpArgs(
  args: ts.NodeArray<ts.Expression>,
  sf: ts.SourceFile
): { positionalUrl: string; positionalMethod?: string; isDynamicMethod?: boolean } | undefined {
  const arg0 = args[0];
  if (!arg0) return undefined;
  if (
    !ts.isStringLiteral(arg0) &&
    !ts.isNoSubstitutionTemplateLiteral(arg0) &&
    !ts.isTemplateExpression(arg0)
  ) {
    return undefined;
  }
  const { url } = extractUrlText(arg0, sf);
  const trimmed = url.trim();
  if (!/^(?:\/|https?:\/\/)/.test(trimmed)) return undefined;
  const { method, isDynamicMethod } = extractMethodFromOptionsArg(args[1]);
  return {
    positionalUrl: trimmed,
    positionalMethod: method,
    ...(isDynamicMethod ? { isDynamicMethod: true } : {}),
  };
}

function bindingPatternContainsName(pattern: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(pattern)) return pattern.text === name;
  for (const el of pattern.elements) {
    if (ts.isOmittedExpression(el)) continue;
    if (bindingPatternContainsName(el.name, name)) return true;
  }
  return false;
}

function isLocalBindingShadowing(node: ts.Node, identifier: string): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isFunctionLike(cur) &&
      cur.parameters.some((p) => bindingPatternContainsName(p.name, identifier))
    ) {
      return true;
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === identifier) return true;
        if (ts.isClassDeclaration(stmt) && stmt.name?.text === identifier) return true;
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (bindingPatternContainsName(decl.name, identifier)) return true;
          }
        }
        if (ts.isImportDeclaration(stmt) && stmt.importClause) {
          if (stmt.importClause.name?.text === identifier) return true;
          const nb = stmt.importClause.namedBindings;
          if (nb && ts.isNamespaceImport(nb) && nb.name.text === identifier) return true;
          if (
            nb &&
            ts.isNamedImports(nb) &&
            nb.elements.some((el) => el.name.text === identifier)
          ) {
            return true;
          }
        }
      }
    }
    if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingPatternContainsName(cur.variableDeclaration.name, identifier)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Handles `fetch`, `$fetch`, `useFetch`, `useLazyFetch`, `useSWR`, and `useSWRMutation` calls.
 * Returns true if handled.
 */
export function tryHandleFetchOrSwrCall(
  node: ts.CallExpression,
  callee: string,
  ctx: Tier1ExtractionContext
): boolean {
  const { doc, rawContent, rawLineStarts, sf, edges, findEnclosingSymbolUid } = ctx;

  if (callee === 'fetch' || callee === '$fetch' || callee === 'useFetch' || callee === 'useLazyFetch') {
    if (callee === 'fetch' && isLocalBindingShadowing(node, 'fetch')) {
      return false;
    }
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
    return true;
  }

  if (callee === 'useSWR' || callee === 'useSWRMutation') {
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
    return true;
  }

  return false;
}

/**
 * Handles HTTP client method calls (`axios.get`, `api.post`, etc.) and Inertia router/form calls.
 */
export function tryHandlePropertyHttpOrInertiaCall(
  node: ts.CallExpression,
  expr: ts.PropertyAccessExpression,
  bindings: LocalStateBindings,
  ctx: Tier1ExtractionContext
): void {
  const { doc, rawContent, rawLineStarts, sf, edges, importTargetByLocal, findEnclosingSymbolUid } = ctx;
  const { hasInertiaImport, isVueOrNuxtRouterPackage, inertiaFormVars, vueRouterVars } = bindings;

  const methodProp = expr.name.text;
  const lowerMethodProp = methodProp.toLowerCase();
  const receiverLeaf = ts.isIdentifier(expr.expression)
    ? expr.expression.text
    : ts.isPropertyAccessExpression(expr.expression)
      ? expr.expression.name.text
      : '';
  const imp = receiverLeaf ? importTargetByLocal.get(receiverLeaf) : undefined;

  if (HTTP_CLIENT_METHODS.has(lowerMethodProp)) {
    const receiverText = expr.expression.getText(sf);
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
      return;
    }
  }

  const isInertiaMethod =
    lowerMethodProp === 'get' ||
    lowerMethodProp === 'post' ||
    lowerMethodProp === 'put' ||
    lowerMethodProp === 'patch' ||
    lowerMethodProp === 'delete' ||
    lowerMethodProp === 'visit' ||
    lowerMethodProp === 'replace' ||
    lowerMethodProp === 'reload' ||
    lowerMethodProp === 'submit';
  const isInertiaFormCall =
    inertiaFormVars.has(receiverLeaf) &&
    (lowerMethodProp === 'get' ||
      lowerMethodProp === 'post' ||
      lowerMethodProp === 'put' ||
      lowerMethodProp === 'patch' ||
      lowerMethodProp === 'delete' ||
      lowerMethodProp === 'submit');
  const isInertiaRouterReceiver =
    !vueRouterVars.has(receiverLeaf) &&
    (Boolean(imp?.specifier.includes('@inertiajs/')) ||
      receiverLeaf === 'Inertia' ||
      receiverLeaf === '$inertia' ||
      (receiverLeaf === 'router' &&
        (hasInertiaImport ||
          (!isVueOrNuxtRouterPackage && (lowerMethodProp === 'visit' || lowerMethodProp === 'reload')))));

  if (!isInertiaMethod || (!isInertiaFormCall && !isInertiaRouterReceiver)) return;

  const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
  let url = '(current-route)';
  let isDynamic = false;
  let method = lowerMethodProp.toUpperCase();
  let isDynamicMethod = false;
  let optionsArg: ts.Expression | undefined;

  if (lowerMethodProp === 'reload') {
    method = 'RELOAD';
    optionsArg = node.arguments[0];
  } else if (lowerMethodProp === 'submit' && isInertiaFormCall) {
    const mArg = node.arguments[0];
    if (mArg && (ts.isStringLiteral(mArg) || ts.isNoSubstitutionTemplateLiteral(mArg))) {
      method = mArg.text.toUpperCase();
    } else {
      method = 'DYNAMIC';
      isDynamicMethod = true;
    }
    const extracted = extractUrlText(node.arguments[1], sf);
    url = extracted.url;
    isDynamic = extracted.isDynamic;
    optionsArg = node.arguments[2];
  } else if (lowerMethodProp === 'visit' || lowerMethodProp === 'replace') {
    const extracted = extractUrlText(node.arguments[0], sf);
    url = extracted.url;
    isDynamic = extracted.isDynamic;
    const mRes = extractMethodFromOptionsArg(node.arguments[1]);
    method = mRes.method;
    isDynamicMethod = mRes.isDynamicMethod;
    optionsArg = node.arguments[1];
  } else if (node.arguments.length > 0) {
    const extracted = extractUrlText(node.arguments[0], sf);
    url = extracted.url;
    isDynamic = extracted.isDynamic;
    optionsArg =
      lowerMethodProp === 'delete' ? node.arguments[1] : (node.arguments[2] ?? node.arguments[1]);
  }

  let inertiaOnly: string[] | undefined;
  if (optionsArg && ts.isObjectLiteralExpression(optionsArg)) {
    for (const p of optionsArg.properties) {
      if (
        ts.isPropertyAssignment(p) &&
        ts.isIdentifier(p.name) &&
        p.name.text === 'only' &&
        ts.isArrayLiteralExpression(p.initializer)
      ) {
        const cols = p.initializer.elements
          .filter((el): el is ts.StringLiteral => ts.isStringLiteral(el))
          .map((el) => el.text);
        if (cols.length > 0) inertiaOnly = cols;
      }
    }
  }

  const clientName = isInertiaFormCall ? 'inertia:useForm' : 'inertia:router';
  const displayUrl = inertiaOnly ? `${url} [only:${inertiaOnly.join(',')}]` : url;
  edges.push({
    sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
    targetName: displayUrl,
    edgeKind: 'outbound_http',
    isDynamic: isDynamic || isDynamicMethod,
    confidence: 'syntax',
    lineNumber: pos.startLine,
    startOffset: pos.startOffset,
    endOffset: pos.endOffset,
    payload: {
      client: clientName,
      url: displayUrl,
      method,
      isDynamicMethod,
      ...(inertiaOnly ? { inertiaOnly } : {}),
    },
  });
}

/**
 * Tracks Inertia `<Link href="..." />` / `<InertiaLink href="..." />` navigation boundaries.
 */
export function tryHandleInertiaLinkJsx(
  node: ts.Node,
  hasInertiaImport: boolean,
  ctx: Tier1ExtractionContext
): void {
  if (!ts.isJsxSelfClosingElement(node) && !ts.isJsxOpeningElement(node)) return;

  const { doc, rawContent, rawLineStarts, sf, edges, importTargetByLocal, findEnclosingSymbolUid } = ctx;
  const tagText = ts.isIdentifier(node.tagName) ? node.tagName.text : '';
  if (tagText !== 'Link' && tagText !== 'InertiaLink') return;

  let hrefExpr: ts.Expression | undefined;
  let methodStr = 'GET';
  let isDynamicMethod = false;

  for (const attr of node.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
    const attrName = attr.name.text;
    if (attrName === 'href' && attr.initializer) {
      hrefExpr = ts.isJsxExpression(attr.initializer)
        ? attr.initializer.expression
        : attr.initializer;
    } else if (attrName === 'method' && attr.initializer) {
      if (ts.isStringLiteral(attr.initializer)) {
        methodStr = attr.initializer.text.toUpperCase();
      } else if (
        ts.isJsxExpression(attr.initializer) &&
        attr.initializer.expression &&
        ts.isStringLiteral(attr.initializer.expression)
      ) {
        methodStr = attr.initializer.expression.text.toUpperCase();
      } else {
        methodStr = 'DYNAMIC';
        isDynamicMethod = true;
      }
    }
  }

  if (!hrefExpr) return;
  const { url, isDynamic } = extractUrlText(hrefExpr, sf);
  const linkImp = importTargetByLocal.get(tagText);
  const isInertiaLink =
    tagText === 'InertiaLink' ||
    Boolean(linkImp?.specifier.includes('@inertiajs/')) ||
    hasInertiaImport ||
    url.startsWith("route('");

  if (!isInertiaLink) return;
  const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
  edges.push({
    sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
    targetName: url,
    edgeKind: 'outbound_http',
    isDynamic: isDynamic || isDynamicMethod,
    confidence: 'syntax',
    lineNumber: pos.startLine,
    startOffset: pos.startOffset,
    endOffset: pos.endOffset,
    payload: { client: 'inertia:Link', url, method: methodStr, isDynamicMethod },
  });
}
