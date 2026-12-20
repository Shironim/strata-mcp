import ts from 'typescript';
import {
  classifyCallableKind,
  compactSignature,
  CONTAINER_SYMBOL_KINDS,
  containsJsxNode,
  hasExportModifier,
  mapToOriginal,
  unwrapComponentInitializer,
} from './ast-utils';
import {
  analyzeSetupStoreFunction,
  detectReactiveSingletonMeta,
  extractStoreDefinitionMeta,
} from './store-schema';
import type { ExtractedSymbolKind, Tier1ExtractionContext } from './types';

/**
 * Extracts the static module specifier from a CommonJS `require('<literal>')` expression,
 * unwrapping member access (`require('./a').b`, `require('./a')[sym]`) and immediate invocation (`require('./a')()`).
 */
function unwrapCommonJsRequire(
  node: ts.Expression | undefined
): { specifier: string; isDirect: boolean } | null {
  let cur = node;
  let isDirect = true;
  let depth = 0;
  while (cur && depth < 6) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      cur = cur.expression;
      depth++;
      continue;
    }
    if (
      ts.isCallExpression(cur) &&
      ts.isIdentifier(cur.expression) &&
      cur.expression.text === 'require' &&
      cur.arguments.length >= 1
    ) {
      const arg = cur.arguments[0]!;
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        return { specifier: arg.text, isDirect };
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      isDirect = false;
      cur = cur.expression;
      depth++;
      continue;
    }
    if (ts.isCallExpression(cur)) {
      isDirect = false;
      cur = cur.expression;
      depth++;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Phase 1: Extracts top-level imports, re-exports, declarations, default exports,
 * and nested named callables (up to depth 10 for files <= 200KB).
 */
export function extractTopLevelAndNestedDeclarations(ctx: Tier1ExtractionContext): void {
  const {
    rawContent,
    rawLineStarts,
    doc,
    sf,
    isSfc,
    isJsxFile,
    rootComponentUid,
    symbols,
    edges,
    importTargetByLocal,
    nextUid,
    resolveImportTarget,
    findEnclosingSymbolUid,
  } = ctx;

  for (const stmt of sf.statements) {
    // Skip synthetic template bridge function
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === '__strata_template__') {
      continue;
    }

    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const targetFilePath = resolveImportTarget(specifier);
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());

      const clause = stmt.importClause;
      if (clause?.name) {
        importTargetByLocal.set(clause.name.text, { targetFilePath, exportedName: 'default', specifier });
      }
      if (clause?.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          const isVirtualComponentsImport =
            specifier === '#components' || specifier === '#build/components';
          for (const el of clause.namedBindings.elements) {
            const exportedName = el.propertyName?.text ?? el.name.text;
            importTargetByLocal.set(el.name.text, {
              targetFilePath,
              exportedName,
              specifier,
            });
            if (isVirtualComponentsImport && !clause.isTypeOnly) {
              edges.push({
                sourceSymbolUid: rootComponentUid,
                targetName: exportedName,
                edgeKind: 'renders',
                isDynamic: false,
                confidence: 'heuristic',
                lineNumber: pos.startLine,
                startOffset: pos.startOffset,
                endOffset: pos.endOffset,
                payload: { viaVirtualImport: specifier },
              });
            }
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          importTargetByLocal.set(clause.namedBindings.name.text, {
            targetFilePath,
            exportedName: '*',
            specifier,
          });
        }
      }

      edges.push({
        sourceSymbolUid: rootComponentUid,
        targetFilePath,
        targetName: specifier,
        edgeKind: 'imports',
        isDynamic: false,
        confidence: 'syntax',
        lineNumber: pos.startLine,
        startOffset: pos.startOffset,
        endOffset: pos.endOffset,
        payload: { isTypeOnly: Boolean(clause?.isTypeOnly) },
      });
      continue;
    }

    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const targetFilePath = resolveImportTarget(specifier);
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
      const exportedNames: string[] = [];
      const aliases: Record<string, string> = {};
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exportedNames.push(el.name.text);
          if (el.propertyName) {
            aliases[el.name.text] = el.propertyName.text;
          }
        }
      } else {
        exportedNames.push('*');
      }
      edges.push({
        targetFilePath,
        targetName: specifier,
        edgeKind: 'reexports',
        isDynamic: false,
        confidence: 'syntax',
        lineNumber: pos.startLine,
        startOffset: pos.startOffset,
        endOffset: pos.endOffset,
        payload: Object.keys(aliases).length > 0 ? { names: exportedNames, aliases } : { names: exportedNames },
      });
      continue;
    }

    if (ts.isFunctionDeclaration(stmt)) {
      const { isExported, isDefault } = hasExportModifier(stmt);
      if (!stmt.name && !isDefault) continue;
      const name = stmt.name ? stmt.name.text : 'default';
      const isDefaultJsxComp = !stmt.name && isDefault && isJsxFile && containsJsxNode(stmt);
      const kind = classifyCallableKind(name, isJsxFile, isDefaultJsxComp);
      const storeSchema =
        kind === 'store' ? analyzeSetupStoreFunction(stmt) ?? undefined : undefined;
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
      const uid = nextUid(kind, name);
      symbols.push({
        symbolUid: uid,
        name,
        kind,
        parentSymbolUid: isSfc ? rootComponentUid : undefined,
        isExported,
        isDefault,
        signature: compactSignature(stmt, sf),
        ...pos,
        ...(storeSchema ? { meta: { storeSchema } } : {}),
      });
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const { isExported, isDefault } = hasExportModifier(stmt);
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
      const classUid = nextUid('class', name);
      symbols.push({
        symbolUid: classUid,
        name,
        kind: 'class',
        isExported,
        isDefault,
        signature: compactSignature(stmt, sf),
        ...pos,
      });
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
          const mPos = mapToOriginal(doc, rawContent, rawLineStarts, member.getStart(sf), member.getEnd());
          symbols.push({
            symbolUid: nextUid('method', `${name}.${member.name.text}`),
            name: member.name.text,
            kind: 'method',
            parentSymbolUid: classUid,
            isExported,
            isDefault: false,
            signature: compactSignature(member, sf),
            ...mPos,
          });
        }
      }
      continue;
    }

    if (ts.isInterfaceDeclaration(stmt)) {
      const { isExported, isDefault } = hasExportModifier(stmt);
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
      symbols.push({
        symbolUid: nextUid('interface', stmt.name.text),
        name: stmt.name.text,
        kind: 'interface',
        isExported,
        isDefault,
        signature: compactSignature(stmt, sf),
        ...pos,
      });
      continue;
    }

    if (ts.isTypeAliasDeclaration(stmt)) {
      const { isExported, isDefault } = hasExportModifier(stmt);
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
      symbols.push({
        symbolUid: nextUid('type', stmt.name.text),
        name: stmt.name.text,
        kind: 'type',
        isExported,
        isDefault,
        signature: compactSignature(stmt, sf),
        ...pos,
      });
      continue;
    }

    if (ts.isEnumDeclaration(stmt)) {
      const { isExported, isDefault } = hasExportModifier(stmt);
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
      symbols.push({
        symbolUid: nextUid('enum', stmt.name.text),
        name: stmt.name.text,
        kind: 'enum',
        isExported,
        isDefault,
        signature: compactSignature(stmt, sf),
        ...pos,
      });
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const { isExported, isDefault } = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        const init = decl.initializer;
        const cjsReq = unwrapCommonJsRequire(init);
        if (cjsReq) {
          const targetFilePath = resolveImportTarget(cjsReq.specifier);
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, decl.getStart(sf), decl.getEnd());
          if (ts.isIdentifier(decl.name) && cjsReq.isDirect) {
            importTargetByLocal.set(decl.name.text, {
              targetFilePath,
              exportedName: 'default',
              specifier: cjsReq.specifier,
            });
          } else if (ts.isObjectBindingPattern(decl.name) && cjsReq.isDirect) {
            for (const el of decl.name.elements) {
              if (ts.isIdentifier(el.name)) {
                const exportedName =
                  el.propertyName && ts.isIdentifier(el.propertyName)
                    ? el.propertyName.text
                    : el.name.text;
                importTargetByLocal.set(el.name.text, {
                  targetFilePath,
                  exportedName,
                  specifier: cjsReq.specifier,
                });
              }
            }
          }
          edges.push({
            sourceSymbolUid: rootComponentUid,
            targetFilePath,
            targetName: cjsReq.specifier,
            edgeKind: 'imports',
            isDynamic: false,
            confidence: 'syntax',
            lineNumber: pos.startLine,
            startOffset: pos.startOffset,
            endOffset: pos.endOffset,
            payload: { isCommonJs: true },
          });
        }
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const unwrapped = unwrapComponentInitializer(init);
        const isContextInit = Boolean(
          init &&
            ts.isCallExpression(init) &&
            ((ts.isIdentifier(init.expression) && init.expression.text === 'createContext') ||
              (ts.isPropertyAccessExpression(init.expression) &&
                init.expression.name.text === 'createContext'))
        );
        const storeMeta = extractStoreDefinitionMeta(name, init, importTargetByLocal);
        const singletonMeta =
          !isSfc && isExported ? detectReactiveSingletonMeta(init, importTargetByLocal) : null;

        const kind: ExtractedSymbolKind = isContextInit
          ? 'context'
          : storeMeta.isStore || singletonMeta?.isStoreSymbol
            ? 'store'
            : unwrapped.isCallable
              ? classifyCallableKind(name, isJsxFile, unwrapped.isExplicitComponent)
              : 'variable';

        const meta: Record<string, unknown> = {};
        if (storeMeta.storeSchema) meta.storeSchema = storeMeta.storeSchema;
        if (singletonMeta) meta.reactiveSingleton = singletonMeta.reactiveSingleton;

        // Keep exported variables, functions/composables/stores/contexts, or SFC script-setup top-level bindings
        if (!isExported && kind === 'variable' && !isSfc) continue;
        const pos = mapToOriginal(doc, rawContent, rawLineStarts, decl.getStart(sf), decl.getEnd());
        const uid = nextUid(kind, name);
        symbols.push({
          symbolUid: uid,
          name,
          kind,
          parentSymbolUid: isSfc && uid !== rootComponentUid ? rootComponentUid : undefined,
          isExported,
          isDefault,
          signature: compactSignature(decl, sf),
          ...pos,
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
        });
      }
      continue;
    }

    if (ts.isExpressionStatement(stmt)) {
      const expr = stmt.expression;
      const cjsReq = unwrapCommonJsRequire(expr);
      if (cjsReq) {
        const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
        edges.push({
          sourceSymbolUid: rootComponentUid,
          targetFilePath: resolveImportTarget(cjsReq.specifier),
          targetName: cjsReq.specifier,
          edgeKind: 'imports',
          isDynamic: false,
          confidence: 'syntax',
          lineNumber: pos.startLine,
          startOffset: pos.startOffset,
          endOffset: pos.endOffset,
          payload: { isCommonJs: true },
        });
        continue;
      }
      if (
        ts.isBinaryExpression(expr) &&
        expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(expr.left) &&
        ts.isIdentifier(expr.left.expression) &&
        expr.left.expression.text === 'module' &&
        expr.left.name.text === 'exports' &&
        ts.isIdentifier(expr.right)
      ) {
        const rightName = expr.right.text;
        const targetSym = symbols.find((s) => s.name === rightName && !s.parentSymbolUid);
        if (targetSym) {
          targetSym.isExported = true;
          targetSym.isDefault = true;
        }
        continue;
      }
    }

    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = stmt.expression;
      const pos = mapToOriginal(doc, rawContent, rawLineStarts, stmt.getStart(sf), stmt.getEnd());
      if (ts.isIdentifier(expr)) {
        const targetSym = symbols.find((s) => s.name === expr.text && !s.parentSymbolUid);
        if (targetSym) {
          targetSym.isExported = true;
          targetSym.isDefault = true;
        }
      } else if (ts.isObjectLiteralExpression(expr)) {
        const defUid = nextUid('variable', 'default');
        symbols.push({
          symbolUid: defUid,
          name: 'default',
          kind: 'variable',
          isExported: true,
          isDefault: true,
          signature: 'export default { ... }',
          ...pos,
        });
        for (const prop of expr.properties) {
          if (ts.isMethodDeclaration(prop) && prop.name && ts.isIdentifier(prop.name)) {
            const mPos = mapToOriginal(doc, rawContent, rawLineStarts, prop.getStart(sf), prop.getEnd());
            symbols.push({
              symbolUid: nextUid('method', `default.${prop.name.text}`),
              name: prop.name.text,
              kind: 'method',
              parentSymbolUid: defUid,
              isExported: true,
              isDefault: false,
              signature: compactSignature(prop, sf),
              ...mPos,
            });
          } else if (
            ts.isPropertyAssignment(prop) &&
            prop.name &&
            ts.isIdentifier(prop.name) &&
            (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))
          ) {
            const mPos = mapToOriginal(doc, rawContent, rawLineStarts, prop.getStart(sf), prop.getEnd());
            symbols.push({
              symbolUid: nextUid('method', `default.${prop.name.text}`),
              name: prop.name.text,
              kind: 'method',
              parentSymbolUid: defUid,
              isExported: true,
              isDefault: false,
              signature: compactSignature(prop, sf),
              ...mPos,
            });
          }
        }
      } else {
        const unwrapped = unwrapComponentInitializer(expr);
        if (unwrapped.isCallable) {
          const name = ts.isFunctionExpression(expr) && expr.name ? expr.name.text : 'default';
          const isExplicitComp = unwrapped.isExplicitComponent || (isJsxFile && containsJsxNode(expr));
          const kind = classifyCallableKind(name, isJsxFile, isExplicitComp);
          symbols.push({
            symbolUid: nextUid(kind, name),
            name,
            kind,
            isExported: true,
            isDefault: true,
            signature: compactSignature(stmt, sf),
            ...pos,
          });
        }
      }
    }
  }

  // Extract named nested function declarations / function initializers inside directives/plugins (non-minified)
  if (rawContent.length <= 200_000) {
    const topLevelNames = new Set(symbols.map((s) => `${s.name}:${s.startOffset}`));
    const collectNestedCallables = (node: ts.Node, depth: number): void => {
      if (depth > 10) return;
      if (ts.isFunctionDeclaration(node) && node.name && node.name.text !== '__strata_template__') {
        const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
        const key = `${node.name.text}:${pos.startOffset}`;
        if (!topLevelNames.has(key)) {
          topLevelNames.add(key);
          symbols.push({
            symbolUid: nextUid('function', node.name.text),
            name: node.name.text,
            kind: 'function',
            parentSymbolUid: findEnclosingSymbolUid(pos.startOffset, CONTAINER_SYMBOL_KINDS),
            isExported: false,
            isDefault: false,
            signature: compactSignature(node, sf),
            ...pos,
          });
        }
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
          const pos = mapToOriginal(doc, rawContent, rawLineStarts, node.getStart(sf), node.getEnd());
          const key = `${node.name.text}:${pos.startOffset}`;
          if (!topLevelNames.has(key)) {
            topLevelNames.add(key);
            symbols.push({
              symbolUid: nextUid('function', node.name.text),
              name: node.name.text,
              kind: 'function',
              parentSymbolUid: findEnclosingSymbolUid(pos.startOffset, CONTAINER_SYMBOL_KINDS),
              isExported: false,
              isDefault: false,
              signature: compactSignature(node, sf),
              ...pos,
            });
          }
        }
      }
      if (ts.isFunctionDeclaration(node) && node.name?.text === '__strata_template__') return;
      ts.forEachChild(node, (child) => collectNestedCallables(child, depth + 1));
    };
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === '__strata_template__') continue;
      ts.forEachChild(stmt, (child) => collectNestedCallables(child, 1));
    }
  }
}
