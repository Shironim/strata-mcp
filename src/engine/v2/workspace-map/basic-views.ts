import type { Database } from 'bun:sqlite';
import { relative } from 'node:path';
import { checkAnalysisCancelled } from '../../analysis-context';
import { escapePathForSqlLike } from '../../path-resolver';
import { readSourceFile } from '../../source-file';
import { createQueryEnvelope, paginateItems, type QueryEnvelope } from '../contracts';
import {
  createApiRouteMatcher,
  createCallerEndpointResolver,
  extractHttpMethodFromCall,
  normalizeHttpUrl,
  resolveWrapperHttpFlows,
  type OutboundHttpPayload,
} from '../http-boundaries';
import { normalizeRelPrefix } from '../service-context';
import { formatSourceRef, shortHash, shortHashFromFull } from '../source-ref';
import type {
  FileInventoryItem,
  MapWorkspaceRequest,
  PackageSummaryItem,
  RouteSummaryItem,
  WorkspaceFlowItem,
  WorkspaceMapData,
} from '../workspace-map-service';

export interface BasicViewContext {
  db: Database;
  absRoot: string;
  scope: string;
  effectivePackageKey: string | undefined;
  limit: number;
  request: MapWorkspaceRequest;
  workspaceRevision: string | undefined;
  extraDiagnostics: QueryEnvelope<WorkspaceMapData>['diagnostics'];
  excludeMatcher: ((relPath: string) => boolean) | undefined;
}

export function buildPackagesOverviewView(
  ctx: BasicViewContext,
  view: 'overview' | 'packages'
): QueryEnvelope<WorkspaceMapData> {
  const { db, scope, effectivePackageKey, limit, request, workspaceRevision, extraDiagnostics } = ctx;
  const rows = db
    .query(
      `SELECT
         p.package_key,
         p.name,
         p.framework,
         p.router,
         p.tsconfig_path,
         p.exports_json,
         (SELECT count(*) FROM files f WHERE f.package_id = p.id) AS file_count,
         (SELECT count(*) FROM symbols s WHERE s.package_id = p.id) AS symbol_count,
         (SELECT count(*) FROM routes r WHERE r.package_id = p.id) AS route_count
       FROM packages p
       WHERE (? IS NULL OR p.package_key = ?)
       ORDER BY p.package_key ASC`
    )
    .all(effectivePackageKey ?? null, effectivePackageKey ?? null) as Array<{
    package_key: string;
    name: string | null;
    framework: string;
    router: string;
    tsconfig_path: string | null;
    exports_json: string | null;
    file_count: number;
    symbol_count: number;
    route_count: number;
  }>;

  const allPackages: PackageSummaryItem[] = rows.map((r) => ({
    packageKey: r.package_key,
    name: r.name,
    framework: r.framework,
    router: r.router,
    tsconfigPath: r.tsconfig_path,
    fileCount: r.file_count,
    symbolCount: r.symbol_count,
    routeCount: r.route_count,
    exports: r.exports_json ? (JSON.parse(r.exports_json) as Record<string, string>) : {},
  }));

  const totals = allPackages.reduce(
    (acc, p) => ({
      packages: acc.packages + 1,
      files: acc.files + p.fileCount,
      symbols: acc.symbols + p.symbolCount,
      routes: acc.routes + p.routeCount,
    }),
    { packages: 0, files: 0, symbols: 0, routes: 0 }
  );

  const { page, pagination } = paginateItems(
    allPackages,
    limit,
    request.cursor,
    workspaceRevision,
    extraDiagnostics
  );

  return createQueryEnvelope({
    scope,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: { view, packages: page, totals },
    pagination,
    omissions: [],
    diagnostics: extraDiagnostics,
  });
}

