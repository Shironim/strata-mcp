import type { ComponentTreeNodeItem, QueryEnvelope } from '../../../engine/v2';
import { DomainError, encodeOffsetCursor } from '../../../engine/v2';
import {
  DEFAULT_RESPONSE_BUDGET_BYTES,
  MINIMUM_RESPONSE_BUDGET_BYTES,
  measureResponseBytes,
} from '../../context-budget';
import type { ToolCallResponse } from '../../types';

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

export function appendEnvelopeFooter(lines: string[], env: QueryEnvelope<unknown>): void {
  if (env.workspaceRevision) {
    lines.push(`REVISION: ${env.workspaceRevision}`);
  }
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

  for (const key of ['routes', 'files', 'flows', 'packages', 'items', 'matches'] as const) {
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
  if (node.ancestors) {
    for (const anc of node.ancestors) {
      count += countTreeNodes(anc);
    }
  }
  return count;
}

function pruneComponentTree(
  node: ComponentTreeNodeItem,
  maxDepth: number,
  maxChildren: number,
  depth = 0
): ComponentTreeNodeItem {
  if (depth >= maxDepth || (node.children.length === 0 && !node.ancestors?.length)) {
    return { ...node, children: [], ...(node.ancestors ? { ancestors: [] } : {}) };
  }
  const kept = node.children
    .slice(0, maxChildren)
    .map((child) => pruneComponentTree(child, maxDepth, maxChildren, depth + 1));
  const keptAncestors = node.ancestors
    ? node.ancestors
        .slice(0, maxChildren)
        .map((anc) => pruneComponentTree(anc, maxDepth, maxChildren, depth + 1))
    : undefined;
  return {
    ...node,
    children: kept,
    ...(keptAncestors !== undefined ? { ancestors: keptAncestors } : {}),
  };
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

  // 0. For view="health", trim auxiliary candidate lists progressively when they push
  //    the envelope beyond max_bytes (even if unusedComponents is small/empty).
  const rawData = env.data as Record<string, unknown> | undefined;
  const rawHealth = rawData?.health as
    | {
        unusedComponents?: unknown[];
        orphanFiles?: unknown[];
        couplingHotspots?: unknown[];
        circularDependencies?: unknown[];
        stateCouplingHotspots?: unknown[];
        extractionCandidates?: unknown[];
        duplicateCandidates?: unknown[];
        templateClones?: unknown[];
      }
    | undefined;
  if (
    rawHealth &&
    ((Array.isArray(rawHealth.orphanFiles) && rawHealth.orphanFiles.length > 0) ||
      (Array.isArray(rawHealth.couplingHotspots) && rawHealth.couplingHotspots.length > 0) ||
      (Array.isArray(rawHealth.circularDependencies) && rawHealth.circularDependencies.length > 0) ||
      (Array.isArray(rawHealth.stateCouplingHotspots) && rawHealth.stateCouplingHotspots.length > 0) ||
      (Array.isArray(rawHealth.extractionCandidates) && rawHealth.extractionCandidates.length > 0) ||
      (Array.isArray(rawHealth.duplicateCandidates) && rawHealth.duplicateCandidates.length > 0) ||
      (Array.isArray(rawHealth.templateClones) && rawHealth.templateClones.length > 0))
  ) {
    const extList = rawHealth.extractionCandidates ?? [];
    const dupList = rawHealth.duplicateCandidates ?? [];
    const cloneList = rawHealth.templateClones ?? [];
    const unusedList = rawHealth.unusedComponents ?? [];
    const orphanList = rawHealth.orphanFiles ?? [];
    const hotspotList = rawHealth.couplingHotspots ?? [];
    const cycleList = rawHealth.circularDependencies ?? [];
    const stateCouplingList = rawHealth.stateCouplingHotspots ?? [];
    const healthCaps: Array<[number, number, number, number, number]> = [
      [unusedList.length, 20, 15, 10, 15],
      [unusedList.length, 15, 10, 8, 10],
      [unusedList.length, 10, 8, 5, 8],
      [unusedList.length, 6, 5, 4, 5],
      [Math.min(unusedList.length, 25), 5, 4, 3, 4],
      [Math.min(unusedList.length, 15), 4, 3, 2, 3],
      [Math.min(unusedList.length, 8), 3, 2, 1, 2],
      [Math.min(unusedList.length, 5), 2, 1, 1, 1],
      [Math.min(unusedList.length, 2), 1, 1, 0, 1],
      [Math.min(unusedList.length, 1), 1, 0, 0, 0],
      [Math.min(unusedList.length, 1), 0, 0, 0, 0],
    ];
    const baseOffset = env.pagination?.offset ?? 0;
    const totalUnused = env.pagination?.total ?? unusedList.length;

    for (const [uCap, eCap, dCap, cCap, archCap] of healthCaps) {
      const slicedUnused = unusedList.slice(0, uCap);
      const slicedExt = extList.slice(0, eCap);
      const slicedDup = dupList.slice(0, dCap);
      const slicedClones = cloneList.slice(0, cCap);
      const slicedOrphans = orphanList.slice(0, archCap);
      const slicedHotspots = hotspotList.slice(0, archCap);
      const slicedCycles = cycleList.slice(0, archCap);
      const slicedStateCoupling = stateCouplingList.slice(0, archCap);
      const nextOffset = baseOffset + slicedUnused.length;
      const hasMoreUnused = nextOffset < totalUnused;
      const nextCursor = hasMoreUnused ? encodeOffsetCursor(nextOffset, env.workspaceRevision) : null;
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: {
          ...rawData,
          health: {
            ...rawHealth,
            unusedComponents: slicedUnused,
            ...(Array.isArray(rawHealth.orphanFiles) ? { orphanFiles: slicedOrphans } : {}),
            ...(Array.isArray(rawHealth.couplingHotspots) ? { couplingHotspots: slicedHotspots } : {}),
            ...(Array.isArray(rawHealth.circularDependencies) ? { circularDependencies: slicedCycles } : {}),
            ...(Array.isArray(rawHealth.stateCouplingHotspots) ? { stateCouplingHotspots: slicedStateCoupling } : {}),
            extractionCandidates: slicedExt,
            duplicateCandidates: slicedDup,
            ...(Array.isArray(rawHealth.templateClones) ? { templateClones: slicedClones } : {}),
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
            message: `Health view trimmed to fit max_bytes=${budget} (unused=${slicedUnused.length}/${totalUnused}, orphans=${slicedOrphans.length}/${orphanList.length}, hotspots=${slicedHotspots.length}/${hotspotList.length}, cycles=${slicedCycles.length}/${cycleList.length}${stateCouplingList.length > 0 ? `, stateCoupling=${slicedStateCoupling.length}/${stateCouplingList.length}` : ''}, extraction=${slicedExt.length}/${extList.length}, duplicates=${slicedDup.length}/${dupList.length}${cloneList.length > 0 ? `, templateClones=${slicedClones.length}/${cloneList.length}` : ''}). Pass package filter or increase max_bytes for full results.`,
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
      const nextCursor = hasMore ? encodeOffsetCursor(nextOffset, env.workspaceRevision) : null;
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
