import type {
  CodeSearchMatchItem,
  ComponentTreeNodeItem,
  FileInspectionData,
  GraphQueryData,
  QueryEnvelope,
  SourceSliceData,
  WorkspaceMapData,
} from '../../engine/v2';
import { DomainError, encodeOffsetCursor } from '../../engine/v2';
import {
  DEFAULT_RESPONSE_BUDGET_BYTES,
  MINIMUM_RESPONSE_BUDGET_BYTES,
  measureResponseBytes,
} from '../../engine/context-budget';
import type { ToolCallResponse } from '../types';

/**
 * Centralized transport error mapper (backend-standards):
 * Maps typed DomainErrors and unexpected failures into consistent MCP error responses.
 */
export function formatToolError(error: unknown): ToolCallResponse {
  if (error instanceof DomainError) {
    const details = error.details ? ` ${JSON.stringify(error.details)}` : '';
    return {
      isError: true,
      content: [{ type: 'text', text: `[${error.code}] ${error.message}${details}` }],
      structuredContent: {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
      },
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: 'text', text: `[INTERNAL_ERROR] ${message}` }],
    structuredContent: {
      error: {
        code: 'INTERNAL_ERROR',
        message,
      },
    },
  };
}

function appendEnvelopeFooter(lines: string[], env: QueryEnvelope<unknown>): void {
  if (env.pagination?.hasMore && env.pagination.nextCursor) {
    lines.push(
      `PAGINATION: showing ${env.pagination.offset + 1}-${env.pagination.offset + Math.min(env.pagination.limit, env.pagination.total - env.pagination.offset)} of ${env.pagination.total} (cursor: "${env.pagination.nextCursor}")`
    );
  }
  if (env.omissions.length > 0) {
    lines.push(`OMISSIONS (${env.omissions.length}, manual check required):`);
    for (const om of env.omissions) {
      const refPart = om.sourceRef ? ` (${om.sourceRef})` : '';
      lines.push(`- [${om.code}] ${om.filePath}:${om.line}:${om.column} — ${om.reason}${refPart}`);
    }
  }
  if (env.diagnostics.length > 0) {
    lines.push(`DIAGNOSTICS (${env.diagnostics.length}):`);
    for (const d of env.diagnostics) {
      lines.push(`- [${d.code}] ${d.message}`);
    }
  }
}

export function buildEnvelopeResponse<T>(
  env: QueryEnvelope<T>,
  format: 'text' | 'json',
  renderText: (env: QueryEnvelope<T>) => string
): ToolCallResponse {
  if (format === 'json') {
    return {
      content: [{ type: 'text', text: JSON.stringify(env) }],
      structuredContent: env as unknown as Record<string, unknown>,
    };
  }
  return {
    content: [{ type: 'text', text: renderText(env) }],
    structuredContent: env as unknown as Record<string, unknown>,
  };
}

export interface EnvelopeBudgetFitOptions {
  maxBytes?: number;
  includeStructured: boolean;
}

interface PageableSliceAdapter {
  items: unknown[];
  applySlice: (data: Record<string, unknown>, sliced: unknown[]) => Record<string, unknown>;
}

function resolvePageableAdapter(data: unknown): PageableSliceAdapter | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;

  for (const key of ['routes', 'files', 'packages', 'items', 'matches'] as const) {
    if (Array.isArray(rec[key])) {
      return {
        items: rec[key] as unknown[],
        applySlice: (d, sliced) => ({ ...d, [key]: sliced }),
      };
    }
  }

  const health = rec.health as Record<string, unknown> | undefined;
  if (health && Array.isArray(health.unusedComponents)) {
    return {
      items: health.unusedComponents as unknown[],
      applySlice: (d, sliced) => ({
        ...d,
        health: {
          ...(d.health as Record<string, unknown>),
          unusedComponents: sliced,
        },
      }),
    };
  }

  return null;
}

function countTreeNodes(node: ComponentTreeNodeItem): number {
  let count = 1;
  for (const child of node.children) {
    count += countTreeNodes(child);
  }
  return count;
}

function pruneComponentTree(
  node: ComponentTreeNodeItem,
  maxDepth: number,
  maxChildren: number,
  depth = 0
): ComponentTreeNodeItem {
  if (depth >= maxDepth || node.children.length === 0) {
    return { ...node, children: [] };
  }
  const kept = node.children
    .slice(0, maxChildren)
    .map((child) => pruneComponentTree(child, maxDepth, maxChildren, depth + 1));
  return { ...node, children: kept };
}

/**
 * Gracefully fits a v2 QueryEnvelope response into `maxBytes` via auto-pagination (for list
 * collections) or progressive tree pruning (for `componentTree`), avoiding empty hard-fail
 * `BUDGET_RESPONSE_TOO_LARGE` errors on medium/large monorepo packages.
 */
