import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import {
  createQueryEnvelope,
  explainComponent,
  getChangeImpact,
  getUntestedComponents,
  getWakeUp,
  inspectFile,
  mapWorkspace,
  queryDecisions,
  queryGraph,
  readSlice,
  rememberDecision,
  searchCode,
  WorkspaceRootRequiredError,
  type CodeSearchKind,
  type DecisionRecord,
  type GraphDirection,
  type GraphGroupBy,
  type GraphQueryKind,
  type HealthCategory,
  type HealthSnapshotAction,
  type InspectSection,
  type SourceBlockKind,
  type WorkspaceMapSortBy,
  type WorkspaceMapView,
} from '../../engine/v2';
import {
  getLastKnownProjectRoot,
  isBroadOrHomeDirectory,
} from '../../engine/path-resolver';
import type { McpToolDefinition, ToolCallResponse, ToolTelemetryHint } from '../types';
import { V2_TOOL_CATALOG, type StrataToolName } from './catalog';
import {
  fitEnvelopeResponseToBudget,
  formatCodeSearchText,
  formatFileInspectionText,
  formatGraphQueryText,
  formatSourceSliceText,
  formatToolError,
  formatWorkspaceMapText,
} from './formatter';
import { appendEnvelopeFooter } from './formatters/budget';
import { enrichStructuredResponse } from './output-contract';
import { buildTaskPlan } from './planner';

function resolveRoot(args: Record<string, unknown>): string {
  const explicit = typeof args.workspace_path === 'string' && args.workspace_path.trim() ? args.workspace_path.trim() : undefined;
  const known = explicit ?? getLastKnownProjectRoot();
  if (!known) {
    const cwd = process.cwd();
    if (isBroadOrHomeDirectory(cwd)) {
      throw new WorkspaceRootRequiredError(
        `Refused to auto-scan broad directory "${cwd}" because no explicit "workspace_path" argument or MCP client workspace root was provided. Pass { workspace_path: "<active-workspace-root>" }.`
      );
    }
    return cwd;
  }
  if (!explicit && isBroadOrHomeDirectory(known)) {
    throw new WorkspaceRootRequiredError(
      `Refused to auto-scan broad directory "${known}" because no explicit "workspace_path" argument or MCP client workspace root was provided. Pass { workspace_path: "<active-workspace-root>" }.`
    );
  }
  return known;
}

function resolveFormat(args: Record<string, unknown>): 'text' | 'json' {
  return args.format === 'json' ? 'json' : 'text';
}

function resolveExpectedRevision(args: Record<string, unknown>): string | undefined {
  return typeof args.expected_revision === 'string' && args.expected_revision.trim()
    ? args.expected_revision.trim()
    : undefined;
}

function resolveBudgetOptions(
  args: Record<string, unknown>,
  _format: 'text' | 'json',
  hasUiResource = false,
  defaultMaxBytes = 16384
): { maxBytes?: number; includeStructured: boolean } {
  const includeStructured = Boolean(args.include_structured) || hasUiResource;
  // Reserve headroom for verdict + nextSteps metadata added by enrichStructuredResponse.
  const rawMax = typeof args.max_bytes === 'number' ? args.max_bytes : defaultMaxBytes;
  const maxBytes = includeStructured
    ? Math.max(512, rawMax - 384)
    : typeof args.max_bytes === 'number'
      ? args.max_bytes
      : defaultMaxBytes !== 16384
        ? defaultMaxBytes
        : undefined;
  return { maxBytes, includeStructured };
}

const QUERY_KIND_MAP: Record<string, GraphQueryKind> = {
  definition: 'definition',
  references: 'references',
  call_hierarchy: 'callHierarchy',
  callHierarchy: 'callHierarchy',
  component_tree: 'componentTree',
  componentTree: 'componentTree',
  state_flow: 'stateFlow',
  stateFlow: 'stateFlow',
  impact: 'impact',
};

const SEARCH_KIND_MAP: Record<string, CodeSearchKind> = {
  symbol: 'symbol',
  component_usage: 'componentUsage',
  componentUsage: 'componentUsage',
  prop_usage: 'propUsage',
  propUsage: 'propUsage',
  text: 'text',
};

