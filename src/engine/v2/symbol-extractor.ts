import { basename, dirname, extname, relative } from 'node:path';
import ts from 'typescript';
import { defaultPluginRegistry, hashSourceContent, type VirtualDocument } from '../../plugins';
import { assertSafeOffset, lineStarts, positionFromLineStarts } from '../../utils/source-position';
import {
  resolvePackageAliasImport,
  resolveRelativeModuleFile,
  resolveWorkspacePackageImport,
  type WorkspacePackageInfo,
} from './workspace-packages';

import type {
  ExtractedEdge,
  ExtractedEdgeKind,
  ExtractedSymbol,
  ExtractedSymbolKind,
  Tier1ExtractionResult,
} from './extractor/types';
export type {
  ExtractedEdge,
  ExtractedEdgeKind,
  ExtractedSymbol,
  ExtractedSymbolKind,
  Tier1ExtractionResult,
} from './extractor/types';
import {
  buildOwnerSpanIndex,
  classifyCallableKind,
  compactSignature,
  CONTAINER_SYMBOL_KINDS,
  containsJsxNode,
  extractMethodFromOptionsArg,
  extractUrlText,
  hasExportModifier,
  HTTP_CLIENT_METHODS,
  isPageOrLayoutPath,
  lookupEnclosingOwner,
  mapToOriginal,
  OWNER_SYMBOL_KINDS,
  posFromStarts,
  unwrapComponentInitializer,
} from './extractor/ast-utils';
import { extractVueMacros } from './extractor/vue-macros';

