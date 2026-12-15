import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export type StrataToolName =
  | 'map_workspace'
  | 'inspect_file'
  | 'query_graph'
  | 'read_slice'
  | 'search_code';

export type StrataToolSpec = Tool & {
  name: StrataToolName;
  description: string;
  _meta?: Record<string, unknown>;
};

export const STRATA_EXPLORER_UI_URI = 'ui://strata/explorer.html';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MAX_BYTES_PROPERTY = {
  type: 'integer',
  minimum: 512,
  description:
    'Optional maximum UTF-8 response byte budget (defaults to 16384; 32768 for map_workspace view="health"). Increase when retrying after BUDGET_RESPONSE_TOO_LARGE.',
} as const;

const EXPECTED_REVISION_PROPERTY = {
  type: 'string',
  description:
    'Optional workspaceRevision snapshot token from a prior call; rejects with STALE_REVISION if the workspace index changed.',
} as const;

const SHARED_RUNTIME_PROPERTIES = {
  session_id: {
    type: 'string',
    description: 'Optional logical session ID to remember and reuse the resolved workspace root.',
  },
  trace_id: {
    type: 'string',
    description: 'Optional correlation trace ID recorded in local telemetry logs.',
  },
  include_structured: {
    type: 'boolean',
    description: 'When true, also attaches structuredContent alongside compact text output.',
  },
} as const;

