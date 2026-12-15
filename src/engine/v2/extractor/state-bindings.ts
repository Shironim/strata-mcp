import ts from 'typescript';
import { unwrapParens } from '../../parsers/ts-syntax';
import type { Tier1ExtractionContext } from './types';

export interface StoreBinding {
  storeName: string;
  targetFilePath?: string;
}

export interface DestructuredStoreMember extends StoreBinding {
  memberName: string;
  isRef: boolean;
}

export interface ContextBinding {
  ctxName: string;
  targetFilePath?: string;
}

export interface LocalStateBindings {
  isSvelteFile: boolean;
  hasInertiaImport: boolean;
  isVueOrNuxtRouterPackage: boolean;
  useStateVars: Map<string, string>;
  storeInstanceVars: Map<string, StoreBinding>;
  destructuredStoreMembers: Map<string, DestructuredStoreMember>;
  contextInstanceVars: Map<string, ContextBinding>;
  contextSetters: Map<string, ContextBinding>;
  inertiaFormVars: Set<string>;
  vueRouterVars: Set<string>;
}

export function isStoreCallName(name: string): boolean {
  return /^use[A-Z][A-Za-z0-9_$]*Store$/.test(name);
}

function resolveStoreBindingFromCall(
  callExpr: ts.CallExpression,
  importTargetByLocal: Tier1ExtractionContext['importTargetByLocal']
): StoreBinding | null {
  if (!ts.isIdentifier(callExpr.expression)) return null;
  const callee = callExpr.expression.text;
  if (!isStoreCallName(callee)) return null;
  const imp = importTargetByLocal.get(callee);
  return {
    storeName: imp?.exportedName && imp.exportedName !== 'default' ? imp.exportedName : callee,
    targetFilePath: imp?.targetFilePath,
  };
}

function extractSelectorMemberName(arg: ts.Expression | undefined): string | null {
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
  if (bodyExpr) bodyExpr = unwrapParens(bodyExpr);
  if (
    bodyExpr &&
    ts.isPropertyAccessExpression(bodyExpr) &&
    ts.isIdentifier(bodyExpr.expression) &&
    bodyExpr.expression.text === pName
  ) {
    return bodyExpr.name.text;
  }
  return null;
}

function resolveContextCall(
  callExpr: ts.CallExpression,
  importTargetByLocal: Tier1ExtractionContext['importTargetByLocal']
): ContextBinding | null {
  const callee = callExpr.expression;
  const isUseContext =
    (ts.isIdentifier(callee) && callee.text === 'useContext') ||
    (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useContext');
  if (!isUseContext) return null;
  const arg0 = callExpr.arguments[0];
  if (!arg0 || !ts.isIdentifier(arg0)) return null;
  const imp = importTargetByLocal.get(arg0.text);
  return { ctxName: arg0.text, targetFilePath: imp?.targetFilePath };
}

/**
 * Collects local bindings to stores, Nuxt `useState`, React contexts, Inertia forms, and Vue routers.
 */
export function collectLocalStateBindings(ctx: Tier1ExtractionContext): LocalStateBindings {
  const { filePath, sf, importTargetByLocal, packageRouter } = ctx;
  const isSvelteFile = filePath.toLowerCase().endsWith('.svelte');
  const hasInertiaImport = [...importTargetByLocal.values()].some((imp) =>
    imp.specifier.includes('@inertiajs/')
  );
  const isVueOrNuxtRouterPackage = packageRouter === 'nuxt' || packageRouter === 'vue-router';

  const useStateVars = new Map<string, string>();
  const storeInstanceVars = new Map<string, StoreBinding>();
  const destructuredStoreMembers = new Map<string, DestructuredStoreMember>();
  const contextInstanceVars = new Map<string, ContextBinding>();
  const contextSetters = new Map<string, ContextBinding>();
  const inertiaFormVars = new Set<string>();
  const vueRouterVars = new Set<string>();

  const walk = (node: ts.Node): void => {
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
      const directStore = resolveStoreBindingFromCall(initCall, importTargetByLocal);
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
          ? resolveStoreBindingFromCall(arg0, importTargetByLocal)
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
      const ctxBinding = resolveContextCall(initCall, importTargetByLocal);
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
    ts.forEachChild(node, walk);
  };

  walk(sf);

  return {
    isSvelteFile,
    hasInertiaImport,
    isVueOrNuxtRouterPackage,
    useStateVars,
    storeInstanceVars,
    destructuredStoreMembers,
    contextInstanceVars,
    contextSetters,
    inertiaFormVars,
    vueRouterVars,
  };
}