export function extractTier1File(
  filePath: string,
  rawContent: string,
  pkg: WorkspacePackageInfo,
  allPackages: readonly WorkspacePackageInfo[],
  precomputedHash?: string,
  importCache?: Map<string, string | undefined>,
  knownFiles?: ReadonlySet<string>
): Tier1ExtractionResult | null {
  const plugin = defaultPluginRegistry.resolveForFile(filePath);
  if (!plugin) return null;

  const contentHash = precomputedHash ?? hashSourceContent(rawContent);
  const { doc, facts } = plugin.projectAndExtract
    ? plugin.projectAndExtract(filePath, rawContent, contentHash)
    : (() => {
        const projected = plugin.projectToVirtualTs(filePath, rawContent, contentHash);
        return { doc: projected, facts: plugin.extractTier1Facts(projected, rawContent) };
      })();
  const rawLineStarts = lineStarts(rawContent);
  const relPath = relative(pkg.rootPath, filePath).replace(/\\/g, '/');
  const fullKeyPrefix = `${pkg.packageKey}/${relPath}`;
  const ext = extname(filePath).toLowerCase();
  const isSfc = ext === '.vue' || ext === '.svelte' || ext === '.astro';
  const isJsxFile = ext === '.tsx' || ext === '.jsx';

  const sf =
    doc.isIdentity && facts.sourceFile
      ? facts.sourceFile
      : ts.createSourceFile(
          doc.virtualPath,
          doc.virtualCode,
          ts.ScriptTarget.Latest,
          false,
          ts.ScriptKind.TSX
        );

  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const uidCounter = new Map<string, number>();

  const nextUid = (kind: ExtractedSymbolKind, name: string): string => {
    const base = `${fullKeyPrefix}#${kind}:${name}`;
    const count = uidCounter.get(base) ?? 0;
    uidCounter.set(base, count + 1);
    return count === 0 ? base : `${base}:${count}`;
  };

  // Track local import bindings -> resolved file path
  const importTargetByLocal = new Map<string, { targetFilePath?: string; exportedName: string; specifier: string }>();

  const fileDir = dirname(filePath);
  const resolveImportTarget = (specifier: string): string | undefined => {
    if (specifier.startsWith('.')) {
      const cacheKey = `rel:${fileDir}\0${specifier}`;
      if (importCache?.has(cacheKey)) return importCache.get(cacheKey);
      const rel = resolveRelativeModuleFile(filePath, specifier, knownFiles) ?? undefined;
      importCache?.set(cacheKey, rel);
      return rel;
    }
    const pkgCacheKey = `pkg:${specifier}`;
    let ws: string | undefined;
    if (importCache?.has(pkgCacheKey)) {
      ws = importCache.get(pkgCacheKey);
    } else {
      ws = resolveWorkspacePackageImport(specifier, allPackages, knownFiles) ?? undefined;
      importCache?.set(pkgCacheKey, ws);
    }
    if (ws) return ws;

    const aliasCacheKey = `alias:${pkg.packageKey}\0${specifier}`;
    let aliasTarget: string | undefined;
    if (importCache?.has(aliasCacheKey)) {
      aliasTarget = importCache.get(aliasCacheKey);
    } else {
      aliasTarget = resolvePackageAliasImport(specifier, pkg, knownFiles) ?? undefined;
      importCache?.set(aliasCacheKey, aliasTarget);
    }
    if (aliasTarget) return aliasTarget;
    if (plugin.resolveSpecialModule) {
      const specCacheKey = `spec:${plugin.id}:${pkg.rootPath}\0${specifier}`;
      if (importCache?.has(specCacheKey)) return importCache.get(specCacheKey);
      const special = plugin.resolveSpecialModule(specifier, filePath, pkg.rootPath) ?? undefined;
      importCache?.set(specCacheKey, special);
      if (special) return special;
    }
    return undefined;
  };

  let rootComponentUid: string | undefined;
  if (isSfc) {
    const compName = basename(filePath, ext);
    rootComponentUid = nextUid('component', compName);
    const totalLines = rawLineStarts.length;
    symbols.push({
      symbolUid: rootComponentUid,
      name: compName,
      kind: 'component',
      isExported: true,
      isDefault: true,
      signature: `<${compName} /> (${facts.framework})`,
      startOffset: 0,
      endOffset: rawContent.length,
      startLine: 1,
      endLine: totalLines,
      meta: { slots: facts.slots },
    });

    for (const slotName of facts.slots) {
      symbols.push({
        symbolUid: nextUid('slot', slotName),
        name: slotName,
        kind: 'slot',
        parentSymbolUid: rootComponentUid,
        isExported: true,
        isDefault: slotName === 'default',
        signature: `slot:${slotName}`,
        startOffset: 0,
        endOffset: 0,
        startLine: 1,
        endLine: 1,
      });
    }
  }

  // 1. Top-level declarations, imports, and re-exports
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
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const init = decl.initializer;
        const unwrapped = unwrapComponentInitializer(init);
        const isContextInit = Boolean(
          init &&
            ts.isCallExpression(init) &&
            ((ts.isIdentifier(init.expression) && init.expression.text === 'createContext') ||
              (ts.isPropertyAccessExpression(init.expression) &&
                init.expression.name.text === 'createContext'))
        );
        const kind: ExtractedSymbolKind = isContextInit
          ? 'context'
          : unwrapped.isCallable
            ? classifyCallableKind(name, isJsxFile, unwrapped.isExplicitComponent)
            : 'variable';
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
        });
      }
      continue;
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

  let ownerIndex: { sorted: readonly ExtractedSymbol[]; prefixMaxEnd: readonly number[] } | null = null;
  const findEnclosingSymbolUid = (
    offset: number,
    kinds: ReadonlySet<ExtractedSymbolKind> = OWNER_SYMBOL_KINDS
  ): string | undefined => {
    if (kinds === OWNER_SYMBOL_KINDS && ownerIndex) {
      return lookupEnclosingOwner(ownerIndex, offset, rootComponentUid);
    }
    let best: ExtractedSymbol | undefined;
    let bestSpan = Number.POSITIVE_INFINITY;
    for (const s of symbols) {
      if (!kinds.has(s.kind)) continue;
      if (s.endOffset < s.startOffset) continue;
      if (offset < s.startOffset || offset > s.endOffset) continue;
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
  };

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

  ownerIndex = buildOwnerSpanIndex(symbols);

  // 2. Template / JSX component render edges & prop/event edges
  for (const usage of facts.componentUsages) {
    const ownerUid = findEnclosingSymbolUid(usage.originalStart);
    if (usage.tagName.endsWith('.Provider')) {
      const ctxName = usage.tagName.slice(0, -'.Provider'.length);
      const ctxImp = importTargetByLocal.get(ctxName);
      const startPos = posFromStarts(rawContent, rawLineStarts, usage.originalStart);
      edges.push({
        sourceSymbolUid: ownerUid,
        targetFilePath: ctxImp?.targetFilePath,
        targetName: ctxName,
        edgeKind: 'provides_context',
        isDynamic: false,
        confidence: 'syntax',
        lineNumber: startPos.line,
        startOffset: usage.originalStart,
        endOffset: usage.originalEnd,
      });
    }
    const dotIdx = usage.tagName.indexOf('.');
    const rootTag = dotIdx > 0 ? usage.tagName.slice(0, dotIdx) : usage.tagName;
    const directImp =
      importTargetByLocal.get(usage.normalizedName) ?? importTargetByLocal.get(usage.tagName);
    const rootImp = !directImp && dotIdx > 0 ? importTargetByLocal.get(rootTag) : undefined;
    const imp = directImp ?? rootImp;
    let exportedName: string | undefined;
    if (imp) {
      if (rootImp && dotIdx > 0 && imp.exportedName === '*') {
        exportedName = usage.tagName.slice(dotIdx + 1);
      } else if (!rootImp && imp.exportedName !== usage.normalizedName) {
        exportedName = imp.exportedName;
      } else if (rootImp && dotIdx > 0) {
        exportedName = imp.exportedName;
      }
    }
    const startPos = posFromStarts(rawContent, rawLineStarts, usage.originalStart);
    edges.push({
      sourceSymbolUid: ownerUid,
      targetFilePath: imp?.targetFilePath,
      targetName: usage.normalizedName,
      edgeKind: 'renders',
      isDynamic: usage.hasDynamicSpread,
      confidence: imp?.targetFilePath ? 'syntax' : 'heuristic',
      lineNumber: startPos.line,
      startOffset: usage.originalStart,
      endOffset: usage.originalEnd,
      payload: {
        tagName: usage.tagName,
        props: usage.props.map((p) => p.name),
        events: usage.events.map((e) => e.name),
        hasDynamicSpread: usage.hasDynamicSpread,
        ...(exportedName ? { exportedName } : {}),
      },
    });
  }

  // Track local callable symbols for intra-file and template event call-hierarchy tracking
  const localCallableNames = new Set<string>(
    symbols
      .filter((s) => s.kind === 'function' || s.kind === 'composable' || s.kind === 'store')
      .map((s) => s.name)
  );

  // 3. Lightweight call, state (Pinia + Nuxt useState), and outbound HTTP scan in AST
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

  const findUseStateValueAccess = (expr: ts.Expression): { varName: string; stateKey: string; accessNode: ts.PropertyAccessExpression } | null => {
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
  const vueMacros =
    facts.framework === 'vue' || facts.framework === 'nuxt'
      ? extractVueMacros(sf)
      : { emits: [], models: [] };

  const { isPage, isLayout } = isPageOrLayoutPath(relPath);
  const mergedOmissions =
    doc.omissions === facts.omissions ? doc.omissions : [...doc.omissions, ...facts.omissions];

  return {
    filePath,
    relPath,
    framework: facts.framework,
    contentHash,
    lineCount: rawContent.length === 0 ? 0 : rawLineStarts.length,
    templateLines: facts.blockMetrics?.templateLines ?? 0,
    isPage,
    isLayout,
    renderBoundary: facts.renderBoundary ?? 'universal',
    boundaryDirective: facts.boundaryDirective,
    symbols,
    edges,
    omissionsCount: mergedOmissions.length,
    contractSummary: {
      slots: facts.slots,
      emits: vueMacros.emits,
      models: vueMacros.models,
      ...(facts.blockMetrics ? { blockMetrics: facts.blockMetrics } : {}),
      ...(facts.templateFingerprints && facts.templateFingerprints.length > 0
        ? { templateFingerprints: facts.templateFingerprints }
        : {}),
      omissions: mergedOmissions,
    },
  };
}