export const V2_TOOL_CATALOG: readonly StrataToolSpec[] = [
  {
    name: 'map_workspace',
    description:
      'Start here to orient in a frontend workspace or monorepo without reading file bodies. Supports 6 views: overview, packages, routes, files, flows (outbound HTTP/Inertia), and health (8 architectural signals + snapshots), and opens Strata Explorer UI when supported.',
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: {
      ui: {
        resourceUri: STRATA_EXPLORER_UI_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Strata Explorer' },
          { type: 'global', title: 'Strata' },
        ],
      },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        root: {
          type: 'string',
          description: 'Workspace root directory (optional if already established in session).',
        },
        view: {
          type: 'string',
          enum: ['overview', 'packages', 'routes', 'files', 'flows', 'health'],
          default: 'overview',
          description:
            'View to return: "overview" (packages + totals), "packages" (monorepo topology), "routes" (pages & API routes), "files" (file list), "flows" (workspace outbound HTTP calls matched to backend API routes), or "health" (unused components, orphan files, coupling hotspots, circular dependencies, extraction/duplicate candidates, state coupling).',
        },
        package: {
          type: 'string',
          description: 'Filter to a single monorepo package key (e.g. "apps/web", "packages/ui"). Supported across all views including "flows" and "health".',
        },
        path_prefix: {
          type: 'string',
          description: 'Optional relative directory prefix filter for view="files", view="flows", or view="health".',
        },
        sort_by: {
          type: 'string',
          enum: ['path', 'lines', 'template_lines', 'fan_out'],
          description:
            'Sort order for view="files" (default: "path") or extraction candidates in view="health" (default: "score"). Use "lines" or "template_lines" to surface monolithic SFCs immediately.',
        },
        exclude_glob: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
          description:
            'Optional glob pattern(s) to exclude relative paths in view="files", view="flows", or view="health" (e.g. "app/components/ui/**" or ["**/ui/**", "**/*.test.ts"]).',
        },
        categories: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'unusedComponents',
              'orphanFiles',
              'couplingHotspots',
              'circularDependencies',
              'stateCouplingHotspots',
              'extractionCandidates',
              'duplicateCandidates',
              'templateClones',
              'untypedVueScripts',
              'directStorageAccess',
            ],
          },
          description:
            'Optional category filter for view="health" to compute and return only the specified health sections.',
        },
        force_sync: {
          type: 'boolean',
          default: false,
          description:
            'When true, forces a deterministic full workspace/package re-index before running the query (recommended after large multi-file refactors).',
        },
        snapshot: {
          type: 'string',
          enum: ['save', 'diff', 'clear'],
          description:
            'For view="health": "save" stores a baseline snapshot in SQLite meta, "diff" compares current health against the saved baseline (resolved, improved, regressions), and "clear" removes it.',
        },
        snapshot_label: {
          type: 'string',
          default: 'baseline',
          description: 'Optional snapshot label used with snapshot="save"|"diff"|"clear" (default: "baseline").',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 100,
          description: 'Maximum items returned per page.',
        },
        cursor: {
          type: 'string',
          description: 'Pagination cursor returned by a previous call.',
        },
        format: {
          type: 'string',
          enum: ['text', 'json'],
          default: 'text',
          description: 'Output format (compact text by default).',
        },
        expected_revision: EXPECTED_REVISION_PROPERTY,
        max_bytes: MAX_BYTES_PROPERTY,
        ...SHARED_RUNTIME_PROPERTIES,
      },
    },
  },
  {
    name: 'inspect_file',
    description:
      'Inspect a file or component outline, TypeChecker-resolved props/emits/slots contract, rendered children, outbound HTTP calls (with backendTargetHint), and imports without reading implementation bodies. Returns symbol_id and source_ref handles.',
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Absolute or workspace-relative path to the target file (.vue, .tsx, .jsx, .svelte, .astro, .ts, .js).',
        },
        root: {
          type: 'string',
          description: 'Optional workspace root directory.',
        },
        sections: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['outline', 'template_outline', 'contract', 'boundaries', 'imports'],
          },
          description:
            'Sections to include (default: ["outline", "contract", "boundaries"]). Pass "template_outline" explicitly to include SFC/JSX template structural landmarks.',
        },
        resolve_types: {
          type: 'boolean',
          default: true,
          description: 'Use TypeScript TypeChecker for external prop expansion and 1-hop composable boundary tracing.',
        },
        format: {
          type: 'string',
          enum: ['text', 'json'],
          default: 'text',
          description: 'Output format (compact text by default).',
        },
        expected_revision: EXPECTED_REVISION_PROPERTY,
        max_bytes: MAX_BYTES_PROPERTY,
        ...SHARED_RUNTIME_PROPERTIES,
      },
    },
  },
  {
    name: 'query_graph',
    description:
      'Trace code relationships across files and monorepo packages: definition, references, call_hierarchy, component_tree, state_flow, and refactor impact sites. Check OMISSIONS (e.g. dynamic spreads) for sites requiring manual verification.',
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query', 'target'],
      properties: {
        query: {
          type: 'string',
          enum: [
            'definition',
            'references',
            'call_hierarchy',
            'component_tree',
            'state_flow',
            'impact',
          ],
          description: 'Relationship query to run.',
        },
        target: {
          type: 'object',
          additionalProperties: false,
          description: 'Target symbol, file, member, or source position.',
          properties: {
            symbol_id: { type: 'string', description: 'Stable symbolId handle from inspect_file or search_code.' },
            file: { type: 'string', description: 'Absolute or workspace-relative file path.' },
            symbol: { type: 'string', description: 'Symbol or state identifier name.' },
            member: { type: 'string', description: 'Component prop, event, slot, or object member name.' },
            line: { type: 'integer', minimum: 1, description: '1-based line number.' },
            column: { type: 'integer', minimum: 1, description: '1-based column number.' },
          },
        },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'both'],
          default: 'up',
          description: 'Traversal direction for call_hierarchy or component_tree.',
        },
        scope: {
          type: 'object',
          additionalProperties: false,
          properties: {
            packages: {
              type: 'array',
              items: { type: 'string' },
              description: 'Limit traversal/verification to specific monorepo package keys.',
            },
            max_depth: {
              type: 'integer',
              minimum: 1,
              maximum: 8,
              default: 4,
              description: 'Maximum traversal depth.',
            },
            internal_only: {
              type: 'boolean',
              default: false,
              description:
                'For call_hierarchy (direction="down"): when true, excludes external/library calls without a resolved workspace target file.',
            },
            exclude_paths: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Optional relative path fragments to exclude during component_tree traversal (e.g. ["Layouts/", "components/ui/"]).',
            },
          },
        },
        group_by: {
          type: 'string',
          enum: ['none', 'target'],
          default: 'none',
          description:
            'Optional aggregation mode for call_hierarchy: "target" merges repeated calls to the same target into one item with callCount and lines[].',
        },
        exclude_generated: {
          type: 'boolean',
          default: true,
          description:
            'For references, impact, and component_tree queries: excludes framework-generated files (.nuxt/, .next/, .output/, .svelte-kit/, dist/) from results and emits a summary diagnostic instead (default: true).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 30,
          description: 'Maximum items returned per page.',
        },
        cursor: {
          type: 'string',
          description: 'Pagination cursor returned by a previous call.',
        },
        root: {
          type: 'string',
          description: 'Optional workspace root directory.',
        },
        format: {
          type: 'string',
          enum: ['text', 'json'],
          default: 'text',
          description: 'Output format (compact text by default).',
        },
        expected_revision: EXPECTED_REVISION_PROPERTY,
        max_bytes: MAX_BYTES_PROPERTY,
        ...SHARED_RUNTIME_PROPERTIES,
      },
    },
  },
  {
    name: 'read_slice',
    description:
      'Read a bounded, hash-verified source slice. Prefer source_ref or symbol_id from inspect_file, query_graph, or search_code; or pass path with symbol, block, or lines.',
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source_ref: {
          type: 'string',
          description: 'Hash-verified sourceRef handle from inspect_file, query_graph, or search_code.',
        },
        symbol_id: {
          type: 'string',
          description: 'Stable symbolId handle to read its exact implementation body.',
        },
        path: {
          type: 'string',
          description: 'Absolute or workspace-relative file path (used with symbol, block, or lines).',
        },
        symbol: {
          type: 'string',
          description: 'Symbol name inside path.',
        },
        block: {
          type: 'string',
          enum: ['script', 'scriptSetup', 'template', 'style'],
          description: 'SFC block to read.',
        },
        lines: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          minItems: 2,
          maxItems: 2,
          description: 'Explicit 1-based inclusive [startLine, endLine] range.',
        },
        context_lines: {
          type: 'integer',
          minimum: 0,
          maximum: 20,
          default: 2,
          description: 'Extra surrounding context lines.',
        },
        max_lines: {
          type: 'integer',
          minimum: 1,
          maximum: 400,
          default: 80,
          description: 'Maximum lines returned in one slice.',
        },
        root: {
          type: 'string',
          description: 'Optional workspace root directory.',
        },
        format: {
          type: 'string',
          enum: ['text', 'json'],
          default: 'text',
          description: 'Output format (compact text by default).',
        },
        expected_revision: EXPECTED_REVISION_PROPERTY,
        max_bytes: MAX_BYTES_PROPERTY,
        ...SHARED_RUNTIME_PROPERTIES,
      },
    },
  },
  {
    name: 'search_code',
    description:
      'Search symbols, component template usages, prop/event usages, or literal text across the workspace or a package. Returns symbol_id and source_ref handles for query_graph and read_slice.',
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: 'Symbol name, component name, prop/event name, or literal text to search for.',
        },
        kind: {
          type: 'string',
          enum: ['symbol', 'component_usage', 'prop_usage', 'text'],
          default: 'symbol',
          description:
            'Search mode: "symbol" (declarations), "component_usage" (template renders), "prop_usage" (prop/event bindings), or "text" (literal substring).',
        },
        symbol_kinds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional filter for kind="symbol" (e.g. ["component", "store", "composable", "function"]).',
        },
        package: {
          type: 'string',
          description: 'Filter to a single monorepo package key.',
        },
        path_prefix: {
          type: 'string',
          description: 'Optional relative directory prefix filter.',
        },
        case_sensitive: {
          type: 'boolean',
          default: false,
          description:
            'When true, enforces case-sensitive matching (useful to distinguish PascalCase Vue components like "<Button" from native HTML "<button").',
        },
        regex: {
          type: 'boolean',
          default: false,
          description: 'When true (kind="text" only), interprets query as a JavaScript RegExp pattern.',
        },
        aggregate_only: {
          type: 'boolean',
          default: false,
          description:
            'When true, returns compact per-file hit counts ({ totalHits, totalFiles, topFiles }) instead of raw match lines.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 30,
          description: 'Maximum matches returned per page.',
        },
        cursor: {
          type: 'string',
          description: 'Pagination cursor returned by a previous call.',
        },
        root: {
          type: 'string',
          description: 'Optional workspace root directory.',
        },
        format: {
          type: 'string',
          enum: ['text', 'json'],
          default: 'text',
          description: 'Output format (compact text by default).',
        },
        expected_revision: EXPECTED_REVISION_PROPERTY,
        max_bytes: MAX_BYTES_PROPERTY,
        ...SHARED_RUNTIME_PROPERTIES,
      },
    },
  },
];
