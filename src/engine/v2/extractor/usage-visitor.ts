import ts from 'typescript';
import {
  extractMethodFromOptionsArg,
  extractUrlText,
  HTTP_CLIENT_METHODS,
  mapToOriginal,
} from './ast-utils';
import { MUTATING_COLLECTION_METHODS, STORE_MUTATOR_METHODS } from './store-schema';
import type { ExtractedEdge, Tier1ExtractionContext } from './types';

const JS_BUILTIN_PASCAL_GLOBALS = new Set<string>([
  'Object', 'Number', 'String', 'Boolean', 'Array', 'Function', 'Symbol', 'BigInt',
  'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Proxy', 'Reflect', 'Intl', 'JSON', 'Math',
  'URL', 'URLSearchParams', 'Headers', 'Request', 'Response', 'FormData', 'Blob', 'File',
  'AbortController', 'Event', 'CustomEvent', 'HTMLElement', 'Element', 'Node', 'Document',
  'Window', 'Buffer', 'Uint8Array', 'ArrayBuffer', 'DataView', 'WeakRef',
]);

const VUE_MACRO_CALLEES = new Set<string>([
  'defineProps', 'defineEmits', 'withDefaults', 'defineModel', 'defineSlots', 'defineOptions',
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

  const isSvelteFile = filePath.toLowerCase().endsWith('.svelte');
  const useStateVars = new Map<string, string>();
  const writeValueStartOffsets = new Set<number>();

  interface StoreBinding {
    storeName: string;
    targetFilePath?: string;
  }
  interface DestructuredStoreMember extends StoreBinding {
    memberName: string;
    isRef: boolean;
  }
  interface ContextBinding {
    ctxName: string;
    targetFilePath?: string;
  }

  const storeInstanceVars = new Map<string, StoreBinding>();
  const destructuredStoreMembers = new Map<string, DestructuredStoreMember>();
  const contextInstanceVars = new Map<string, ContextBinding>();
  const contextSetters = new Map<string, ContextBinding>();
  const inertiaFormVars = new Set<string>();
  const vueRouterVars = new Set<string>();
  const hasInertiaImport = [...importTargetByLocal.values()].some((imp) =>
    imp.specifier.includes('@inertiajs/')
  );
  const isVueOrNuxtRouterPackage =
    ctx.packageRouter === 'nuxt' || ctx.packageRouter === 'vue-router';

  const ENDPOINT_OPTION_KEYS = new Set([
    'apiEndpoint',
    'endpoint',
    'url',
    'path',
    'baseUrl',
    'apiBase',
  ]);
  const extractEndpointOptionsFromCall = (
    args: ts.NodeArray<ts.Expression>
  ): Record<string, string> | undefined => {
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
  };

  const isStoreCallName = (name: string): boolean => /^use[A-Z][A-Za-z0-9_$]*Store$/.test(name);

  const resolveStoreBindingFromCall = (callExpr: ts.CallExpression): StoreBinding | null => {
    if (!ts.isIdentifier(callExpr.expression)) return null;
    const callee = callExpr.expression.text;
    if (!isStoreCallName(callee)) return null;
    const imp = importTargetByLocal.get(callee);
    return {
      storeName: imp?.exportedName && imp.exportedName !== 'default' ? imp.exportedName : callee,
      targetFilePath: imp?.targetFilePath,
    };
  };

  const extractSelectorMemberName = (arg: ts.Expression | undefined): string | null => {
    if (!arg || (!ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg))) return null;
    const param0 = arg.parameters[0];
    if (!param0 || !ts.isIdentifier(param0.name)) return null;
    const pName = param0.name.text;
    let bodyExpr: ts.Expression | undefined;
    if (ts.isArrowFunction(arg) && !ts.isBlock(arg.body)) {
      bodyExpr = arg.body;
    } else if (ts.isBlock(arg.body)) {
      for (const s of arg.body.statements) {
        if (ts.isReturnStatement(s) && s.expression) {
          bodyExpr = s.expression;
          break;
        }
      }
    }
    while (bodyExpr && ts.isParenthesizedExpression(bodyExpr)) bodyExpr = bodyExpr.expression;
    if (
      bodyExpr &&
      ts.isPropertyAccessExpression(bodyExpr) &&
      ts.isIdentifier(bodyExpr.expression) &&
      bodyExpr.expression.text === pName
    ) {
      return bodyExpr.name.text;
    }
    return null;
  };

  const resolveContextCall = (callExpr: ts.CallExpression): ContextBinding | null => {
    const callee = callExpr.expression;
    const isUseContext =
      (ts.isIdentifier(callee) && callee.text === 'useContext') ||
      (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useContext');
    if (!isUseContext) return null;
    const arg0 = callExpr.arguments[0];
    if (!arg0 || !ts.isIdentifier(arg0)) return null;
    const imp = importTargetByLocal.get(arg0.text);
    return { ctxName: arg0.text, targetFilePath: imp?.targetFilePath };
  };

  const collectLocalStateBindings = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
      const initCall = node.initializer;
      // 1. Nuxt useState('key')
      if (
        ts.isIdentifier(node.name) &&
        ts.isIdentifier(initCall.expression) &&
        initCall.expression.text === 'useState'
      ) {
        const firstArg = initCall.arguments[0];
        const stateKey =
          firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))
            ? firstArg.text
            : node.name.text;
        useStateVars.set(node.name.text, stateKey);
      }

      // 2. Store instance or selector: const s = useXStore() / const fn = useXStore(s => s.fn) / const { a } = useXStore()
      const directStore = resolveStoreBindingFromCall(initCall);
      if (directStore) {
        if (ts.isIdentifier(node.name)) {
          const selectedMember = extractSelectorMemberName(initCall.arguments[0]);
          if (selectedMember) {
            destructuredStoreMembers.set(node.name.text, {
              ...directStore,
              memberName: selectedMember,
              isRef: false,
            });
          } else {
            storeInstanceVars.set(node.name.text, directStore);
          }
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
            const memberName =
              el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            destructuredStoreMembers.set(el.name.text, {
              ...directStore,
              memberName,
              isRef: false,
            });
          }
        }
      }

      // 3. Pinia storeToRefs(useXStore()) or storeToRefs(storeVar)
      if (
        ts.isObjectBindingPattern(node.name) &&
        ts.isIdentifier(initCall.expression) &&
        initCall.expression.text === 'storeToRefs' &&
        initCall.arguments[0]
      ) {
        const arg0 = initCall.arguments[0];
        const refStore = ts.isCallExpression(arg0)
          ? resolveStoreBindingFromCall(arg0)
          : ts.isIdentifier(arg0)
            ? (storeInstanceVars.get(arg0.text) ?? null)
            : null;
        if (refStore) {
          for (const el of node.name.elements) {
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
            const memberName =
              el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            destructuredStoreMembers.set(el.name.text, {
              ...refStore,
              memberName,
              isRef: true,
            });
          }
        }
      }

      // 4. React useContext(Ctx)
      const ctxBinding = resolveContextCall(initCall);
      if (ctxBinding) {
        if (ts.isIdentifier(node.name)) {
          contextInstanceVars.set(node.name.text, ctxBinding);
        } else if (ts.isArrayBindingPattern(node.name)) {
          const el1 = node.name.elements[1];
          if (el1 && ts.isBindingElement(el1) && ts.isIdentifier(el1.name)) {
            if (/^(?:set[A-Z]|dispatch)/.test(el1.name.text)) {
              contextSetters.set(el1.name.text, ctxBinding);
            }
          }
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
            const origName =
              el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            if (/^(?:set[A-Z]|dispatch)/.test(origName) || /^(?:set[A-Z]|dispatch)/.test(el.name.text)) {
              contextSetters.set(el.name.text, ctxBinding);
            }
          }
        }
      }

      // 5. Inertia useForm(...) / Inertia.form(...)
      if (ts.isIdentifier(node.name)) {
        if (ts.isIdentifier(initCall.expression) && initCall.expression.text === 'useForm') {
          const useFormImp = importTargetByLocal.get('useForm');
          if (
            useFormImp?.specifier.includes('@inertiajs/') ||
            (!useFormImp && (hasInertiaImport || !isVueOrNuxtRouterPackage))
          ) {
            inertiaFormVars.add(node.name.text);
          }
        } else if (
          ts.isPropertyAccessExpression(initCall.expression) &&
          initCall.expression.name.text === 'form' &&
          ts.isIdentifier(initCall.expression.expression)
        ) {
          const recv = initCall.expression.expression.text;
          const recvImp = importTargetByLocal.get(recv);
          if (
            recv === 'Inertia' ||
            recv === '$inertia' ||
            Boolean(recvImp?.specifier.includes('@inertiajs/'))
          ) {
            inertiaFormVars.add(node.name.text);
          }
        }
      }

      // 6. Vue/Nuxt useRouter(...)
      if (
        ts.isIdentifier(node.name) &&
        ts.isIdentifier(initCall.expression) &&
        initCall.expression.text === 'useRouter'
      ) {
        vueRouterVars.add(node.name.text);
      }
    }
    ts.forEachChild(node, collectLocalStateBindings);
  };
  collectLocalStateBindings(sf);

  const unwrapAccessChain = (
    expr: ts.Expression
  ): { rootIdent: ts.Identifier; segments: string[]; accessNodes: ts.Expression[] } | null => {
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
  };

  const emitStateEdge = (
    spanNode: ts.Node,
    targetName: string,
    edgeKind: 'reads_state' | 'writes_state',
    targetFilePath?: string,
    payload?: Record<string, unknown>
  ): void => {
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
  };

  const markChainHandled = (chain: { rootIdent: ts.Identifier; accessNodes: ts.Expression[] }): void => {
    writeValueStartOffsets.add(chain.rootIdent.getStart(sf));
    for (const an of chain.accessNodes) {
      writeValueStartOffsets.add(an.getStart(sf));
    }
  };

  const tryHandleStateMutationExpr = (targetExpr: ts.Expression, outerNode: ts.Node): boolean => {
    const chain = unwrapAccessChain(targetExpr);
    if (!chain) return false;
    const rootName = chain.rootIdent.text;

    // A. Nuxt useState var (.value = ...)
    if (useStateVars.has(rootName) && chain.segments[0] === 'value') {
      markChainHandled(chain);
      emitStateEdge(outerNode, useStateVars.get(rootName)!, 'writes_state', undefined, {
        stateVar: rootName,
      });
      return true;
    }

    // B. Pinia / Zustand store instance direct property write (store.items = ... / store.nested.x = ...)
    if (storeInstanceVars.has(rootName) && chain.segments.length >= 1) {
      const sb = storeInstanceVars.get(rootName)!;
      markChainHandled(chain);
      emitStateEdge(outerNode, sb.storeName, 'writes_state', sb.targetFilePath, {
        storeVar: rootName,
        member: chain.segments[0],
      });
      return true;
    }

    // C. Destructured storeToRefs ref (.value = ...) or destructured reactive store property
    if (destructuredStoreMembers.has(rootName)) {
      const dm = destructuredStoreMembers.get(rootName)!;
      if ((dm.isRef && chain.segments[0] === 'value') || chain.segments.length >= 1) {
        markChainHandled(chain);
        emitStateEdge(outerNode, dm.storeName, 'writes_state', dm.targetFilePath, {
          storeVar: rootName,
          member: dm.memberName,
        });
        return true;
      }
    }

    // D. React Context mutable property assignment (ctx.current = ...)
    if (contextInstanceVars.has(rootName) && chain.segments.length >= 1) {
      const cb = contextInstanceVars.get(rootName)!;
      markChainHandled(chain);
      emitStateEdge(outerNode, cb.ctxName, 'writes_state', cb.targetFilePath, {
        contextVar: rootName,
        member: chain.segments[0],
      });
      return true;
    }

    // E. Svelte $store auto-subscription write ($cart = ... / $cart.items = ...)
    if (isSvelteFile && rootName.startsWith('$') && rootName.length > 1) {
      const baseName = rootName.slice(1);
      const imp = importTargetByLocal.get(baseName);
      if (imp?.targetFilePath) {
        markChainHandled(chain);
        emitStateEdge(outerNode, imp.exportedName, 'writes_state', imp.targetFilePath, {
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
      markChainHandled(chain);
      emitStateEdge(outerNode, imp.exportedName, 'writes_state', imp.targetFilePath, {
        importedStateCandidate: true,
        isMutation: true,
        member: chain.segments[0],
      });
      return true;
    }

    return false;
  };

  const visitExpr = (node: ts.Node): void => {
    // 0. Two-way template binding (Vue v-model="..." / Svelte bind:value="...")
    if (
      (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      !writeValueStartOffsets.has(node.getStart(sf))
    ) {
      const spanInfo = doc.toOriginalSpan(node.getStart(sf), node.getEnd());
      if (spanInfo?.kind === 'template-model') {
        const chain = unwrapAccessChain(node as ts.Expression);
        if (chain) {
          const rootName = chain.rootIdent.text;
          if (useStateVars.has(rootName)) {
            markChainHandled(chain);
            emitStateEdge(node, useStateVars.get(rootName)!, 'writes_state', undefined, {
              stateVar: rootName,
              viaModel: true,
            });
          } else if (storeInstanceVars.has(rootName) && chain.segments.length >= 1) {
            const sb = storeInstanceVars.get(rootName)!;
            markChainHandled(chain);
            emitStateEdge(node, sb.storeName, 'writes_state', sb.targetFilePath, {
              storeVar: rootName,
              member: chain.segments[0],
              viaModel: true,
            });
          } else if (destructuredStoreMembers.has(rootName)) {
            const dm = destructuredStoreMembers.get(rootName)!;
            markChainHandled(chain);
            emitStateEdge(node, dm.storeName, 'writes_state', dm.targetFilePath, {
              storeVar: rootName,
              member: dm.memberName,
              viaModel: true,
            });
          } else if (isSvelteFile && rootName.startsWith('$') && rootName.length > 1) {
            const imp = importTargetByLocal.get(rootName.slice(1));
            if (imp?.targetFilePath) {
              markChainHandled(chain);
              emitStateEdge(node, imp.exportedName, 'writes_state', imp.targetFilePath, {
                importedStateCandidate: true,
                isMutation: true,
                svelteAutoSub: true,
                viaModel: true,
              });
            }
          } else {
            const imp = importTargetByLocal.get(rootName);
            if (imp?.targetFilePath) {
              markChainHandled(chain);
              emitStateEdge(node, imp.exportedName, 'writes_state', imp.targetFilePath, {
                importedStateCandidate: true,
                isMutation: true,
                viaModel: true,
              });
            }
          }
        }
      }
    }

    // 1. Assignments, ++/--, and reads on tracked state bindings
    if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
      tryHandleStateMutationExpr(node.left, node);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      tryHandleStateMutationExpr(node.operand, node);
    } else if (
      ts.isPropertyAccessExpression(node) &&
      !writeValueStartOffsets.has(node.getStart(sf))
    ) {
      if (node.name.text === 'props' && ts.isIdentifier(node.expression) && node.expression.text === '$page') {
        writeValueStartOffsets.add(node.getStart(sf));
        emitStateEdge(node, 'inertia:$page.props', 'reads_state', undefined, {
          inertiaSharedProps: true,
        });
      } else if (node.name.text === 'value' && ts.isIdentifier(node.expression)) {
        const rootName = node.expression.text;
        if (useStateVars.has(rootName)) {
          emitStateEdge(node, useStateVars.get(rootName)!, 'reads_state', undefined, {
            stateVar: rootName,
          });
        } else if (destructuredStoreMembers.has(rootName)) {
          const dm = destructuredStoreMembers.get(rootName)!;
          if (dm.isRef) {
            writeValueStartOffsets.add(node.getStart(sf));
            emitStateEdge(node, dm.storeName, 'reads_state', dm.targetFilePath, {
              storeVar: rootName,
              member: dm.memberName,
            });
          }
        } else {
          const imp = importTargetByLocal.get(rootName);
          if (imp?.targetFilePath) {
            writeValueStartOffsets.add(node.getStart(sf));
            emitStateEdge(node, imp.exportedName, 'reads_state', imp.targetFilePath, {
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
        emitStateEdge(node, imp.exportedName, 'reads_state', imp.targetFilePath, {
          importedStateCandidate: true,
          isMutation: false,
          svelteAutoSub: true,
        });
      }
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

    if (ts.isCallExpression(node)) {
      const expr = node.expression;

      if (ts.isIdentifier(expr)) {
        const callee = expr.text;
        if (isStoreCallName(callee)) {
          const imp = importTargetByLocal.get(callee);
          const storeName =
            imp?.exportedName && imp.exportedName !== 'default' ? imp.exportedName : callee;
          emitStateEdge(node, storeName, 'reads_state', imp?.targetFilePath);
        } else if (destructuredStoreMembers.has(callee)) {
          const dm = destructuredStoreMembers.get(callee)!;
          emitStateEdge(node, dm.storeName, 'reads_state', dm.targetFilePath, {
            storeVar: callee,
            member: dm.memberName,
            isStoreMethodCall: true,
          });
        } else if (contextSetters.has(callee)) {
          const cb = contextSetters.get(callee)!;
          emitStateEdge(node, cb.ctxName, 'writes_state', cb.targetFilePath, {
            contextSetter: callee,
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
        } else if (callee === 'usePage') {
          const imp = importTargetByLocal.get(callee);
          if (imp?.specifier.includes('@inertiajs/') || hasInertiaImport) {
            emitStateEdge(node, 'inertia:$page.props', 'reads_state', imp?.targetFilePath, {
              inertiaSharedProps: true,
            });
          }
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
          const endpointOptions = extractEndpointOptionsFromCall(node.arguments);
          const payload: Record<string, unknown> = {
            ...(imp.exportedName !== callee ? { exportedName: imp.exportedName } : {}),
            ...(endpointOptions ? { endpointOptions } : {}),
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
          const endpointOptions = extractEndpointOptionsFromCall(node.arguments);
          edges.push({
            sourceSymbolUid: findEnclosingSymbolUid(pos.startOffset),
            targetName: callee,
            edgeKind: 'calls',
            isDynamic: false,
            confidence: 'heuristic',
            lineNumber: pos.startLine,
            startOffset: pos.startOffset,
            endOffset: pos.endOffset,
            ...(endpointOptions ? { payload: { endpointOptions } } : {}),
          });
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const methodProp = expr.name.text;
        const receiverChain = unwrapAccessChain(expr.expression);
        if (receiverChain) {
          const rootName = receiverChain.rootIdent.text;
          const isCollectionMutator = MUTATING_COLLECTION_METHODS.has(methodProp);

          if (useStateVars.has(rootName) && receiverChain.segments[0] === 'value' && isCollectionMutator) {
            markChainHandled(receiverChain);
            writeValueStartOffsets.add(expr.getStart(sf));
            emitStateEdge(node, useStateVars.get(rootName)!, 'writes_state', undefined, {
              stateVar: rootName,
              method: methodProp,
            });
          } else if (storeInstanceVars.has(rootName)) {
            const sb = storeInstanceVars.get(rootName)!;
            if (receiverChain.segments.length === 0) {
              if (STORE_MUTATOR_METHODS.has(methodProp)) {
                markChainHandled(receiverChain);
                writeValueStartOffsets.add(expr.getStart(sf));
                emitStateEdge(node, sb.storeName, 'writes_state', sb.targetFilePath, {
                  storeVar: rootName,
                  member: methodProp,
                });
              } else {
                markChainHandled(receiverChain);
                writeValueStartOffsets.add(expr.getStart(sf));
                emitStateEdge(node, sb.storeName, 'reads_state', sb.targetFilePath, {
                  storeVar: rootName,
                  member: methodProp,
                  isStoreMethodCall: true,
                });
              }
            } else if (isCollectionMutator) {
              markChainHandled(receiverChain);
              writeValueStartOffsets.add(expr.getStart(sf));
              emitStateEdge(node, sb.storeName, 'writes_state', sb.targetFilePath, {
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
            const storeName =
              imp?.exportedName && imp.exportedName !== 'default' ? imp.exportedName : rootName;
            markChainHandled(receiverChain);
            writeValueStartOffsets.add(expr.getStart(sf));
            emitStateEdge(node, storeName, 'writes_state', imp?.targetFilePath, {
              member: methodProp,
            });
          } else if (destructuredStoreMembers.has(rootName) && isCollectionMutator) {
            const dm = destructuredStoreMembers.get(rootName)!;
            if (!dm.isRef || receiverChain.segments[0] === 'value') {
              markChainHandled(receiverChain);
              writeValueStartOffsets.add(expr.getStart(sf));
              emitStateEdge(node, dm.storeName, 'writes_state', dm.targetFilePath, {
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
            markChainHandled(receiverChain);
            writeValueStartOffsets.add(expr.getStart(sf));
            emitStateEdge(node, cb.ctxName, 'writes_state', cb.targetFilePath, {
              contextVar: rootName,
              contextSetter: methodProp,
            });
          } else if (isSvelteFile && rootName.startsWith('$') && rootName.length > 1 && isCollectionMutator) {
            const imp = importTargetByLocal.get(rootName.slice(1));
            if (imp?.targetFilePath) {
              markChainHandled(receiverChain);
              writeValueStartOffsets.add(expr.getStart(sf));
              emitStateEdge(node, imp.exportedName, 'writes_state', imp.targetFilePath, {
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
                markChainHandled(receiverChain);
                writeValueStartOffsets.add(expr.getStart(sf));
                emitStateEdge(node, imp.exportedName, 'writes_state', imp.targetFilePath, {
                  importedStateCandidate: true,
                  isMutation: true,
                  method: methodProp,
                });
              }
            }
          }
        }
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
        let handledAsHttpClient = false;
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
            handledAsHttpClient = true;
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
        if (!handledAsHttpClient) {
          const receiverLeaf = ts.isIdentifier(expr.expression)
            ? expr.expression.text
            : ts.isPropertyAccessExpression(expr.expression)
              ? expr.expression.name.text
              : '';
          const imp = receiverLeaf ? importTargetByLocal.get(receiverLeaf) : undefined;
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
                  (!isVueOrNuxtRouterPackage &&
                    (lowerMethodProp === 'visit' || lowerMethodProp === 'reload')))));

          if (isInertiaMethod && (isInertiaFormCall || isInertiaRouterReceiver)) {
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
                lowerMethodProp === 'delete'
                  ? node.arguments[1]
                  : (node.arguments[2] ?? node.arguments[1]);
            }

            // Capture Inertia partial reload `only: [...]` keys if present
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
        }
      }
    }

    // Track Inertia <Link :href="..." /> / <InertiaLink href="..." /> navigation boundaries
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tagText = ts.isIdentifier(node.tagName) ? node.tagName.text : '';
      if (tagText === 'Link' || tagText === 'InertiaLink') {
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

        if (hrefExpr) {
          const { url, isDynamic } = extractUrlText(hrefExpr, sf);
          const linkImp = importTargetByLocal.get(tagText);
          const isInertiaLink =
            tagText === 'InertiaLink' ||
            Boolean(linkImp?.specifier.includes('@inertiajs/')) ||
            hasInertiaImport ||
            url.startsWith("route('");
          if (isInertiaLink) {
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
