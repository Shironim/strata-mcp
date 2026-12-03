import ts from 'typescript';
import type { ImportBinding } from './types';

export interface StoreSchemaMeta {
  storeId?: string;
  stateKeys: string[];
  getterKeys: string[];
  mutatingActions: string[];
}

export type ReactiveSingletonKind =
  | 'ref'
  | 'reactive'
  | 'svelte_writable'
  | 'svelte_readable'
  | 'svelte_state'
  | 'nanostore';

export const MUTATING_COLLECTION_METHODS: ReadonlySet<string> = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'set',
  'delete',
  'add',
  'clear',
]);

export const STORE_MUTATOR_METHODS: ReadonlySet<string> = new Set([
  '$patch',
  '$reset',
  'setState',
]);

const ASSIGNMENT_OPERATOR_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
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

const REACTIVE_REF_CALLEES = new Set(['ref', 'shallowRef', 'customRef', '$state']);
const REACTIVE_OBJECT_CALLEES = new Set(['reactive', 'shallowReactive']);
const COMPUTED_CALLEES = new Set(['computed', '$derived']);

function getCalleeName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return '';
}

function getPropertyKeyName(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function getRootIdentifier(expr: ts.Expression): string | undefined {
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = cur.expression;
  }
  if (cur.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isIdentifier(cur)) return cur.text;
  return undefined;
}

/**
 * Checks whether an expression/function body directly mutates any identifier in `mutableRoots`
 * (or calls a function in `mutatorCallNames`, e.g. Zustand `set(...)` or `useState` setter).
 */
