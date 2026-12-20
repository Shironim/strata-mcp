import type {
  CodeSearchResultData,
  ComponentTreeNodeItem,
  FileInspectionData,
  GraphQueryData,
  QueryEnvelope,
  SourceSliceData,
} from '../../../engine/v2';
import { appendEnvelopeFooter } from './budget';

export function formatFileInspectionText(env: QueryEnvelope<FileInspectionData>): string {
  const { data } = env;
  const lines: string[] = [
    `FILE: ${data.filePath}`,
    `PACKAGE: ${data.packageKey} | FRAMEWORK: ${data.framework} | BOUNDARY: ${data.renderBoundary}${data.boundaryDirective ? ` (${data.boundaryDirective})` : ''} | VERIFICATION: tier=${env.verification}`,
  ];

  if (data.blockMetrics) {
    const bm = data.blockMetrics;
    const parts: string[] = [];
    if (bm.scriptLines > 0) parts.push(`script=${bm.scriptLines}L`);
    if (bm.scriptSetupLines > 0) parts.push(`scriptSetup=${bm.scriptSetupLines}L`);
    if (bm.templateLines > 0) parts.push(`template=${bm.templateLines}L`);
    if (bm.styleLines > 0) parts.push(`style=${bm.styleLines}L`);
    lines.push(
      `BLOCKS: total=${bm.totalLines}L${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`
    );
  }

  if (data.contract) {
    lines.push(`PROPS (${data.contract.props.length}):`);
    for (const p of data.contract.props) {
      lines.push(`- ${p.name}${p.required ? '' : '?'}: ${p.type}`);
    }
    if (data.contract.emits && data.contract.emits.length > 0) {
      lines.push(`EMITS: ${data.contract.emits.join(', ')}`);
    }
    if (data.contract.models && data.contract.models.length > 0) {
      lines.push(
        `MODELS: ${data.contract.models
          .map((m) => `${m.name}${m.required ? '' : '?'}${m.type ? `: ${m.type}` : ''}`)
          .join(', ')}`
      );
    }
    if (data.contract.slots.length > 0) {
      lines.push(`SLOTS: ${data.contract.slots.join(', ')}`);
    }
    if (data.contract.renderedComponents.length > 0) {
      lines.push(`RENDERS: ${data.contract.renderedComponents.join(', ')}`);
    }
    if (data.contract.renderedEdges && data.contract.renderedEdges.length > 0) {
      const grouped = new Map<string, { target: string; lines: number[]; confidence: string }>();
      for (const re of data.contract.renderedEdges) {
        const target = re.targetRelPath ? `${re.targetName} (${re.targetRelPath})` : re.targetName;
        const entry = grouped.get(target);
        if (entry) {
          entry.lines.push(re.line);
        } else {
          grouped.set(target, { target, lines: [re.line], confidence: re.confidence });
        }
      }
      lines.push(`RENDERED EDGES (${data.contract.renderedEdges.length} total, ${grouped.size} unique):`);
      for (const entry of grouped.values()) {
        const lineSummary =
          entry.lines.length <= 4
            ? entry.lines.map((l) => `L${l}`).join(', ')
            : `${entry.lines.slice(0, 3).map((l) => `L${l}`).join(', ')}, +${entry.lines.length - 3} more`;
        lines.push(`- ${entry.target} (x${entry.lines.length}) @ ${lineSummary} [${entry.confidence}]`);
      }
    }
  }

  if (data.outline) {
    lines.push(`OUTLINE (${data.outline.length}):`);
    for (const s of data.outline) {
      const exp = s.isExported ? 'export ' : '';
      lines.push(
        `- [${s.kind}] ${exp}${s.name} (L${s.startLine}-${s.endLine}) id=${s.symbolId} (${s.sourceRef})`
      );
    }
  }

  if (data.templateOutline && data.templateOutline.length > 0) {
    lines.push(`TEMPLATE OUTLINE (${data.templateOutline.length}):`);
    for (const item of data.templateOutline) {
      const details = [item.condition, item.label].filter(Boolean).join(' ');
      const detailPart = details ? ` ${details}` : '';
      lines.push(
        `- [${item.kind}] <${item.tag}>${detailPart} (L${item.startLine}-${item.endLine}, ${item.lineCount}L)`
      );
    }
  }

  if (data.boundaries) {
    lines.push(`OUTBOUND HTTP (${data.boundaries.outboundHttp.length}):`);
    for (const b of data.boundaries.outboundHttp) {
      const via = b.viaSymbol ? ` via ${b.viaSymbol}` : '';
      const targetHint = b.backendTargetHint ? ` -> [Backend: ${b.backendTargetHint.relPath}]` : '';
      lines.push(`- ${b.method} ${b.url} [${b.client}, ${b.source}${via}] @ ${b.filePath}:${b.line}${targetHint}`);
    }
  }

  if (data.imports) {
    lines.push(`IMPORTS (${data.imports.length}):`);
    for (const imp of data.imports) {
      const target = imp.resolvedFilePath ?? '(external/unresolved)';
      lines.push(`- L${imp.line} ${imp.isTypeOnly ? 'type ' : ''}"${imp.specifier}" -> ${target}`);
    }
  }

  if (data.decisions && data.decisions.length > 0) {
    lines.push(`DECISIONS (${data.decisions.length}):`);
    for (const d of data.decisions) {
      const tags = d.tags.length > 0 ? ` [${d.tags.join(', ')}]` : '';
      lines.push(`- #${d.id} ${d.decision} — ${d.reason}${tags}`);
    }
  }

  appendEnvelopeFooter(lines, env);
  return lines.join('\n');
}

