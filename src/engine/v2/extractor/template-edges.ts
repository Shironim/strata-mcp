import type { Tier1TemplateComponentUsage } from '../../../contracts/plugin-types';
import { posFromStarts } from './ast-utils';
import type { Tier1ExtractionContext } from './types';

/**
 * Phase 2: Emits template/JSX `renders` and React `.Provider` `provides_context` edges.
 */
export function extractTemplateRenderEdges(
  ctx: Tier1ExtractionContext,
  componentUsages: readonly Tier1TemplateComponentUsage[]
): void {
  const { rawContent, rawLineStarts, edges, importTargetByLocal, findEnclosingSymbolUid } = ctx;

  for (const usage of componentUsages) {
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
}