function analyzeBodyMutations(
  body: ts.Node,
  mutableRoots: ReadonlySet<string>,
  mutatorCallNames: ReadonlySet<string>
): { mutatesDirectly: boolean; calledLocalNames: Set<string> } {
  let mutatesDirectly = false;
  const calledLocalNames = new Set<string>();

  const checkTargetMutates = (targetExpr: ts.Expression): boolean => {
    const root = getRootIdentifier(targetExpr);
    return Boolean(root && mutableRoots.has(root));
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPERATOR_KINDS.has(node.operatorToken.kind) &&
      checkTargetMutates(node.left)
    ) {
      mutatesDirectly = true;
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      checkTargetMutates(node.operand)
    ) {
      mutatesDirectly = true;
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        if (mutatorCallNames.has(expr.text)) {
          mutatesDirectly = true;
        }
        calledLocalNames.add(expr.text);
      } else if (ts.isPropertyAccessExpression(expr)) {
        const methodName = expr.name.text;
        const root = getRootIdentifier(expr.expression);
        if (root === 'this') {
          if (STORE_MUTATOR_METHODS.has(methodName)) {
            mutatesDirectly = true;
          }
          calledLocalNames.add(`this.${methodName}`);
        }
        if (
          root &&
          mutableRoots.has(root) &&
          (MUTATING_COLLECTION_METHODS.has(methodName) || STORE_MUTATOR_METHODS.has(methodName))
        ) {
          mutatesDirectly = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(body);
  return { mutatesDirectly, calledLocalNames };
}

function unwrapReturnedObjectLiteral(fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration): ts.ObjectLiteralExpression | undefined {
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
    let expr = fn.body;
    while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    return ts.isObjectLiteralExpression(expr) ? expr : undefined;
  }
  const block = fn.body;
  if (!block || !ts.isBlock(block)) return undefined;
  for (const stmt of block.statements) {
    if (ts.isReturnStatement(stmt) && stmt.expression) {
      let expr = stmt.expression;
      while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (ts.isObjectLiteralExpression(expr)) return expr;
    }
  }
  return undefined;
}

/**
 * Analyzes a Pinia setup store or custom store composable function body,
 * classifying returned members into stateKeys, getterKeys, and mutatingActions.
 */
export function analyzeSetupStoreFunction(
  fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration,
  storeId?: string
): StoreSchemaMeta | null {
  const block = fn.body && ts.isBlock(fn.body) ? fn.body : undefined;
  if (!block) return null;

  const reactiveVars = new Set<string>();
  const computedVars = new Set<string>();
  const mutatorCallNames = new Set<string>();
  const localFunctions = new Map<string, ts.Node>();

  for (const stmt of block.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      localFunctions.set(stmt.name.text, stmt.body);
      continue;
    }
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isArrayBindingPattern(decl.name) && decl.initializer && ts.isCallExpression(decl.initializer)) {
        // React useState tuple inside custom store hook: const [items, setItems] = useState(...)
        if (getCalleeName(decl.initializer.expression) === 'useState') {
          const el0 = decl.name.elements[0];
          const el1 = decl.name.elements[1];
          if (el0 && ts.isBindingElement(el0) && ts.isIdentifier(el0.name)) {
            reactiveVars.add(el0.name.text);
          }
          if (el1 && ts.isBindingElement(el1) && ts.isIdentifier(el1.name)) {
            mutatorCallNames.add(el1.name.text);
          }
        }
        continue;
      }
      if (!ts.isIdentifier(decl.name)) continue;
      const varName = decl.name.text;
      const init = decl.initializer;
      if (!init) {
        reactiveVars.add(varName);
        continue;
      }
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        localFunctions.set(varName, init.body);
        continue;
      }
      if (ts.isCallExpression(init)) {
        const callee = getCalleeName(init.expression);
        if (COMPUTED_CALLEES.has(callee)) {
          computedVars.add(varName);
        } else if (REACTIVE_REF_CALLEES.has(callee) || REACTIVE_OBJECT_CALLEES.has(callee) || callee === 'useState') {
          reactiveVars.add(varName);
        }
      } else {
        // Check `let` primitive/object state inside setup store
        const isLet = (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0;
        if (isLet) reactiveVars.add(varName);
      }
    }
  }

  // Analyze each local function and propagate mutating status transitively
  const mutatingFns = new Set<string>();
  const fnCallees = new Map<string, Set<string>>();
  for (const [fnName, body] of localFunctions.entries()) {
    const analysis = analyzeBodyMutations(body, reactiveVars, mutatorCallNames);
    if (analysis.mutatesDirectly) {
      mutatingFns.add(fnName);
    } else {
      fnCallees.set(fnName, analysis.calledLocalNames);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [fnName, callees] of fnCallees.entries()) {
      if (mutatingFns.has(fnName)) continue;
      for (const callee of callees) {
        if (mutatingFns.has(callee)) {
          mutatingFns.add(fnName);
          changed = true;
          break;
        }
      }
    }
  }

  const returnObj = unwrapReturnedObjectLiteral(fn);
  if (!returnObj) return null;

  const stateKeys: string[] = [];
  const getterKeys: string[] = [];
  const mutatingActions: string[] = [];

  for (const prop of returnObj.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) {
      const name = prop.name.text;
      if (mutatingFns.has(name) || mutatorCallNames.has(name)) {
        mutatingActions.push(name);
      } else if (computedVars.has(name) || localFunctions.has(name)) {
        getterKeys.push(name);
      } else if (reactiveVars.has(name)) {
        stateKeys.push(name);
      }
    } else if (ts.isMethodDeclaration(prop)) {
      const key = getPropertyKeyName(prop.name);
      if (!key || !prop.body) continue;
      const analysis = analyzeBodyMutations(prop.body, reactiveVars, mutatorCallNames);
      const callsMutating = [...analysis.calledLocalNames].some((c) => mutatingFns.has(c));
      if (analysis.mutatesDirectly || callsMutating) {
        mutatingActions.push(key);
      } else {
        getterKeys.push(key);
      }
    } else if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyKeyName(prop.name);
      if (!key) continue;
      const init = prop.initializer;
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const analysis = analyzeBodyMutations(init.body, reactiveVars, mutatorCallNames);
        const callsMutating = [...analysis.calledLocalNames].some((c) => mutatingFns.has(c));
        if (analysis.mutatesDirectly || callsMutating) {
          mutatingActions.push(key);
        } else {
          getterKeys.push(key);
        }
      } else if (ts.isIdentifier(init)) {
        const refName = init.text;
        if (mutatingFns.has(refName) || mutatorCallNames.has(refName)) {
          mutatingActions.push(key);
        } else if (computedVars.has(refName) || localFunctions.has(refName)) {
          getterKeys.push(key);
        } else if (reactiveVars.has(refName)) {
          stateKeys.push(key);
        }
      } else if (ts.isCallExpression(init) && COMPUTED_CALLEES.has(getCalleeName(init.expression))) {
        getterKeys.push(key);
      } else if (
        ts.isCallExpression(init) &&
        (REACTIVE_REF_CALLEES.has(getCalleeName(init.expression)) ||
          REACTIVE_OBJECT_CALLEES.has(getCalleeName(init.expression)))
      ) {
        stateKeys.push(key);
      }
    }
  }

  return {
    ...(storeId ? { storeId } : {}),
    stateKeys,
    getterKeys,
    mutatingActions,
  };
}

