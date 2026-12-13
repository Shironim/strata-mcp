import { basename, dirname, extname, relative } from 'node:path';
import ts from 'typescript';
import { defaultPluginRegistry, hashSourceContent } from '../../plugins';
import { lineStarts } from '../../utils/source-position';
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
  ImportBinding,
  Tier1ExtractionContext,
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
  isPageOrLayoutPath,
  lookupEnclosingOwner,
  OWNER_SYMBOL_KINDS,
} from './extractor/ast-utils';
import { extractTopLevelAndNestedDeclarations } from './extractor/declarations';
import { extractTemplateRenderEdges } from './extractor/template-edges';
import { extractAstUsageEdges } from './extractor/usage-visitor';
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

  const importTargetByLocal = new Map<string, ImportBinding>();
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

  const ctx: Tier1ExtractionContext = {
    filePath,
    rawContent,
    rawLineStarts,
    doc,
    sf,
    isSfc,
    isJsxFile,
    packageFramework: pkg.framework,
    packageRouter: pkg.router,
    rootComponentUid,
    symbols,
    edges,
    importTargetByLocal,
    nextUid,
    resolveImportTarget,
    findEnclosingSymbolUid,
  };

  extractTopLevelAndNestedDeclarations(ctx);
  ownerIndex = buildOwnerSpanIndex(symbols);
  extractTemplateRenderEdges(ctx, facts.componentUsages);
  extractAstUsageEdges(ctx);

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