export function buildRoutesView(ctx: BasicViewContext): QueryEnvelope<WorkspaceMapData> {
  const { db, absRoot, scope, effectivePackageKey, limit, request, workspaceRevision, extraDiagnostics } = ctx;
  const rows = db
    .query(
      `SELECT
         p.package_key,
         r.url_path,
         f.path AS file_path,
         f.rel_path,
         r.route_type,
         f.render_boundary,
         r.params_json,
         r.layout_chain_json
       FROM routes r
       JOIN packages p ON p.id = r.package_id
       JOIN files f ON f.id = r.file_id
       WHERE (? IS NULL OR p.package_key = ?)
       ORDER BY p.package_key ASC, r.url_path ASC`
    )
    .all(effectivePackageKey ?? null, effectivePackageKey ?? null) as Array<{
    package_key: string;
    url_path: string;
    file_path: string;
    rel_path: string;
    route_type: string;
    render_boundary: string | null;
    params_json: string | null;
    layout_chain_json: string | null;
  }>;

  const { page: pagedRows, pagination } = paginateItems(
    rows,
    limit,
    request.cursor,
    workspaceRevision,
    extraDiagnostics
  );
  const page: RouteSummaryItem[] = pagedRows.map((r) => ({
    packageKey: r.package_key,
    urlPath: r.url_path,
    filePath: r.file_path,
    relPath: r.rel_path,
    workspacePath: relative(absRoot, r.file_path).replace(/\\/g, '/'),
    routeType: r.route_type,
    renderBoundary: r.render_boundary,
    params: r.params_json ? (JSON.parse(r.params_json) as string[]) : [],
    layouts: r.layout_chain_json ? (JSON.parse(r.layout_chain_json) as string[]) : [],
  }));

  return createQueryEnvelope({
    scope,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: { view: 'routes', routes: page },
    pagination,
    omissions: [],
    diagnostics: extraDiagnostics,
  });
}