function renderTreeLines(node: ComponentTreeNodeItem, lines: string[], indent = ''): void {
  const pageTag = node.isPage ? ' [page]' : '';
  lines.push(`${indent}- [${node.packageKey}] ${node.componentName} (${node.relPath})${pageTag}`);
  for (const child of node.children) {
    renderTreeLines(child, lines, `${indent}  `);
  }
}

export function formatGraphQueryText(env: QueryEnvelope<GraphQueryData>): string {
  const { data } = env;
  const lines: string[] = [
    `GRAPH QUERY: ${data.query} (${data.targetSummary})`,
    `SCOPE: ${env.scope} | VERIFICATION: tier=${env.verification}`,
  ];

  if (data.summaryByPackage?.length) {
    lines.push('SUMMARY BY PACKAGE:');
    for (const g of data.summaryByPackage) {
      lines.push(`- ${g.packageKey}: ${g.count} hit(s) across ${g.fileCount} file(s)`);
    }
  }

  if (data.tree) {
    if (data.tree.ancestors?.length) {
      lines.push('ANCESTORS (up):');
      for (const anc of data.tree.ancestors) {
        renderTreeLines(anc, lines, '  ');
      }
    }
    lines.push('COMPONENT TREE:');
    renderTreeLines(data.tree, lines);
  }

  if (data.items) {
    lines.push(`RESULTS (${data.items.length}):`);
    for (const item of data.items) {
      const flags = [item.isDefinition ? 'def' : '', item.isWriteAccess ? 'write' : '']
        .filter(Boolean)
        .join(',');
      const baseKind = item.kind ?? '';
      const tag = flags ? (baseKind ? `${baseKind},${flags}` : flags) : baseKind;
      const countPart =
        item.callCount && item.callCount > 1
          ? ` (x${item.callCount}${item.lines?.length ? `, lines: ${item.lines.join(',')}` : ''})`
          : '';
      const pkgPart = item.packageKey !== undefined ? `[${item.packageKey}]` : '';
      const locPart = [item.relPath, item.line, item.column]
        .filter((v) => v !== undefined)
        .join(':');
      const tagPart = tag ? `[${tag}]` : '';
      const snippetPart =
        item.snippet !== undefined ? `${item.snippet}${countPart}` : countPart.trim();
      const refPart = item.sourceRef !== undefined ? `(${item.sourceRef})` : '';
      const lineParts = [pkgPart, locPart, tagPart, snippetPart, refPart].filter(Boolean);
      lines.push(`- ${lineParts.join(' ')}`);
    }
  }

  if (data.decisions && data.decisions.length > 0) {
    lines.push(`DECISIONS (${data.decisions.length}):`);
    for (const d of data.decisions) {
      const tags = d.tags.length > 0 ? ` [${d.tags.join(', ')}]` : '';
      lines.push(`- #${d.id} ${d.decision} — ${d.reason}${tags}`);
    }
  }

  appendEnvelopeFooter(lines, env);
  return lines.join('\n');
}

export function formatSourceSliceText(env: QueryEnvelope<SourceSliceData>): string {
  const { data } = env;
  const lines: string[] = [
    `SLICE: ${data.filePath} (L${data.startLine}-${data.endLine} of ${data.totalLines}) (${data.sourceRef})`,
    '```',
    data.content,
    '```',
  ];
  appendEnvelopeFooter(lines, env);
  return lines.join('\n');
}

export function formatCodeSearchText(env: QueryEnvelope<CodeSearchResultData>): string {
  const { data } = env;
  if (data.summary) {
    const lines: string[] = [
      `SEARCH (${data.kind}, aggregate): ${data.summary.totalHits} hit(s) across ${data.summary.totalFiles} file(s)`,
      `SCOPE: ${env.scope} | VERIFICATION: tier=${env.verification}`,
    ];
    if (data.summary.topFiles.length > 0) {
      lines.push(`TOP FILES (${data.summary.topFiles.length}):`);
      for (const f of data.summary.topFiles) {
        lines.push(`- [${f.packageKey}] ${f.relPath}: ${f.hits} hit(s)`);
      }
    }
    appendEnvelopeFooter(lines, env);
    return lines.join('\n');
  }
  const lines: string[] = [
    `SEARCH (${data.kind}): ${data.matches.length} match(es)`,
    `SCOPE: ${env.scope} | VERIFICATION: tier=${env.verification}`,
  ];
  for (const m of data.matches) {
    const idPart = m.symbolId ? ` id=${m.symbolId}` : '';
    lines.push(
      `- [${m.packageKey}] ${m.relPath}:${m.line}:${m.column} [${m.kind}] ${m.name}: ${m.snippet}${idPart} (${m.sourceRef})`
    );
  }
  appendEnvelopeFooter(lines, env);
  return lines.join('\n');
}