function analyzePiniaOptionsObject(
  obj: ts.ObjectLiteralExpression,
  storeIdFromArg?: string
): StoreSchemaMeta {
  let storeId = storeIdFromArg;
  const stateKeys: string[] = [];
  const getterKeys: string[] = [];
  const mutatingActions: string[] = [];
  const actionMethods = new Map<string, ts.Node>();

  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyKeyName(prop.name);
      if (!key) continue;
      if (key === 'id' && (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))) {
        storeId = storeId ?? prop.initializer.text;
      } else if (key === 'state' && (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))) {
        const stateObj = unwrapReturnedObjectLiteral(prop.initializer);
        if (stateObj) {
          for (const sp of stateObj.properties) {
            const sk = ts.isShorthandPropertyAssignment(sp)
              ? sp.name.text
              : ts.isPropertyAssignment(sp)
                ? getPropertyKeyName(sp.name)
                : undefined;
            if (sk) stateKeys.push(sk);
          }
        }
      } else if (key === 'getters' && ts.isObjectLiteralExpression(prop.initializer)) {
        for (const gp of prop.initializer.properties) {
          const gk = ts.isPropertyAssignment(gp) || ts.isMethodDeclaration(gp)
            ? getPropertyKeyName(gp.name)
            : ts.isShorthandPropertyAssignment(gp)
              ? gp.name.text
              : undefined;
          if (gk) getterKeys.push(gk);
        }
      } else if (key === 'actions' && ts.isObjectLiteralExpression(prop.initializer)) {
        for (const ap of prop.initializer.properties) {
          if (ts.isMethodDeclaration(ap) && ap.body) {
            const ak = getPropertyKeyName(ap.name);
            if (ak) actionMethods.set(ak, ap.body);
          } else if (ts.isPropertyAssignment(ap)) {
            const ak = getPropertyKeyName(ap.name);
            if (ak && (ts.isArrowFunction(ap.initializer) || ts.isFunctionExpression(ap.initializer))) {
              actionMethods.set(ak, ap.initializer.body);
            }
          }
        }
      }
    } else if (ts.isMethodDeclaration(prop) && prop.body) {
      const key = getPropertyKeyName(prop.name);
      if (key === 'state') {
        const stateObj = unwrapReturnedObjectLiteral(prop as unknown as ts.FunctionExpression);
        if (stateObj) {
          for (const sp of stateObj.properties) {
            const sk = ts.isShorthandPropertyAssignment(sp)
              ? sp.name.text
              : ts.isPropertyAssignment(sp)
                ? getPropertyKeyName(sp.name)
                : undefined;
            if (sk) stateKeys.push(sk);
          }
        }
      }
    }
  }

  const thisRoots = new Set(['this']);
  const emptyMutatorCalls = new Set<string>();
  const mutatingActionSet = new Set<string>();
  const actionCalls = new Map<string, Set<string>>();

  for (const [ak, body] of actionMethods.entries()) {
    const analysis = analyzeBodyMutations(body, thisRoots, emptyMutatorCalls);
    if (analysis.mutatesDirectly) {
      mutatingActionSet.add(ak);
    } else {
      actionCalls.set(ak, analysis.calledLocalNames);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [ak, calls] of actionCalls.entries()) {
      if (mutatingActionSet.has(ak)) continue;
      for (const c of calls) {
        if (c.startsWith('this.') && mutatingActionSet.has(c.slice(5))) {
          mutatingActionSet.add(ak);
          changed = true;
          break;
        }
      }
    }
  }

  for (const ak of actionMethods.keys()) {
    if (mutatingActionSet.has(ak)) {
      mutatingActions.push(ak);
    } else {
      getterKeys.push(ak);
    }
  }

  return {
    ...(storeId ? { storeId } : {}),
    stateKeys,
    getterKeys,
    mutatingActions,
  };
}

function analyzeZustandCreator(
  fn: ts.ArrowFunction | ts.FunctionExpression
): StoreSchemaMeta | null {
  const param0 = fn.parameters[0];
  const setParamName = param0 && ts.isIdentifier(param0.name) ? param0.name.text : undefined;
  const obj = unwrapReturnedObjectLiteral(fn);
  if (!obj) return null;

  const stateKeys: string[] = [];
  const getterKeys: string[] = [];
  const mutatingActions: string[] = [];
  const mutatorCalls = new Set<string>(setParamName ? [setParamName] : []);
  const emptyRoots = new Set<string>();

  for (const prop of obj.properties) {
    if (ts.isMethodDeclaration(prop) && prop.body) {
      const key = getPropertyKeyName(prop.name);
      if (!key) continue;
      const analysis = analyzeBodyMutations(prop.body, emptyRoots, mutatorCalls);
      if (analysis.mutatesDirectly) mutatingActions.push(key);
      else getterKeys.push(key);
    } else if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyKeyName(prop.name);
      if (!key) continue;
      const init = prop.initializer;
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const analysis = analyzeBodyMutations(init.body, emptyRoots, mutatorCalls);
        if (analysis.mutatesDirectly) mutatingActions.push(key);
        else getterKeys.push(key);
      } else {
        stateKeys.push(key);
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      stateKeys.push(prop.name.text);
    }
  }

  return {
    stateKeys,
    getterKeys,
    mutatingActions,
  };
}

