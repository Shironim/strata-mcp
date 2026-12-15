import {
  inspectFile,
  mapWorkspace,
  queryGraph,
  readSlice,
  searchCode,
  WorkspaceRootRequiredError,
  type CodeSearchKind,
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

function resolveRoot(args: Record<string, unknown>): string {
  const explicit = typeof args.root === 'string' && args.root.trim() ? args.root.trim() : undefined;
  const known = explicit ?? getLastKnownProjectRoot();
  if (!known) {
    const cwd = process.cwd();
    if (isBroadOrHomeDirectory(cwd)) {
      throw new WorkspaceRootRequiredError(
        `Refused to auto-scan broad directory "${cwd}" because no explicit "root" argument or MCP client workspace root was provided. Pass { root: "<active-workspace-root>" }.`
      );
    }
    return cwd;
  }
  if (!explicit && isBroadOrHomeDirectory(known)) {
    throw new WorkspaceRootRequiredError(
      `Refused to auto-scan broad directory "${known}" because no explicit "root" argument or MCP client workspace root was provided. Pass { root: "<active-workspace-root>" }.`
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
  hasUiResource = false
): { maxBytes?: number; includeStructured: boolean } {
  const maxBytes = typeof args.max_bytes === 'number' ? args.max_bytes : undefined;
  const includeStructured = Boolean(args.include_structured) || hasUiResource;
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
    const budgetOpts = resolveBudgetOptions(args, format, true);
    if (view === 'health' && budgetOpts.maxBytes === undefined) {
      budgetOpts.maxBytes = DEFAULT_HEALTH_BUDGET_BYTES;
    }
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
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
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
    };
    return { ...response, telemetry };
  } catch (err) {
    return formatToolError(err);
  }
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

    const env = await queryGraph({
      workspaceRoot,
      query: mappedQuery,
      target: {
        symbolId: typeof rawTarget.symbol_id === 'string' ? rawTarget.symbol_id : undefined,
        file: typeof rawTarget.file === 'string' ? rawTarget.file : undefined,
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
    const response = fitEnvelopeResponseToBudget(
      env,
      format,
      formatGraphQueryText,
      resolveBudgetOptions(args, format, false)
    );
    return {
      ...response,
      ...(env.data.items ? { telemetry: { itemsFound: env.data.items.length } } : {}),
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
      path: typeof args.path === 'string' ? args.path : undefined,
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
      telemetry: { itemsFound: env.data.matches.length },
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
};

export const V2_TOOLS: McpToolDefinition[] = V2_TOOL_CATALOG.map((spec) => ({
  ...spec,
  handler: HANDLER_MAP[spec.name],
}));

export function findV2Tool(name: string): McpToolDefinition | undefined {
  return V2_TOOLS.find((tool) => tool.name === name);
}