export function buildFilesView(ctx: BasicViewContext): QueryEnvelope<WorkspaceMapData> {
  const {
    db,
    absRoot,
    scope,
    effectivePackageKey,
    limit,
    request,
    workspaceRevision,
    extraDiagnostics,
    excludeMatcher,
  } = ctx;

  const prefix = escapePathForSqlLike(normalizeRelPrefix(request.pathPrefix));
  const rows = db
    .query(
      `SELECT
         p.package_key,
         f.path AS file_path,
         f.rel_path,
         f.framework,
         f.is_page,
         f.is_layout,
         f.line_count,
         f.template_lines,
         f.render_boundary,
         (
           SELECT count(DISTINCT e.target_name)
           FROM symbol_edges e
           WHERE e.source_file_id = f.id AND e.edge_kind = 'renders'
         ) AS fan_out
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE (? IS NULL OR p.package_key = ?)
         AND (? IS NULL OR f.rel_path LIKE ? || '%' ESCAPE '!')
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(
      effectivePackageKey ?? null,
      effectivePackageKey ?? null,
      prefix,
      prefix
    ) as Array<{
    package_key: string;
    file_path: string;
    rel_path: string;
    framework: string;
    is_page: number;
    is_layout: number;
    line_count: number;
    template_lines: number;
    render_boundary: string | null;
    fan_out: number;
  }>;

  const filteredRows = excludeMatcher ? rows.filter((r) => !excludeMatcher(r.rel_path)) : rows;
  const sortBy = request.sortBy ?? 'path';
  if (sortBy === 'lines') {
    filteredRows.sort(
      (a, b) =>
        b.line_count - a.line_count ||
        b.template_lines - a.template_lines ||
        a.rel_path.localeCompare(b.rel_path)
    );
  } else if (sortBy === 'templateLines') {
    filteredRows.sort(
      (a, b) =>
        b.template_lines - a.template_lines ||
        b.line_count - a.line_count ||
        a.rel_path.localeCompare(b.rel_path)
    );
  } else if (sortBy === 'fanOut') {
    filteredRows.sort(
      (a, b) =>
        b.fan_out - a.fan_out ||
        b.line_count - a.line_count ||
        a.rel_path.localeCompare(b.rel_path)
    );
  }

  const { page: pagedRows, pagination } = paginateItems(
    filteredRows,
    limit,
    request.cursor,
    workspaceRevision,
    extraDiagnostics
  );
  const page: FileInventoryItem[] = pagedRows.map((r) => ({
    packageKey: r.package_key,
    filePath: r.file_path,
    relPath: r.rel_path,
    workspacePath: relative(absRoot, r.file_path).replace(/\\/g, '/'),
    framework: r.framework,
    isPage: r.is_page === 1,
    isLayout: r.is_layout === 1,
    renderBoundary: r.render_boundary,
    lineCount: r.line_count ?? 0,
    templateLines: r.template_lines ?? 0,
    fanOut: r.fan_out ?? 0,
  }));

  return createQueryEnvelope({
    scope,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: { view: 'files', files: page },
    pagination,
    omissions: [],
    diagnostics: extraDiagnostics,
  });
}

export async function buildFlowsView(ctx: BasicViewContext): Promise<QueryEnvelope<WorkspaceMapData>> {
  const {
    db,
    absRoot,
    scope,
    effectivePackageKey,
    limit,
    request,
    workspaceRevision,
    extraDiagnostics,
    excludeMatcher,
  } = ctx;

  const prefix = escapePathForSqlLike(normalizeRelPrefix(request.pathPrefix));
  const rows = db
    .query(
      `SELECT
         p.package_key,
         f.id AS source_file_id,
         f.path AS file_path,
         f.rel_path,
         f.content_hash,
         s.name AS source_symbol,
         e.target_name,
         e.line_number,
         e.start_offset,
         e.end_offset,
         e.payload_json
       FROM symbol_edges e
       JOIN files f ON f.id = e.source_file_id
       JOIN packages p ON p.id = f.package_id
       LEFT JOIN symbols s ON s.id = e.source_symbol_id
       WHERE e.edge_kind = 'outbound_http'
         AND (? IS NULL OR p.package_key = ?)
         AND (? IS NULL OR f.rel_path LIKE ? || '%' ESCAPE '!')
       ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC, e.start_offset ASC`
    )
    .all(
      effectivePackageKey ?? null,
      effectivePackageKey ?? null,
      prefix,
      prefix
    ) as Array<{
    package_key: string;
    source_file_id: number;
    file_path: string;
    rel_path: string;
    content_hash: string;
    source_symbol: string | null;
    target_name: string | null;
    line_number: number;
    start_offset: number;
    end_offset: number;
    payload_json: string | null;
  }>;

  const filteredRows = excludeMatcher ? rows.filter((r) => !excludeMatcher(r.rel_path)) : rows;
  const matchApiRoute = createApiRouteMatcher(db);
  const resolveDynamicUrlFromCallers = createCallerEndpointResolver(db, matchApiRoute);
  const fileContentCache = new Map<string, string>();
  const omissions: QueryEnvelope<WorkspaceMapData>['omissions'] = [];
  const readCached = async (filePath: string): Promise<string> => {
    let cached = fileContentCache.get(filePath);
    if (cached === undefined) {
      try {
        cached = await readSourceFile(filePath);
      } catch (err) {
        checkAnalysisCancelled();
        const reason = err instanceof Error ? err.message : String(err);
        extraDiagnostics.push({
          code: 'FLOW_SOURCE_READ_FAILED',
          message: `Failed to read flow source "${filePath}": ${reason}`,
        });
        omissions.push({
          code: 'FLOW_SOURCE_READ_FAILED',
          filePath,
          line: 0,
          column: 0,
          reason: `Unreadable flow source: ${reason}`,
        });
        cached = '';
      }
      fileContentCache.set(filePath, cached);
    }
    return cached;
  };

  const seen = new Set<string>();
  const allFlows: WorkspaceFlowItem[] = [];
  for (const r of filteredRows) {
    checkAnalysisCancelled();
    let payload: OutboundHttpPayload = {};
    if (r.payload_json) {
      try {
        payload = JSON.parse(r.payload_json) as OutboundHttpPayload;
      } catch (err) {
        extraDiagnostics.push({
          code: 'FLOW_PAYLOAD_PARSE_FAILED',
          message: `Invalid flow payload JSON in "${r.file_path}:${r.line_number}": ${err instanceof Error ? err.message : String(err)}`,
        });
        payload = {};
      }
    }
    const method = payload.method
      ? payload.method.toUpperCase()
      : payload.isDynamicMethod
        ? 'DYNAMIC'
        : extractHttpMethodFromCall(await readCached(r.file_path), r.start_offset, r.end_offset);
    const url = normalizeHttpUrl(payload.url ?? r.target_name ?? '');
    const dedupeKey = `${r.file_path}:${r.line_number}:${method}:${url}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const hash8 = r.content_hash ? shortHashFromFull(r.content_hash) : shortHash('');
    const sourceRef = formatSourceRef(r.file_path, hash8, r.start_offset, r.end_offset);
    const backendTargetHint = matchApiRoute(url, method);
    if (!backendTargetHint) {
      const resolvedFromCallers = resolveDynamicUrlFromCallers(url, method, r.source_file_id, r.rel_path);
      const matched = resolvedFromCallers.filter((entry) => entry.hint !== undefined);
      if (matched.length > 0) {
        for (const entry of matched) {
          allFlows.push({
            packageKey: r.package_key,
            sourceFile: r.file_path,
            relPath: r.rel_path,
            workspacePath: relative(absRoot, r.file_path).replace(/\\/g, '/'),
            ...(r.source_symbol ? { sourceSymbol: r.source_symbol } : {}),
            client: payload.client ?? 'fetch',
            method,
            url: entry.url,
            line: r.line_number,
            sourceRef,
            backendTargetHint: entry.hint,
          });
        }
        continue;
      }
      if (resolvedFromCallers.length === 1) {
        allFlows.push({
          packageKey: r.package_key,
          sourceFile: r.file_path,
          relPath: r.rel_path,
          workspacePath: relative(absRoot, r.file_path).replace(/\\/g, '/'),
          ...(r.source_symbol ? { sourceSymbol: r.source_symbol } : {}),
          client: payload.client ?? 'fetch',
          method,
          url: resolvedFromCallers[0]!.url,
          line: r.line_number,
          sourceRef,
        });
        continue;
      }
    }

    allFlows.push({
      packageKey: r.package_key,
      sourceFile: r.file_path,
      relPath: r.rel_path,
      workspacePath: relative(absRoot, r.file_path).replace(/\\/g, '/'),
      ...(r.source_symbol ? { sourceSymbol: r.source_symbol } : {}),
      client: payload.client ?? 'fetch',
      method,
      url,
      line: r.line_number,
      sourceRef,
      ...(backendTargetHint ? { backendTargetHint } : {}),
    });
  }

  const wrapperFlows = resolveWrapperHttpFlows(db, matchApiRoute, {
    packageKey: effectivePackageKey,
    prefix,
    excludeMatcher,
  });
  for (const wf of wrapperFlows) {
    const dedupeKey = `${wf.filePath}:${wf.lineNumber}:${wf.method}:${wf.url}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const hash8 = wf.contentHash ? shortHashFromFull(wf.contentHash) : shortHash('');
    const sourceRef = formatSourceRef(wf.filePath, hash8, wf.startOffset, wf.endOffset);
    allFlows.push({
      packageKey: wf.packageKey,
      sourceFile: wf.filePath,
      relPath: wf.relPath,
      workspacePath: relative(absRoot, wf.filePath).replace(/\\/g, '/'),
      ...(wf.sourceSymbol ? { sourceSymbol: wf.sourceSymbol } : {}),
      client: wf.client,
      method: wf.method,
      url: wf.url,
      line: wf.lineNumber,
      sourceRef,
      ...(wf.backendTargetHint ? { backendTargetHint: wf.backendTargetHint } : {}),
    });
  }

  const { page, pagination } = paginateItems(
    allFlows,
    limit,
    request.cursor,
    workspaceRevision,
    extraDiagnostics
  );

  return createQueryEnvelope({
    scope,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: { view: 'flows', flows: page },
    pagination,
    omissions,
    diagnostics: extraDiagnostics,
  });
}