/**
 * Detects Pinia (`defineStore`), Zustand (`create` / `createStore`), or custom store hooks
 * and extracts their authoritative state/getter/mutating-action schema.
 */
export function extractStoreDefinitionMeta(
  varName: string,
  init: ts.Expression | undefined,
  importTargetByLocal: ReadonlyMap<string, ImportBinding>
): { isStore: boolean; storeSchema?: StoreSchemaMeta } {
  if (!init) return { isStore: false };

  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
    if (/^use[A-Z][A-Za-z0-9_$]*Store$/.test(varName)) {
      const schema = analyzeSetupStoreFunction(init);
      return { isStore: true, ...(schema ? { storeSchema: schema } : {}) };
    }
    return { isStore: false };
  }

  if (!ts.isCallExpression(init)) return { isStore: false };

  // Handle curried Zustand TS call: create<State>()((set) => ({ ... }))
  let outerCall = init;
  let innerArg0: ts.Expression | undefined;
  if (ts.isCallExpression(init.expression)) {
    outerCall = init.expression;
    innerArg0 = init.arguments[0];
  }

  const calleeName = getCalleeName(outerCall.expression);
  const imp = ts.isIdentifier(outerCall.expression) ? importTargetByLocal.get(calleeName) : undefined;

  if (calleeName === 'defineStore' && (!imp || imp.specifier === 'pinia')) {
    const arg0 = outerCall.arguments[0];
    const arg1 = outerCall.arguments[1];
    let storeId: string | undefined;
    let bodyArg: ts.Expression | undefined;

    if (arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))) {
      storeId = arg0.text;
      bodyArg = arg1;
    } else {
      bodyArg = arg0;
    }

    if (bodyArg && ts.isObjectLiteralExpression(bodyArg)) {
      return { isStore: true, storeSchema: analyzePiniaOptionsObject(bodyArg, storeId) };
    }
    if (bodyArg && (ts.isArrowFunction(bodyArg) || ts.isFunctionExpression(bodyArg))) {
      const schema = analyzeSetupStoreFunction(bodyArg, storeId);
      return { isStore: true, ...(schema ? { storeSchema: schema } : {}) };
    }
    return { isStore: true, ...(storeId ? { storeSchema: { storeId, stateKeys: [], getterKeys: [], mutatingActions: [] } } : {}) };
  }

  const isZustandCall =
    (calleeName === 'create' || calleeName === 'createStore') &&
    ts.isIdentifier(outerCall.expression) &&
    (/^use[A-Z][A-Za-z0-9_$]*Store$/.test(varName) ||
      Boolean(imp && /^zustand(?:\/|$)/.test(imp.specifier)));

  if (isZustandCall) {
    const creator = innerArg0 ?? outerCall.arguments[0];
    if (creator && (ts.isArrowFunction(creator) || ts.isFunctionExpression(creator))) {
      const schema = analyzeZustandCreator(creator);
      return { isStore: true, ...(schema ? { storeSchema: schema } : {}) };
    }
    return { isStore: true };
  }

  return { isStore: false };
}

/**
 * Detects exported module-level reactive singletons (Vue ref/reactive, Svelte writable/readable/$state, Nanostores).
 */
export function detectReactiveSingletonMeta(
  init: ts.Expression | undefined,
  importTargetByLocal: ReadonlyMap<string, ImportBinding>
): { reactiveSingleton: ReactiveSingletonKind; isStoreSymbol: boolean } | null {
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) {
    return null;
  }
  const callee = init.expression.text;
  const imp = importTargetByLocal.get(callee);

  if (
    REACTIVE_REF_CALLEES.has(callee) &&
    (!imp || imp.specifier === 'vue' || imp.specifier === '@vue/reactivity')
  ) {
    return {
      reactiveSingleton: callee === '$state' ? 'svelte_state' : 'ref',
      isStoreSymbol: false,
    };
  }

  if (
    REACTIVE_OBJECT_CALLEES.has(callee) &&
    (!imp || imp.specifier === 'vue' || imp.specifier === '@vue/reactivity')
  ) {
    return { reactiveSingleton: 'reactive', isStoreSymbol: false };
  }

  if (callee === 'writable' && (!imp || imp.specifier === 'svelte/store')) {
    return { reactiveSingleton: 'svelte_writable', isStoreSymbol: true };
  }

  if ((callee === 'readable' || callee === 'derived') && (!imp || imp.specifier === 'svelte/store')) {
    return { reactiveSingleton: 'svelte_readable', isStoreSymbol: true };
  }

  if (
    (callee === 'atom' && (!imp || /^@?nanostores(?:\/|$)/.test(imp.specifier))) ||
    (callee === 'map' && Boolean(imp && /^@?nanostores(?:\/|$)/.test(imp.specifier)))
  ) {
    return { reactiveSingleton: 'nanostore', isStoreSymbol: true };
  }

  return null;
}
