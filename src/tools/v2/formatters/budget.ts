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
        untypedVueScripts?: unknown[];
        directStorageAccess?: unknown[];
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
      (Array.isArray(rawHealth.templateClones) && rawHealth.templateClones.length > 0) ||
      (Array.isArray(rawHealth.untypedVueScripts) && rawHealth.untypedVueScripts.length > 0) ||
      (Array.isArray(rawHealth.directStorageAccess) && rawHealth.directStorageAccess.length > 0))
  ) {
    const extList = rawHealth.extractionCandidates ?? [];
    const dupList = rawHealth.duplicateCandidates ?? [];
    const cloneList = rawHealth.templateClones ?? [];
    const unusedList = rawHealth.unusedComponents ?? [];
    const orphanList = rawHealth.orphanFiles ?? [];
    const hotspotList = rawHealth.couplingHotspots ?? [];
    const cycleList = rawHealth.circularDependencies ?? [];
    const stateCouplingList = rawHealth.stateCouplingHotspots ?? [];
    const untypedVueList = rawHealth.untypedVueScripts ?? [];
    const directStorageList = rawHealth.directStorageAccess ?? [];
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
      const slicedUntypedVue = untypedVueList.slice(0, archCap);
      const slicedDirectStorage = directStorageList.slice(0, archCap);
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
            ...(Array.isArray(rawHealth.untypedVueScripts) ? { untypedVueScripts: slicedUntypedVue } : {}),
            ...(Array.isArray(rawHealth.directStorageAccess) ? { directStorageAccess: slicedDirectStorage } : {}),
            summaryTotals: {
              unused: totalUnused,
              orphans: orphanList.length,
              hotspots: hotspotList.length,
              cycles: cycleList.length,
              stateCoupling: stateCouplingList.length,
              extraction: extList.length,
              duplicates: dupList.length,
              templateClones: cloneList.length,
              untypedVue: untypedVueList.length,
              directStorage: directStorageList.length,
            },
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
            message: `Health view trimmed to fit max_bytes=${budget} (unused=${slicedUnused.length}/${totalUnused}, orphans=${slicedOrphans.length}/${orphanList.length}, hotspots=${slicedHotspots.length}/${hotspotList.length}, cycles=${slicedCycles.length}/${cycleList.length}${stateCouplingList.length > 0 ? `, stateCoupling=${slicedStateCoupling.length}/${stateCouplingList.length}` : ''}, extraction=${slicedExt.length}/${extList.length}, duplicates=${slicedDup.length}/${dupList.length}${cloneList.length > 0 ? `, templateClones=${slicedClones.length}/${cloneList.length}` : ''}${untypedVueList.length > 0 ? `, untypedVue=${slicedUntypedVue.length}/${untypedVueList.length}` : ''}${directStorageList.length > 0 ? `, directStorage=${slicedDirectStorage.length}/${directStorageList.length}` : ''}). Pass package filter or increase max_bytes for full results.`,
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

    const buildTrimmed = (count: number, omissionCap?: number): ToolCallResponse => {
      const sliced = adapter.items.slice(0, count);
      const nextOffset = baseOffset + count;
      const hasMore = nextOffset < total;
      const nextCursor = hasMore ? encodeOffsetCursor(nextOffset, env.workspaceRevision) : null;
      const cappedOmissions =
        typeof omissionCap === 'number' && omissionCap < env.omissions.length
          ? env.omissions.slice(0, omissionCap)
          : env.omissions;
      const diagnostics = [...env.diagnostics];
      if (hasMore) {
        diagnostics.push({
          code: 'BUDGET_AUTO_PAGINATED',
          message: `Auto-paginated to ${count} of ${total} item(s) to fit max_bytes=${budget}. Pass cursor="${nextCursor}" for the next page or increase max_bytes.`,
        });
      }
      if (cappedOmissions.length < env.omissions.length) {
        diagnostics.push({
          code: 'BUDGET_OMISSIONS_TRIMMED',
          message: `Omissions trimmed to ${cappedOmissions.length} of ${env.omissions.length} to fit max_bytes=${budget}. Increase max_bytes for full omissions.`,
        });
      }
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: adapter.applySlice(env.data as Record<string, unknown>, sliced) as T,
        omissions: cappedOmissions,
        pagination: {
          total,
          limit: count,
          offset: baseOffset,
          hasMore,
          nextCursor,
        },
        diagnostics,
      };
      return buildEnvelopeResponse(trimmedEnv, format, renderText);
    };

    const omissionCapsToTry: Array<number | undefined> = [undefined];
    if (env.omissions.length > 5) omissionCapsToTry.push(5);
    if (env.omissions.length > 0) omissionCapsToTry.push(0);

    for (const omissionCap of omissionCapsToTry) {
      const one = buildTrimmed(1, omissionCap);
      if (measureTransport(one) > budget) {
        continue;
      }

      let low = 1;
      let high = adapter.items.length - 1;
      let best = one;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = buildTrimmed(mid, omissionCap);
        if (measureTransport(candidate) <= budget) {
          best = candidate;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      return best;
    }

    return full;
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

  // 3. Gracefully trim get_change_impact affected lists and/or large omissions arrays
  const rawAffected = rec?.affected as
    | {
        totalSites?: number;
        components?: unknown[];
        routes?: unknown[];
        stateConsumers?: unknown[];
        tests?: unknown[];
      }
    | undefined;
  if (rawAffected && Array.isArray(rawAffected.components)) {
    const compLen = rawAffected.components.length;
    const routeLen = Array.isArray(rawAffected.routes) ? rawAffected.routes.length : 0;
    const impactCaps: Array<[number, number, number]> = [
      [Math.min(compLen, 30), Math.min(routeLen, 15), Math.min(env.omissions.length, 10)],
      [Math.min(compLen, 15), Math.min(routeLen, 10), Math.min(env.omissions.length, 5)],
      [Math.min(compLen, 5), Math.min(routeLen, 5), 0],
      [0, 0, 0],
    ];
    for (const [compCap, routeCap, omCap] of impactCaps) {
      const slicedComps = rawAffected.components.slice(0, compCap);
      const slicedRoutes = Array.isArray(rawAffected.routes)
        ? rawAffected.routes.slice(0, routeCap)
        : undefined;
      const slicedOmissions = env.omissions.slice(0, omCap);
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: {
          ...(rec as Record<string, unknown>),
          affected: {
            ...rawAffected,
            components: slicedComps,
            ...(slicedRoutes ? { routes: slicedRoutes } : {}),
          },
        } as T,
        omissions: slicedOmissions,
        diagnostics: [
          ...(env.diagnostics ?? []),
          {
            code: 'BUDGET_AUTO_PAGINATED',
            message: `Change impact trimmed to fit max_bytes=${budget} (components=${slicedComps.length}/${compLen}, omissions=${slicedOmissions.length}/${env.omissions.length}). Increase max_bytes for full details.`,
          },
        ],
      };
      const candidate = buildEnvelopeResponse(trimmedEnv, format, renderText);
      if (measureTransport(candidate) <= budget) {
        return candidate;
      }
    }
  }

  // 4. Gracefully trim explain_component usage lists (ancestors, routes, children, stateDependencies) and tests
  const rawUsage = rec?.usage as
    | {
        directDependents?: number;
        ancestors?: unknown[];
        children?: unknown[];
        routes?: unknown[];
        stateDependencies?: unknown[];
      }
    | undefined;
  if (
    rawUsage &&
    typeof rawUsage.directDependents === 'number' &&
    Array.isArray(rawUsage.ancestors) &&
    Array.isArray(rawUsage.routes)
  ) {
    const ancLen = rawUsage.ancestors.length;
    const routeLen = rawUsage.routes.length;
    const childLen = Array.isArray(rawUsage.children) ? rawUsage.children.length : 0;
    const stateLen = Array.isArray(rawUsage.stateDependencies) ? rawUsage.stateDependencies.length : 0;
    const testsArr = Array.isArray(rec?.tests) ? (rec.tests as unknown[]) : [];
    const explainCaps: Array<[number, number, number, number, number]> = [
      [Math.min(ancLen, 15), Math.min(routeLen, 15), Math.min(childLen, 15), Math.min(stateLen, 15), Math.min(testsArr.length, 10)],
      [Math.min(ancLen, 8), Math.min(routeLen, 8), Math.min(childLen, 8), Math.min(stateLen, 8), Math.min(testsArr.length, 5)],
      [Math.min(ancLen, 3), Math.min(routeLen, 5), Math.min(childLen, 5), Math.min(stateLen, 5), Math.min(testsArr.length, 3)],
      [0, 0, 0, 0, 0],
    ];
    for (const [ancCap, routeCap, childCap, stateCap, testCap] of explainCaps) {
      const slicedAncestors = rawUsage.ancestors.slice(0, ancCap);
      const slicedRoutes = rawUsage.routes.slice(0, routeCap);
      const slicedChildren = Array.isArray(rawUsage.children)
        ? rawUsage.children.slice(0, childCap)
        : undefined;
      const slicedState = Array.isArray(rawUsage.stateDependencies)
        ? rawUsage.stateDependencies.slice(0, stateCap)
        : undefined;
      const slicedTests = Array.isArray(rec?.tests) ? testsArr.slice(0, testCap) : undefined;
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: {
          ...(rec as Record<string, unknown>),
          usage: {
            ...rawUsage,
            ancestors: slicedAncestors,
            routes: slicedRoutes,
            ...(slicedChildren ? { children: slicedChildren } : {}),
            ...(slicedState ? { stateDependencies: slicedState } : {}),
          },
          ...(slicedTests ? { tests: slicedTests } : {}),
        } as T,
        diagnostics: [
          ...(env.diagnostics ?? []),
          {
            code: 'BUDGET_AUTO_PAGINATED',
            message: `Component explanation trimmed to fit max_bytes=${budget} (ancestors=${slicedAncestors.length}/${ancLen}, routes=${slicedRoutes.length}/${routeLen}${testsArr.length > 0 ? `, tests=${(slicedTests ?? []).length}/${testsArr.length}` : ''}). Increase max_bytes for full lists.`,
          },
        ],
      };
      const candidate = buildEnvelopeResponse(trimmedEnv, format, renderText);
      if (measureTransport(candidate) <= budget) {
        return candidate;
      }
    }
  }

  if (typeof rec?.filePath === 'string' && Array.isArray(rec.outline)) {
    const outlineArr = rec.outline as unknown[];
    const trimVariants: Array<{
      keepBoundaries: boolean;
      keepImports: boolean;
      keepExports: boolean;
      outlineCap: number;
    }> = [
      { keepBoundaries: false, keepImports: true, keepExports: true, outlineCap: outlineArr.length },
      { keepBoundaries: false, keepImports: false, keepExports: true, outlineCap: outlineArr.length },
      { keepBoundaries: false, keepImports: false, keepExports: false, outlineCap: outlineArr.length },
      { keepBoundaries: false, keepImports: false, keepExports: false, outlineCap: Math.min(outlineArr.length, 40) },
      { keepBoundaries: false, keepImports: false, keepExports: false, outlineCap: Math.min(outlineArr.length, 20) },
      { keepBoundaries: false, keepImports: false, keepExports: false, outlineCap: Math.min(outlineArr.length, 10) },
    ];
    for (const v of trimVariants) {
      const dropped: string[] = [];
      const nextData: Record<string, unknown> = { ...rec };
      if (!v.keepBoundaries && 'boundaries' in nextData) {
        delete nextData.boundaries;
        dropped.push('boundaries');
      }
      if (!v.keepImports && 'imports' in nextData) {
        delete nextData.imports;
        dropped.push('imports');
      }
      if (!v.keepExports && 'exports' in nextData) {
        delete nextData.exports;
        dropped.push('exports');
      }
      const trimmedOutline = outlineArr.slice(0, v.outlineCap);
      if (v.outlineCap < outlineArr.length) {
        nextData.outline = trimmedOutline;
      }
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        data: nextData as T,
        diagnostics: [
          ...(env.diagnostics ?? []),
          {
            code: 'BUDGET_AUTO_TRIMMED',
            message: `File inspection auto-trimmed to fit max_bytes=${budget}${dropped.length > 0 ? ` (dropped: ${dropped.join(', ')})` : ''}${v.outlineCap < outlineArr.length ? ` (outline=${trimmedOutline.length}/${outlineArr.length})` : ''}. Increase max_bytes or pass sections for full output.`,
          },
        ],
      };
      const candidate = buildEnvelopeResponse(trimmedEnv, format, renderText);
      if (measureTransport(candidate) <= budget) {
        return candidate;
      }
    }
  }

  if (env.omissions.length > 0) {
    for (const omCap of [10, 5, 2, 0]) {
      if (omCap >= env.omissions.length) continue;
      const trimmedEnv: QueryEnvelope<T> = {
        ...env,
        omissions: env.omissions.slice(0, omCap),
        diagnostics: [
          ...(env.diagnostics ?? []),
          {
            code: 'BUDGET_OMISSIONS_TRIMMED',
            message: `Omissions trimmed to ${omCap} of ${env.omissions.length} to fit max_bytes=${budget}. Increase max_bytes for full omissions.`,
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
