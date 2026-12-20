import type { QueryEnvelope, WorkspaceMapData } from '../../../engine/v2';
import { appendEnvelopeFooter } from './budget';

export function formatWorkspaceMapText(env: QueryEnvelope<WorkspaceMapData>): string {
  const { data } = env;
  const lines: string[] = [
    `WORKSPACE MAP (view=${data.view})`,
    `SCOPE: ${env.scope} | VERIFICATION: tier=${env.verification}`,
  ];

  if (data.totals) {
    lines.push(
      `TOTALS: ${data.totals.packages} package(s), ${data.totals.files} file(s), ${data.totals.symbols} symbol(s), ${data.totals.routes} route(s)`
    );
  }

  if (data.packages?.length) {
    lines.push('PACKAGES:');
    for (const p of data.packages) {
      const namePart = p.name ? ` (${p.name})` : '';
      lines.push(
        `- ${p.packageKey}${namePart} [${p.framework}, router=${p.router}] — ${p.fileCount} files, ${p.symbolCount} symbols, ${p.routeCount} routes`
      );
    }
  }

  if (data.routes?.length) {
    lines.push('ROUTES:');
    for (const r of data.routes) {
      const boundary = r.renderBoundary ? ` [${r.renderBoundary}]` : '';
      lines.push(`- [${r.packageKey}] ${r.urlPath} -> ${r.workspacePath ?? r.relPath} (${r.routeType})${boundary}`);
    }
  }

  if (data.files?.length) {
    lines.push('FILES:');
    for (const f of data.files) {
      const flags = [f.isPage ? 'page' : '', f.isLayout ? 'layout' : '', f.renderBoundary ?? '']
        .filter(Boolean)
        .join(',');
      const metrics: string[] = [];
      if (f.lineCount > 0) metrics.push(`${f.lineCount}L`);
      if (f.templateLines > 0) metrics.push(`file_tpl=${f.templateLines}L`);
      if (f.fanOut > 0) metrics.push(`fanOut=${f.fanOut}`);
      const metricsPart = metrics.length > 0 ? ` [${metrics.join(', ')}]` : '';
      lines.push(
        `- [${f.packageKey}] ${f.workspacePath ?? f.relPath} (${f.framework}${flags ? `, ${flags}` : ''})${metricsPart}`
      );
    }
  }

  if (data.flows) {
    lines.push(`FLOWS (${data.flows.length}):`);
    for (const fl of data.flows) {
      const symPart = fl.sourceSymbol ? `#${fl.sourceSymbol}` : '';
      const hintPart = fl.backendTargetHint
        ? ` -> ${fl.backendTargetHint.relPath} (${fl.backendTargetHint.endpoint})`
        : '';
      lines.push(
        `- [${fl.packageKey}] ${fl.workspacePath ?? fl.relPath}${symPart}:${fl.line} ${fl.client} ${fl.method} ${fl.url}${hintPart} (${fl.sourceRef})`
      );
    }
  }

  if (data.health) {
    if (data.health.packageSummary && data.health.packageSummary.length > 0) {
      lines.push(`HEALTH SUMMARY BY PACKAGE (${data.health.packageSummary.length}):`);
      for (const ps of data.health.packageSummary) {
        const parts: string[] = [];
        if (ps.unused > 0) parts.push(`unused=${ps.unused}`);
        if (ps.orphans > 0) parts.push(`orphans=${ps.orphans}`);
        if (ps.hotspots > 0) parts.push(`hotspots=${ps.hotspots}`);
        if (ps.cycles > 0) parts.push(`cycles=${ps.cycles}`);
        if (ps.stateCoupling > 0) parts.push(`stateCoupling=${ps.stateCoupling}`);
        if (ps.extraction > 0) parts.push(`extraction=${ps.extraction}`);
        if (ps.duplicates > 0) parts.push(`duplicates=${ps.duplicates}`);
        if (ps.templateClones > 0) parts.push(`templateClones=${ps.templateClones}`);
        lines.push(`- ${ps.packageKey}: ${parts.join(', ')}`);
      }
    }
    const totals = (data.health as { summaryTotals?: Record<string, number> }).summaryTotals;
    const fmtCount = (shown: number, total?: number): string =>
      total !== undefined && total > shown ? `${shown}/${total}` : `${shown}`;
    const summaryParts = [
      `unused=${fmtCount(data.health.unusedComponents.length, totals?.unused)}`,
      `orphans=${fmtCount(data.health.orphanFiles?.length ?? 0, totals?.orphans)}`,
      `hotspots=${fmtCount(data.health.couplingHotspots?.length ?? 0, totals?.hotspots)}`,
      `cycles=${fmtCount(data.health.circularDependencies?.length ?? 0, totals?.cycles)}`,
      `extraction=${fmtCount(data.health.extractionCandidates?.length ?? 0, totals?.extraction)}`,
      `duplicates=${fmtCount(data.health.duplicateCandidates?.length ?? 0, totals?.duplicates)}`,
      `templateClones=${fmtCount(data.health.templateClones?.length ?? 0, totals?.templateClones)}`,
      `untypedVue=${fmtCount(data.health.untypedVueScripts?.length ?? 0, totals?.untypedVue)}`,
      `directStorage=${fmtCount(data.health.directStorageAccess?.length ?? 0, totals?.directStorage)}`,
    ];
    lines.push(`SUMMARY: ${summaryParts.join(', ')}`);
    const emptyIndexDiag = env.diagnostics.find((d) => d.code === 'EMPTY_INDEX');
    if (emptyIndexDiag) {
      lines.push(`WARNING: ${emptyIndexDiag.message}`);
    } else if (
      data.totals?.files === 0 ||
      (data.packages && data.packages.length > 0 && data.packages.every((p) => p.fileCount === 0))
    ) {
      lines.push(
        'WARNING: No supported frontend files (.vue, .tsx, .jsx, .svelte, .astro, .ts, .js) were indexed (0 files analyzed).'
      );
    }
    if (data.health.unusedComponents.length > 0) {
      lines.push(`UNUSED COMPONENT CANDIDATES (${data.health.unusedComponents.length}):`);
      for (const c of data.health.unusedComponents) {
        lines.push(`- [${c.packageKey}] ${c.name} (${c.relPath}:${c.line}) [confidence=${c.confidence}]`);
      }
    }
    if (data.health.orphanFiles && data.health.orphanFiles.length > 0) {
      lines.push(`ORPHAN FILES (${data.health.orphanFiles.length}):`);
      for (const o of data.health.orphanFiles) {
        const symPart = o.primarySymbol ? ` (${o.primarySymbol})` : '';
        lines.push(`- [${o.packageKey}] ${o.relPath}${symPart} [${o.framework}, ${o.lineCount}L]`);
      }
    }
    if (data.health.couplingHotspots && data.health.couplingHotspots.length > 0) {
      lines.push(`COUPLING HOTSPOTS (${data.health.couplingHotspots.length}):`);
      for (const h of data.health.couplingHotspots) {
        lines.push(
          `- [${h.packageKey}] ${h.relPath} [${h.role}, fanIn=${h.fanIn}, fanOut=${h.fanOut}, I=${h.instability}] — ${h.reasons.join('; ')}`
        );
      }
    }
    if (data.health.circularDependencies && data.health.circularDependencies.length > 0) {
      lines.push(`CIRCULAR DEPENDENCIES (${data.health.circularDependencies.length}):`);
      for (const cy of data.health.circularDependencies) {
        lines.push(
          `- [${cy.packageKey}] (${cy.severity}, ${cy.length} files, ${cy.edgeKinds.join('+')}) ${cy.cycle.join(' -> ')} -> ${cy.cycle[0]}`
        );
      }
    }
    if (data.health.stateCouplingHotspots && data.health.stateCouplingHotspots.length > 0) {
      lines.push(`STATE COUPLING HOTSPOTS (${data.health.stateCouplingHotspots.length}):`);
      for (const sc of data.health.stateCouplingHotspots) {
        lines.push(
          `- [${sc.packageKey}] ${sc.stateName} [${sc.severity}, writers=${sc.writerFileCount}, readers=${sc.readerFileCount}, total=${sc.totalFileCount}] (${sc.sampleWriters.join(', ')})`
        );
      }
    }
    if (data.health.extractionCandidates && data.health.extractionCandidates.length > 0) {
      lines.push(`EXTRACTION CANDIDATES (${data.health.extractionCandidates.length}):`);
      for (const e of data.health.extractionCandidates) {
        const tplPart = e.templateLines > 0 ? `, file_tpl=${e.templateLines}L` : '';
        lines.push(
          `- [${e.packageKey}] ${e.componentName} (${e.relPath}, ${e.lineCount} lines${tplPart}, score=${e.score}, ${e.severity}) — ${e.reasons.join('; ')}`
        );
      }
    }
    if (data.health.duplicateCandidates && data.health.duplicateCandidates.length > 0) {
      lines.push(`DUPLICATE CANDIDATES (${data.health.duplicateCandidates.length}):`);
      for (const d of data.health.duplicateCandidates) {
        const verifiedPart =
          d.verifiedSimilarSymbols.length > 0
            ? ` [verified: ${d.verifiedSimilarSymbols.join(', ')}]`
            : '';
        lines.push(
          `- [${d.packageKey}] ${d.relPaths[0]} <-> ${d.relPaths[1]} [${d.confidence}]: ${d.sharedSymbols.join(', ')}${verifiedPart}${d.sharedRenderCount > 0 ? ` (+${d.sharedRenderCount} shared renders)` : ''}`
        );
      }
    }
    if (data.health.templateClones && data.health.templateClones.length > 0) {
      lines.push(`TEMPLATE CLONE CLUSTERS (${data.health.templateClones.length}):`);
      for (const c of data.health.templateClones) {
        const sampleList = c.samples
          .slice(0, 4)
          .map((s) => `${s.relPath}:L${s.startLine}-${s.endLine}`)
          .join(', ');
        lines.push(
          `- [${c.packageKey}] ${c.patternSummary} [${c.confidence}, sim=${c.similarity}, ${c.fileCount} files] — ${sampleList}`
        );
      }
    }
    if (data.health.untypedVueScripts && data.health.untypedVueScripts.length > 0) {
      lines.push(`UNTYPED VUE SCRIPTS (${data.health.untypedVueScripts.length}):`);
      for (const u of data.health.untypedVueScripts) {
        lines.push(`- [${u.packageKey}] ${u.relPath}:L${u.line} — ${u.reason}`);
      }
    }
    if (data.health.directStorageAccess && data.health.directStorageAccess.length > 0) {
      lines.push(`DIRECT STORAGE ACCESS (${data.health.directStorageAccess.length}):`);
      for (const s of data.health.directStorageAccess) {
        lines.push(`- [${s.packageKey}] ${s.relPath}:L${s.line} [${s.storageKind}] — ${s.snippet}`);
      }
    }
    if (data.health.diff) {
      const diff = data.health.diff;
      lines.push(`HEALTH DIFF (vs "${diff.label}" @ ${diff.baselineCapturedAt}):`);
      lines.push(
        `- Unused components: ${diff.unusedComponents.before} -> ${diff.unusedComponents.after} (resolved=${diff.unusedComponents.resolved.length}, new=${diff.unusedComponents.added.length})`
      );
      lines.push(
        `- Extraction candidates: ${diff.extractionCandidates.before} -> ${diff.extractionCandidates.after} (resolved=${diff.extractionCandidates.resolved.length}, improved=${diff.extractionCandidates.improved.length}, new=${diff.extractionCandidates.added.length})`
      );
      for (const imp of diff.extractionCandidates.improved.slice(0, 5)) {
        lines.push(
          `  * improved ${imp.relPath}: ${imp.beforeLines}L (score=${imp.beforeScore}) -> ${imp.afterLines}L (score=${imp.afterScore})`
        );
      }
      lines.push(
        `- Duplicate candidates: ${diff.duplicateCandidates.before} -> ${diff.duplicateCandidates.after} (resolved=${diff.duplicateCandidates.resolved.length}, new=${diff.duplicateCandidates.added.length})`
      );
      lines.push(
        `- Template clone clusters: ${diff.templateClones.before} -> ${diff.templateClones.after} (resolved=${diff.templateClones.resolvedCount}, new=${diff.templateClones.addedCount})`
      );
      if (diff.orphanFiles) {
        lines.push(
          `- Orphan files: ${diff.orphanFiles.before} -> ${diff.orphanFiles.after} (resolved=${diff.orphanFiles.resolved.length}, new=${diff.orphanFiles.added.length})`
        );
      }
      if (diff.couplingHotspots) {
        lines.push(
          `- Coupling hotspots: ${diff.couplingHotspots.before} -> ${diff.couplingHotspots.after} (resolved=${diff.couplingHotspots.resolved.length}, new=${diff.couplingHotspots.added.length})`
        );
      }
      if (diff.circularDependencies) {
        lines.push(
          `- Circular dependencies: ${diff.circularDependencies.before} -> ${diff.circularDependencies.after} (resolved=${diff.circularDependencies.resolved.length}, new=${diff.circularDependencies.added.length})`
        );
      }
      if (diff.stateCouplingHotspots) {
        lines.push(
          `- State coupling hotspots: ${diff.stateCouplingHotspots.before} -> ${diff.stateCouplingHotspots.after} (resolved=${diff.stateCouplingHotspots.resolved.length}, new=${diff.stateCouplingHotspots.added.length})`
        );
      }
    }
  }

  appendEnvelopeFooter(lines, env);
  return lines.join('\n');
}