const SORT_BY_MAP: Record<string, WorkspaceMapSortBy> = {
  path: 'path',
  lines: 'lines',
  template_lines: 'templateLines',
  templateLines: 'templateLines',
  fan_out: 'fanOut',
  fanOut: 'fanOut',
};

const DEFAULT_HEALTH_BUDGET_BYTES = 32 * 1024;

/**
 * Resolves the effective response byte budget for a tool call so transport-level
 * enforcement in mcp.ts matches handler-level budget pagination.
 */
export function resolveEffectiveToolMaxBytes(
  toolName: string,
  args: Record<string, unknown>
): number | undefined {
  if (typeof args.max_bytes === 'number') {
    return args.max_bytes;
  }
  if (toolName === 'map_workspace' && args.view === 'health') {
    return DEFAULT_HEALTH_BUDGET_BYTES;
  }
  return undefined;
}

async function handleMapWorkspace(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const view = (args.view as WorkspaceMapView | undefined) ?? 'overview';
    const rawSortBy = typeof args.sort_by === 'string' ? args.sort_by : undefined;
    const mappedSortBy = rawSortBy ? (SORT_BY_MAP[rawSortBy] ?? (rawSortBy as WorkspaceMapSortBy)) : undefined;
    const excludeGlob =
      typeof args.exclude_glob === 'string'
        ? args.exclude_glob
        : Array.isArray(args.exclude_glob)
          ? (args.exclude_glob.filter((v): v is string => typeof v === 'string'))
          : undefined;
    const env = await mapWorkspace({
      workspaceRoot,
      view,
      packageKey: typeof args.package === 'string' ? args.package : undefined,
      pathPrefix: typeof args.path_prefix === 'string' ? args.path_prefix : undefined,
      sortBy: mappedSortBy,
      excludeGlob,
      categories: Array.isArray(args.categories)
        ? (args.categories.filter((v): v is HealthCategory => typeof v === 'string'))
        : undefined,
      forceSync: typeof args.force_sync === 'boolean' ? args.force_sync : undefined,
      snapshot: typeof args.snapshot === 'string' ? (args.snapshot as HealthSnapshotAction) : undefined,
      snapshotLabel: typeof args.snapshot_label === 'string' ? args.snapshot_label : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
      expectedRevision: resolveExpectedRevision(args),
    });
    const budgetOpts = resolveBudgetOptions(
      args,
      format,
      true,
      view === 'health' ? DEFAULT_HEALTH_BUDGET_BYTES : 16384
    );
    const itemsFound =
      env.data.packages?.length ??
      env.data.routes?.length ??
      env.data.files?.length ??
      env.data.flows?.length;
    const response = fitEnvelopeResponseToBudget(env, format, formatWorkspaceMapText, budgetOpts);
    return itemsFound !== undefined ? { ...response, telemetry: { itemsFound } } : response;
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleInspectFile(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const rawPath = typeof args.file_path === 'string' ? args.file_path.trim() : '';
    const env = await inspectFile({
      workspaceRoot,
      path: rawPath,
      sections: Array.isArray(args.sections) ? (args.sections as InspectSection[]) : undefined,
      resolveTypes: typeof args.resolve_types === 'boolean' ? args.resolve_types : true,
      expectedRevision: resolveExpectedRevision(args),
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      formatFileInspectionText,
      resolveBudgetOptions(args, format, false)
    );
    const telemetry: ToolTelemetryHint = {
      ...(env.data.outline ? { itemsFound: env.data.outline.length } : {}),
      ...(env.data.filePath ? { sourcePath: env.data.filePath } : {}),
      ...(typeof env.data.sourceBytes === 'number' ? { sourceBytes: env.data.sourceBytes } : {}),
    };
    return { ...response, telemetry };
  } catch (err) {
    return formatToolError(err);
  }
}

function applyFieldSelection<T extends Record<string, unknown>>(
  items: T[],
  includeFields?: string[],
  excludeFields?: string[]
): T[] {
  const inc = includeFields && includeFields.length > 0 ? new Set(includeFields) : null;
  const exc = excludeFields && excludeFields.length > 0 ? new Set(excludeFields) : null;
  if (!inc && !exc) return items;
  return items.map((item) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(item)) {
      if (inc && !inc.has(k)) continue;
      if (exc && exc.has(k)) continue;
      out[k] = v;
    }
    return out as T;
  });
}