export function fitEnvelopeResponseToBudget<T>(
  env: QueryEnvelope<T>,
  format: 'text' | 'json',
  renderText: (env: QueryEnvelope<T>) => string,
  options: EnvelopeBudgetFitOptions
): ToolCallResponse {
  const budget =
    typeof options.maxBytes === 'number' &&
    Number.isSafeInteger(options.maxBytes) &&
    options.maxBytes >= MINIMUM_RESPONSE_BUDGET_BYTES
      ? options.maxBytes
      : DEFAULT_RESPONSE_BUDGET_BYTES;

  const measureTransport = (candidate: ToolCallResponse): number => {
    if (!options.includeStructured && candidate.structuredContent && candidate.content.length > 0) {
      return measureResponseBytes({ content: candidate.content });
    }
    return measureResponseBytes(candidate);
  };

  const full = buildEnvelopeResponse(env, format, renderText);
  if (measureTransport(full) <= budget) {
    return full;
  }

  // 0. For view="health", trim auxiliary candidate lists (extractionCandidates & duplicateCandidates)
  //    progressively when they push the envelope beyond max_bytes (even if unusedComponents is small/empty).
  const rawData = env.data as Record<string, unknown> | undefined;
  const rawHealth = rawData?.health as
    | {
        unusedComponents?: unknown[];
        extractionCandidates?: unknown[];
        duplicateCandidates?: unknown[];
      }
    | undefined;
  if (
    rawHealth &&
    ((Array.isArray(rawHealth.extractionCandidates) && rawHealth.extractionCandidates.length > 0) ||
      (Array.isArray(rawHealth.duplicateCandidates) && rawHealth.duplicateCandidates.length > 0))
  ) {
    const extList = rawHealth.extractionCandidates ?? [];
    const dupList = rawHealth.duplicateCandidates ?? [];
    const unusedList = rawHealth.unusedComponents ?? [];
    const healthCaps: Array<[number, number, number]> = [
      [unusedList.length, 10, 8],
      [unusedList.length, 6, 5],
      [Math.min(unusedList.length, 25), 5, 4],
      [Math.min(unusedList.length, 15), 4, 3],
      [Math.min(unusedList.length, 8), 3, 2],
      [Math.min(unusedList.length, 5), 2, 1],
      [Math.min(unusedList.length, 2), 1, 1],
      [Math.min(unusedList.length, 1), 1, 0],
      [Math.min(unusedList.length, 1), 0, 0],
    ];
    const baseOffset = env.pagination?.offset ?? 0;
    const totalUnused = env.pagination?.total ?? unusedList.length;

    for (const [uCap, eCap, dCap] of healthCaps) {
      const slicedUnused = unusedList.slice(0, uCap);
      const slicedExt = extList.slice(0, eCap);
      const slicedDup = dupList.slice(0, dCap);
      const nextOffset = baseOffset + slicedUnused.length;
      const hasMoreUnused = nextOffset < totalUnused;
      const nextCursor = hasMoreUnused ? encodeOffsetCursor(nextOffset) : null;
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: {
          ...rawData,
          health: {
            ...rawHealth,
            unusedComponents: slicedUnused,
            extractionCandidates: slicedExt,
            duplicateCandidates: slicedDup,
          },
        } as T,
        ...(env.pagination
          ? {
              pagination: {
                total: totalUnused,
                limit: Math.max(1, slicedUnused.length),
                offset: baseOffset,
                hasMore: hasMoreUnused,
                nextCursor,
              },
            }
          : {}),
        diagnostics: [
          ...env.diagnostics,
          {
            code: 'BUDGET_AUTO_PAGINATED',
            message: `Health view trimmed to fit max_bytes=${budget} (unused=${slicedUnused.length}/${totalUnused}, extraction=${slicedExt.length}/${extList.length}, duplicates=${slicedDup.length}/${dupList.length}). Pass package filter or increase max_bytes for full results.`,
          },
        ],
      };
      const candidate = buildEnvelopeResponse(trimmedEnv, format, renderText);
      if (measureTransport(candidate) <= budget) {
        return candidate;
      }
    }
  }

  // 1. Auto-paginate list collections (routes, files, packages, health.unusedComponents, items, matches)
  const adapter = resolvePageableAdapter(env.data);
  if (adapter && adapter.items.length > 1) {
    const baseOffset = env.pagination?.offset ?? 0;
    const total = env.pagination?.total ?? adapter.items.length;

    const buildTrimmed = (count: number): ToolCallResponse => {
      const sliced = adapter.items.slice(0, count);
      const nextOffset = baseOffset + count;
      const hasMore = nextOffset < total;
      const nextCursor = hasMore ? encodeOffsetCursor(nextOffset) : null;
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: adapter.applySlice(env.data as Record<string, unknown>, sliced) as T,
        pagination: {
          total,
          limit: count,
          offset: baseOffset,
          hasMore,
          nextCursor,
        },
        diagnostics: hasMore
          ? [
              ...env.diagnostics,
              {
                code: 'BUDGET_AUTO_PAGINATED',
                message: `Auto-paginated to ${count} of ${total} item(s) to fit max_bytes=${budget}. Pass cursor="${nextCursor}" for the next page or increase max_bytes.`,
              },
            ]
          : env.diagnostics,
      };
      return buildEnvelopeResponse(trimmedEnv, format, renderText);
    };

    const one = buildTrimmed(1);
    if (measureTransport(one) > budget) {
      return full;
    }

    let low = 1;
    let high = adapter.items.length - 1;
    let best = one;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = buildTrimmed(mid);
      if (measureTransport(candidate) <= budget) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best;
  }

  // 2. Gracefully prune componentTree responses instead of hard-failing with empty payload
  const rec = env.data as Record<string, unknown> | undefined;
  const tree = rec?.tree as ComponentTreeNodeItem | undefined;
  if (tree && Array.isArray(tree.children)) {
    const originalNodes = countTreeNodes(tree);
    const schedules: Array<[number, number]> = [
      [4, 20],
      [4, 10],
      [3, 8],
      [3, 5],
      [2, 5],
      [2, 3],
      [1, 5],
      [1, 2],
      [1, 1],
      [0, 0],
    ];
    for (const [maxDepth, maxChildren] of schedules) {
      const pruned = pruneComponentTree(tree, maxDepth, maxChildren);
      const keptNodes = countTreeNodes(pruned);
      const omitted = Math.max(0, originalNodes - keptNodes);
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: { ...(rec as Record<string, unknown>), tree: pruned } as T,
        diagnostics: [
          ...env.diagnostics.filter((d) => d.code !== 'COMPONENT_TREE_TRUNCATED'),
          {
            code: 'COMPONENT_TREE_TRUNCATED',
            message: `Component tree auto-pruned (${omitted} node(s) omitted; maxDepth=${maxDepth}, maxChildren=${maxChildren}) to fit max_bytes=${budget}. Increase max_bytes or narrow scope.max_depth.`,
          },
        ],
      };
      const candidate = buildEnvelopeResponse(trimmedEnv, format, renderText);
      if (measureTransport(candidate) <= budget) {
        return candidate;
      }
    }
  }

  return full;
}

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
      lines.push(`- [${r.packageKey}] ${r.urlPath} -> ${r.relPath} (${r.routeType})${boundary}`);
    }
  }

  if (data.files?.length) {
    lines.push('FILES:');
    for (const f of data.files) {
      const flags = [f.isPage ? 'page' : '', f.isLayout ? 'layout' : '', f.renderBoundary ?? '']
        .filter(Boolean)
        .join(',');
      lines.push(`- [${f.packageKey}] ${f.relPath} (${f.framework}${flags ? `, ${flags}` : ''})`);
    }
  }

  if (data.health) {
    lines.push(`UNUSED COMPONENT CANDIDATES (${data.health.unusedComponents.length}):`);
    for (const c of data.health.unusedComponents) {
      lines.push(`- [${c.packageKey}] ${c.name} (${c.relPath}:${c.line}) [confidence=${c.confidence}]`);
    }
    if (data.health.extractionCandidates && data.health.extractionCandidates.length > 0) {
      lines.push(`EXTRACTION CANDIDATES (${data.health.extractionCandidates.length}):`);
      for (const e of data.health.extractionCandidates) {
        lines.push(
          `- [${e.packageKey}] ${e.componentName} (${e.relPath}, ${e.lineCount} lines, score=${e.score}, ${e.severity}) — ${e.reasons.join('; ')}`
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
  }

  appendEnvelopeFooter(lines, env);
  return lines.join('\n');
}

export function formatFileInspectionText(env: QueryEnvelope<FileInspectionData>): string {
  const { data } = env;
  const lines: string[] = [
    `FILE: ${data.filePath}`,
    `PACKAGE: ${data.packageKey} | FRAMEWORK: ${data.framework} | BOUNDARY: ${data.renderBoundary}${data.boundaryDirective ? ` (${data.boundaryDirective})` : ''} | VERIFICATION: tier=${env.verification}`,
  ];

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
    lines.push('COMPONENT TREE:');
    renderTreeLines(data.tree, lines);
  }

  if (data.items) {
    lines.push(`RESULTS (${data.items.length}):`);
    for (const item of data.items) {
      const flags = [item.isDefinition ? 'def' : '', item.isWriteAccess ? 'write' : '']
        .filter(Boolean)
        .join(',');
      const tag = flags ? `${item.kind},${flags}` : item.kind;
      lines.push(
        `- [${item.packageKey}] ${item.relPath}:${item.line}:${item.column} [${tag}] ${item.snippet} (${item.sourceRef})`
      );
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

export function formatCodeSearchText(
  env: QueryEnvelope<{ kind: string; matches: CodeSearchMatchItem[] }>
): string {
  const { data } = env;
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