async function handleQueryGraph(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const rawQuery = String(args.query ?? '');
    const mappedQuery = QUERY_KIND_MAP[rawQuery] ?? (rawQuery as GraphQueryKind);
    const rawTarget = (args.target && typeof args.target === 'object' ? args.target : {}) as Record<string, unknown>;
    const rawScope = (args.scope && typeof args.scope === 'object' ? args.scope : undefined) as
      | Record<string, unknown>
      | undefined;
    const summaryOnly = args.summary_only === true;
    const includeFields = Array.isArray(args.include_fields)
      ? args.include_fields.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined;
    const excludeFields = Array.isArray(args.exclude_fields)
      ? args.exclude_fields.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined;

    const env = await queryGraph({
      workspaceRoot,
      query: mappedQuery,
      target: {
        symbolId: typeof rawTarget.symbol_id === 'string' ? rawTarget.symbol_id : undefined,
        file: typeof rawTarget.file_path === 'string' ? rawTarget.file_path : undefined,
        symbol: typeof rawTarget.symbol === 'string' ? rawTarget.symbol : undefined,
        member: typeof rawTarget.member === 'string' ? rawTarget.member : undefined,
        line: typeof rawTarget.line === 'number' ? rawTarget.line : undefined,
        column: typeof rawTarget.column === 'number' ? rawTarget.column : undefined,
      },
      direction: (args.direction as GraphDirection | undefined) ?? undefined,
      scope: rawScope
        ? {
            packages: Array.isArray(rawScope.packages) ? (rawScope.packages as string[]) : undefined,
            maxDepth: typeof rawScope.max_depth === 'number' ? rawScope.max_depth : undefined,
            internalOnly:
              typeof rawScope.internal_only === 'boolean' ? rawScope.internal_only : undefined,
            excludePaths: Array.isArray(rawScope.exclude_paths)
              ? (rawScope.exclude_paths.filter((v): v is string => typeof v === 'string'))
              : undefined,
          }
        : undefined,
      groupBy: typeof args.group_by === 'string' ? (args.group_by as GraphGroupBy) : undefined,
      excludeGenerated:
        typeof args.exclude_generated === 'boolean' ? args.exclude_generated : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
      expectedRevision: resolveExpectedRevision(args),
    });

    const originalCount = env.data.items?.length ?? (env.data.tree ? 1 : 0);
    let shapedEnv = env;
    if (summaryOnly) {
      const collapsedOmissions = env.omissions.length;
      shapedEnv = {
        ...env,
        data: {
          ...env.data,
          ...(Array.isArray(env.data.items) ? { items: [] } : {}),
          ...(env.data.tree && typeof env.data.tree === 'object'
            ? { tree: { ...env.data.tree, children: [] } }
            : {}),
          summary: {
            query: mappedQuery,
            total: env.pagination?.total ?? originalCount,
            returned: 0,
            omissions: collapsedOmissions,
            diagnostics: env.diagnostics.length,
          },
        } as typeof env.data,
        omissions: [],
        diagnostics:
          collapsedOmissions > 0
            ? [
                ...env.diagnostics,
                {
                  code: 'OMISSIONS_SUMMARIZED',
                  message: `${collapsedOmissions} omission(s) collapsed in summary_only mode; re-run without summary_only to inspect omission details.`,
                },
              ]
            : env.diagnostics,
      };
    } else if ((includeFields?.length || excludeFields?.length) && Array.isArray(env.data.items)) {
      shapedEnv = {
        ...env,
        data: {
          ...env.data,
          items: applyFieldSelection(
            env.data.items as unknown as Array<Record<string, unknown>>,
            includeFields,
            excludeFields
          ) as unknown as typeof env.data.items,
        },
      };
    }

    const response = fitEnvelopeResponseToBudget(
      shapedEnv,
      format,
      summaryOnly
        ? (summaryEnv) => {
            const total = summaryEnv.pagination?.total ?? originalCount;
            const summaryOmissions =
              (summaryEnv.data as { summary?: { omissions?: number } }).summary?.omissions ??
              summaryEnv.omissions.length;
            const lines = [
              `SUMMARY: query=${mappedQuery} total=${total} omissions=${summaryOmissions} diagnostics=${summaryEnv.diagnostics.length}`,
            ];
            const decisions = (summaryEnv.data as { decisions?: DecisionRecord[] }).decisions;
            if (decisions && decisions.length > 0) {
              lines.push(`DECISIONS (${decisions.length}):`);
              for (const d of decisions) {
                const tags = d.tags.length > 0 ? ` [${d.tags.join(', ')}]` : '';
                lines.push(`- #${d.id} ${d.decision} — ${d.reason}${tags}`);
              }
            }
            appendEnvelopeFooter(lines, summaryEnv);
            return lines.join('\n');
          }
        : formatGraphQueryText,
      resolveBudgetOptions(args, format, false)
    );
    return {
      ...response,
      ...(response.structuredContent ? { structuredContent: { ...response.structuredContent, queryKind: mappedQuery } } : {}),
      ...(env.data.items ? { telemetry: { itemsFound: originalCount } } : {}),
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleReadSlice(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const lines =
      Array.isArray(args.lines) && args.lines.length === 2
        ? ([Number(args.lines[0]), Number(args.lines[1])] as [number, number])
        : undefined;
    const env = await readSlice({
      workspaceRoot,
      sourceRef: typeof args.source_ref === 'string' ? args.source_ref : undefined,
      symbolId: typeof args.symbol_id === 'string' ? args.symbol_id : undefined,
      path: typeof args.file_path === 'string' ? args.file_path : undefined,
      symbol: typeof args.symbol === 'string' ? args.symbol : undefined,
      block: typeof args.block === 'string' ? (args.block as SourceBlockKind) : undefined,
      lines,
      contextLines: typeof args.context_lines === 'number' ? args.context_lines : undefined,
      maxLines: typeof args.max_lines === 'number' ? args.max_lines : undefined,
      expectedRevision: resolveExpectedRevision(args),
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      formatSourceSliceText,
      resolveBudgetOptions(args, format, false)
    );
    return {
      ...response,
      telemetry: {
        itemsFound: typeof env.data.content === 'string' ? 1 : undefined,
        sourcePath: env.data.filePath,
        ...(typeof env.data.sourceBytes === 'number' ? { sourceBytes: env.data.sourceBytes } : {}),
      },
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleSearchCode(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const rawKind = typeof args.kind === 'string' ? args.kind : 'symbol';
    const mappedKind = SEARCH_KIND_MAP[rawKind] ?? (rawKind as CodeSearchKind);
    const env = await searchCode({
      workspaceRoot,
      query: String(args.query ?? ''),
      kind: mappedKind,
      symbolKinds: Array.isArray(args.symbol_kinds) ? (args.symbol_kinds as string[]) : undefined,
      packageKey: typeof args.package === 'string' ? args.package : undefined,
      pathPrefix: typeof args.path_prefix === 'string' ? args.path_prefix : undefined,
      caseSensitive: typeof args.case_sensitive === 'boolean' ? args.case_sensitive : undefined,
      regex: typeof args.regex === 'boolean' ? args.regex : undefined,
      aggregateOnly: typeof args.aggregate_only === 'boolean' ? args.aggregate_only : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
      expectedRevision: resolveExpectedRevision(args),
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      formatCodeSearchText,
      resolveBudgetOptions(args, format, false)
    );
    return {
      ...response,
      telemetry: {
        itemsFound: env.data.summary ? env.data.summary.totalHits : env.data.matches.length,
      },
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handlePlanTask(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const format = resolveFormat(args);
    const root = typeof args.workspace_path === 'string' && args.workspace_path.trim() ? resolveRoot(args) : undefined;
    const rawTarget = (args.target && typeof args.target === 'object' ? args.target : undefined) as
      | Record<string, unknown>
      | undefined;
    const plan = buildTaskPlan({
      root,
      intent: String(args.intent ?? ''),
      target: rawTarget
        ? {
            file: typeof rawTarget.file_path === 'string' ? rawTarget.file_path : undefined,
            symbol: typeof rawTarget.symbol === 'string' ? rawTarget.symbol : undefined,
            symbol_id: typeof rawTarget.symbol_id === 'string' ? rawTarget.symbol_id : undefined,
            member: typeof rawTarget.member === 'string' ? rawTarget.member : undefined,
          }
        : undefined,
    });
    if (root) {
      const dbPath = join(root, '.strata', 'graph.db');
      if (existsSync(dbPath)) {
        try {
          const roDb = new Database(dbPath, { readonly: true });
          const row = roDb.query('SELECT COUNT(*) AS count FROM files').get() as { count?: number } | null;
          roDb.close();
          if ((row?.count ?? 0) === 0) {
            plan.warnings.push(
              'No supported frontend files (.vue, .tsx, .jsx, .svelte, .astro, .ts, .js) were indexed. Consider using septum or read_slice directly.'
            );
          }
        } catch {
          // Non-fatal: keep plan output when index cannot be read.
        }
      }
    }
    const env = createQueryEnvelope({
      scope: root ?? 'workspace',
      verification: 'graph',
      data: plan,
      omissions: [],
      diagnostics: [],
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      (e) => {
        const lines = [
          `PLAN (${e.data.intentCategory}, ~${e.data.estimated_token_budget} tokens):`,
          ...e.data.recommended_tools.map(
            (step, idx) => `${idx + 1}. ${step.tool}(${JSON.stringify(step.args)}) — ${step.rationale}`
          ),
        ];
        if (e.data.warnings.length > 0) {
          lines.push(`WARNINGS: ${e.data.warnings.join('; ')}`);
        }
        return lines.join('\n');
      },
      resolveBudgetOptions(args, format, true)
    );
    return {
      ...response,
      ...(response.structuredContent
        ? { structuredContent: { ...response.structuredContent, nextSteps: plan.nextSteps } }
        : {}),
      telemetry: { itemsFound: plan.recommended_tools.length },
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleGetChangeImpact(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const rawTarget = (args.target && typeof args.target === 'object' ? args.target : {}) as Record<string, unknown>;
    const env = await getChangeImpact({
      workspaceRoot,
      target: {
        symbolId:
          typeof rawTarget.symbol_id === 'string'
            ? rawTarget.symbol_id
            : typeof args.symbol_id === 'string'
              ? args.symbol_id
              : undefined,
        file:
          typeof rawTarget.file_path === 'string'
            ? rawTarget.file_path
            : typeof args.file_path === 'string'
              ? args.file_path
              : typeof args.file_path === 'string'
                ? args.file_path
                : undefined,
        symbol:
          typeof rawTarget.symbol === 'string'
            ? rawTarget.symbol
            : typeof args.symbol === 'string'
              ? args.symbol
              : undefined,
        member:
          typeof rawTarget.member === 'string'
            ? rawTarget.member
            : typeof args.member === 'string'
              ? args.member
              : undefined,
      },
      maxDepth: typeof args.max_depth === 'number' ? args.max_depth : undefined,
      expectedRevision: resolveExpectedRevision(args),
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      (e) => {
        const d = e.data;
        const lines = [
          `CHANGE IMPACT: verdict=${d.verdict} risk=${d.risk.level} (${d.risk.score}) sites=${d.affected.totalSites} routes=${d.affected.routes.length} state=${d.affected.stateConsumers.length} tests=${d.affected.tests.length} decisions=${d.decisions.length}`,
        ];
        if (d.risk.factors.length > 0) {
          lines.push(`FACTORS: ${d.risk.factors.join('; ')}`);
        }
        for (const c of d.affected.components.slice(0, 20)) {
          lines.push(`- ${c.filePath}:${c.line}${c.symbolName ? ` [${c.symbolName}]` : ''}${c.reason ? ` — ${c.reason}` : ''}`);
        }
        for (const t of d.affected.tests) {
          lines.push(`TEST [${t.status}]: ${t.testRelPath}`);
        }
        for (const dec of d.decisions) {
          lines.push(`DECISION #${dec.id}: ${dec.decision} (${dec.reason})`);
        }
        appendEnvelopeFooter(lines, e);
        return lines.join('\n');
      },
      resolveBudgetOptions(args, format, true)
    );
    return {
      ...response,
      ...(response.structuredContent
        ? { structuredContent: { ...response.structuredContent, verdict: env.data.verdict } }
        : {}),
      telemetry: { itemsFound: env.data.affected.totalSites },
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleRememberDecision(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const env = rememberDecision({
      workspaceRoot,
      symbolId: typeof args.symbol_id === 'string' ? args.symbol_id : undefined,
      file: typeof args.file_path === 'string' ? args.file_path : undefined,
      symbol: typeof args.symbol === 'string' ? args.symbol : undefined,
      decision: String(args.decision ?? ''),
      reason: String(args.reason ?? ''),
      tags: Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === 'string') : undefined,
      invalidatePrevious: args.invalidate_previous === true,
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      (e) => `STORED DECISION #${e.data.stored.id} [${e.data.stored.targetKey}]: ${e.data.stored.decision}`,
      resolveBudgetOptions(args, format, true)
    );
    return { ...response, telemetry: { itemsFound: 1 } };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleQueryDecisions(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const env = queryDecisions({
      workspaceRoot,
      symbolId: typeof args.symbol_id === 'string' ? args.symbol_id : undefined,
      file: typeof args.file_path === 'string' ? args.file_path : undefined,
      symbol: typeof args.symbol === 'string' ? args.symbol : undefined,
      tag: typeof args.tag === 'string' ? args.tag : undefined,
      asOf: typeof args.as_of === 'string' ? args.as_of : undefined,
      includeInvalidated: args.include_invalidated === true,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      (e) => {
        if (e.data.decisions.length === 0) return 'DECISIONS: 0 matching decision(s).';
        return [
          `DECISIONS (${e.data.total}):`,
          ...e.data.decisions.map(
            (d) => `- #${d.id} [${d.targetKey}] ${d.decision} — ${d.reason}${d.invalidatedAt ? ` (invalidated ${d.invalidatedAt})` : ''}`
          ),
        ].join('\n');
      },
      resolveBudgetOptions(args, format, true)
    );
    return { ...response, telemetry: { itemsFound: env.data.total } };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleExplainComponent(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const env = await explainComponent({
      workspaceRoot,
      path: String(args.file_path ?? ''),
      resolveTypes: typeof args.resolve_types === 'boolean' ? args.resolve_types : true,
      expectedRevision: resolveExpectedRevision(args),
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      (e) => {
        const d = e.data;
        const lines = [
          `COMPONENT: ${d.filePath} [${d.framework}] package=${d.packageKey} risk=${d.risk.level} dependents=${d.usage.directDependents} tests=${d.tests.length} decisions=${d.decisions.length}`,
          `CONTRACT: props=${d.contract.props.length} emits=${d.contract.emits.length} models=${d.contract.models.length} slots=${d.contract.slots.length} renders=${d.contract.renderedComponents.length}`,
        ];
        if (d.risk.factors.length > 0) {
          lines.push(`RISK FACTORS: ${d.risk.factors.join('; ')}`);
        }
        if (d.contract.props.length > 0) {
          lines.push(
            `PROPS: ${d.contract.props.map((p) => `${p.name}${p.required ? '' : '?'}: ${p.type}`).join(', ')}`
          );
        }
        if (d.contract.emits.length > 0) {
          lines.push(`EMITS: ${d.contract.emits.join(', ')}`);
        }
        if (d.contract.models.length > 0) {
          lines.push(
            `MODELS: ${d.contract.models.map((m) => `${m.name}${m.required ? '' : '?'}${m.type ? `: ${m.type}` : ''}`).join(', ')}`
          );
        }
        if (d.contract.slots.length > 0) {
          lines.push(`SLOTS: ${d.contract.slots.join(', ')}`);
        }
        if (d.contract.renderedComponents.length > 0) {
          lines.push(`RENDERS: ${d.contract.renderedComponents.join(', ')}`);
        }
        if (d.usage.ancestors.length > 0) {
          lines.push(
            `DEPENDENTS: ${d.usage.ancestors.map((a) => `${a.componentName} (${a.filePath})${a.isPage ? ' [page]' : ''}`).join(', ')}`
          );
        }
        if (d.usage.routes.length > 0) {
          lines.push(`ROUTES: ${d.usage.routes.map((r) => r.path).join(', ')}`);
        }
        if (d.usage.stateDependencies.length > 0) {
          lines.push(`STATE: ${d.usage.stateDependencies.map((s) => s.symbolName).join(', ')}`);
        }
        for (const t of d.tests) {
          lines.push(`TEST [${t.status}]: ${t.testRelPath}`);
        }
        for (const dec of d.decisions) {
          lines.push(`DECISION #${dec.id}: ${dec.decision} (${dec.reason})`);
        }
        appendEnvelopeFooter(lines, e);
        return lines.join('\n');
      },
      resolveBudgetOptions(args, format, true)
    );
    return {
      ...response,
      telemetry: { itemsFound: env.data.usage.directDependents },
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleGetWakeUp(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const env = await getWakeUp({
      workspaceRoot,
      maxDecisions: typeof args.max_decisions === 'number' ? args.max_decisions : undefined,
      maxRoutes: typeof args.max_routes === 'number' ? args.max_routes : undefined,
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      (e) => {
        const d = e.data;
        const lines = [
          `WAKE UP: ${d.workspaceRoot} | frameworks=${d.frameworks.join(', ') || 'none'} | packages=${d.totals.packages} files=${d.totals.files} routes=${d.totals.routes} decisions=${d.activeDecisions.length}`,
        ];
        if (d.topRoutes.length > 0) {
          lines.push(`TOP ROUTES: ${d.topRoutes.map((r) => `${r.path} (${r.filePath})`).join(', ')}`);
        }
        for (const dec of d.activeDecisions) {
          lines.push(`DECISION #${dec.id} [${dec.targetKey}]: ${dec.decision}`);
        }
        if (d.warnings.length > 0) {
          lines.push(`WARNINGS: ${d.warnings.join('; ')}`);
        }
        if (
          d.totals.files === 0 &&
          !d.warnings.some((w) => w.includes('No supported frontend files'))
        ) {
          lines.push(
            'WARNINGS: No supported frontend files (.vue, .tsx, .jsx, .svelte, .astro, .ts, .js) were indexed.'
          );
        }
        appendEnvelopeFooter(lines, e);
        return lines.join('\n');
      },
      resolveBudgetOptions(args, format, true)
    );
    return {
      ...response,
      telemetry: { itemsFound: env.data.totals.packages },
    };
  } catch (err) {
    return formatToolError(err);
  }
}

async function handleGetUntestedComponents(args: Record<string, unknown>): Promise<ToolCallResponse> {
  try {
    const workspaceRoot = resolveRoot(args);
    const format = resolveFormat(args);
    const env = await getUntestedComponents({
      workspaceRoot,
      packageKey: typeof args.package === 'string' ? args.package : undefined,
      targetFile: typeof args.file_path === 'string' ? args.file_path : undefined,
      includeCovered: args.include_covered === true,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
      expectedRevision: resolveExpectedRevision(args),
    });
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      (e) => {
        const d = e.data;
        const lines = [
          `TEST COVERAGE: total=${d.summary.totalComponents} covered=${d.summary.coveredCount} weak=${d.summary.weakCount} untested=${d.summary.untestedCount}`,
        ];
        if (d.summary.totalComponents === 0) {
          lines.push(
            'WARNING: No supported frontend components were indexed (0 components analyzed).'
          );
        }
        for (const item of d.items) {
          const testSummary = item.tests.length > 0
            ? ` (${item.tests.map((t) => `${t.testRelPath}:${t.status}`).join(', ')})`
            : '';
          lines.push(`- [${item.status}] ${item.relPath} [${item.framework}]${testSummary}`);
        }
        appendEnvelopeFooter(lines, e);
        return lines.join('\n');
      },
      resolveBudgetOptions(args, format, true)
    );
    return {
      ...response,
      telemetry: { itemsFound: env.data.items.length },
    };
  } catch (err) {
    return formatToolError(err);
  }
}

const HANDLER_MAP: Record<StrataToolName, (args: Record<string, unknown>) => Promise<ToolCallResponse>> = {
  map_workspace: handleMapWorkspace,
  inspect_file: handleInspectFile,
  query_graph: handleQueryGraph,
  read_slice: handleReadSlice,
  search_code: handleSearchCode,
  plan_task: handlePlanTask,
  get_change_impact: handleGetChangeImpact,
  remember_decision: handleRememberDecision,
  query_decisions: handleQueryDecisions,
  explain_component: handleExplainComponent,
  get_wake_up: handleGetWakeUp,
  get_untested_components: handleGetUntestedComponents,
};

export const V2_TOOLS: McpToolDefinition[] = V2_TOOL_CATALOG.map((spec) => ({
  ...spec,
  handler: async (args: Record<string, unknown>) =>
    enrichStructuredResponse(spec.name, args, await HANDLER_MAP[spec.name](args)),
}));

export function findV2Tool(name: string): McpToolDefinition | undefined {
  return V2_TOOLS.find((tool) => tool.name === name);
}
