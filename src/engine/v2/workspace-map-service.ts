import { escapePathForSqlLike } from '../path-resolver';
import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import {
  createQueryEnvelope,
  paginateItems,
  type QueryEnvelope,
  type ServiceRuntimeOptions,
} from './contracts';
import { ValidationError } from './errors';
import {
  createApiRouteMatcher,
  createCallerEndpointResolver,
  extractHttpMethodFromCall,
  normalizeHttpUrl,
  type BoundaryBackendTargetHint,
  type OutboundHttpPayload,
} from './http-boundaries';
import { normalizeRelPrefix, openSyncedWorkspaceDb } from './service-context';
import { formatSourceRef, shortHash, shortHashFromFull } from './source-ref';
import {
  computeCircularDependencies,
  computeCouplingHotspots,
  computeDuplicateCandidates,
  computeExtractionCandidates,
  computeOrphanFiles,
  computeStateCouplingHotspots,
  isFrameworkRootEntry,
  type CircularDependencyItem,
  type CouplingHotspotItem,
  type DuplicateCandidateItem,
  type ExtractionCandidateItem,
  type HealthCandidateItem,
  type OrphanFileItem,
  type StateCouplingHotspotItem,
} from './health-signals';
export type {
  CircularDependencyItem,
  CouplingHotspotItem,
  CouplingHotspotRole,
  HealthCandidateItem,
  OrphanFileItem,
  StateCouplingHotspotItem,
  StateCouplingSeverity,
} from './health-signals';
import {
  buildHealthSnapshot,
  clearHealthSnapshot,
  computeHealthDiff,
  loadHealthSnapshot,
  saveHealthSnapshot,
  type HealthDiffSummary,
  type HealthSnapshotAction,
} from './health-snapshot';
import {
  computeTemplateCloneClusters,
  type TemplateCloneClusterItem,
} from './template-clones';

export type WorkspaceMapView = 'overview' | 'packages' | 'routes' | 'files' | 'flows' | 'health';
export type WorkspaceMapSortBy = 'path' | 'lines' | 'templateLines' | 'fanOut';
export type HealthCategory =
  | 'unusedComponents'
  | 'orphanFiles'
  | 'couplingHotspots'
  | 'circularDependencies'
  | 'stateCouplingHotspots'
  | 'extractionCandidates'
  | 'duplicateCandidates'
  | 'templateClones';

const MAX_HEALTH_CACHE_ENTRIES = 16;
const healthViewCache = new Map<string, QueryEnvelope<WorkspaceMapData>>();

function getCachedHealthEnvelope(key: string): QueryEnvelope<WorkspaceMapData> | undefined {
  const hit = healthViewCache.get(key);
  if (!hit) return undefined;
  healthViewCache.delete(key);
  healthViewCache.set(key, hit);
  return structuredClone(hit);
}

function setCachedHealthEnvelope(key: string, value: QueryEnvelope<WorkspaceMapData>): void {
  if (healthViewCache.has(key)) {
    healthViewCache.delete(key);
  } else if (healthViewCache.size >= MAX_HEALTH_CACHE_ENTRIES) {
    const oldest = healthViewCache.keys().next().value;
    if (oldest) healthViewCache.delete(oldest);
  }
  healthViewCache.set(key, structuredClone(value));
}

export interface MapWorkspaceRequest extends ServiceRuntimeOptions {
  workspaceRoot: string;
  view?: WorkspaceMapView;
  packageKey?: string;
  pathPrefix?: string;
  sortBy?: WorkspaceMapSortBy;
  excludeGlob?: string | string[];
  categories?: HealthCategory[];
  forceSync?: boolean;
  snapshot?: HealthSnapshotAction;
  snapshotLabel?: string;
  limit?: number;
  cursor?: string;
}

export interface PackageSummaryItem {
  packageKey: string;
  name: string | null;
  framework: string;
  router: string;
  tsconfigPath: string | null;
  fileCount: number;
  symbolCount: number;
  routeCount: number;
  exports: Record<string, string>;
}

export interface RouteSummaryItem {
  packageKey: string;
  urlPath: string;
  filePath: string;
  relPath: string;
  workspacePath: string;
  routeType: string;
  renderBoundary: string | null;
  params: string[];
  layouts: string[];
}

export interface FileInventoryItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  workspacePath: string;
  framework: string;
  isPage: boolean;
  isLayout: boolean;
  renderBoundary: string | null;
  lineCount: number;
  templateLines: number;
  fanOut: number;
}

export interface WorkspaceFlowItem {
  packageKey: string;
  sourceFile: string;
  relPath: string;
  workspacePath: string;
  sourceSymbol?: string;
  client: string;
  method: string;
  url: string;
  line: number;
  sourceRef: string;
  backendTargetHint?: BoundaryBackendTargetHint;
}

export interface HealthPackageSummaryItem {
  packageKey: string;
  unused: number;
  orphans: number;
  hotspots: number;
  cycles: number;
  stateCoupling: number;
  extraction: number;
  duplicates: number;
  templateClones: number;
}

export interface WorkspaceMapData {
  view: WorkspaceMapView;
  packages?: PackageSummaryItem[];
  routes?: RouteSummaryItem[];
  files?: FileInventoryItem[];
  flows?: WorkspaceFlowItem[];
  health?: {
    packageSummary?: HealthPackageSummaryItem[];
    unusedComponents: HealthCandidateItem[];
    unusedExports: HealthCandidateItem[];
    orphanFiles?: OrphanFileItem[];
    couplingHotspots?: CouplingHotspotItem[];
    circularDependencies?: CircularDependencyItem[];
    stateCouplingHotspots?: StateCouplingHotspotItem[];
    extractionCandidates?: ExtractionCandidateItem[];
    duplicateCandidates?: DuplicateCandidateItem[];
    templateClones?: TemplateCloneClusterItem[];
    snapshotSaved?: { label: string; capturedAt: string };
    snapshotCleared?: { label: string; existed: boolean };
    diff?: HealthDiffSummary;
  };
  totals?: {
    packages: number;
    files: number;
    symbols: number;
    routes: number;
  };
}

const VALID_VIEWS = new Set<WorkspaceMapView>([
  'overview',
  'packages',
  'routes',
  'files',
  'flows',
  'health',
]);
const VALID_SORT_BY = new Set<WorkspaceMapSortBy>(['path', 'lines', 'templateLines', 'fanOut']);
const VALID_SNAPSHOT_ACTIONS = new Set<HealthSnapshotAction>(['save', 'diff', 'clear']);
const VALID_HEALTH_CATEGORIES = new Set<HealthCategory>([
  'unusedComponents',
  'orphanFiles',
  'couplingHotspots',
  'circularDependencies',
  'stateCouplingHotspots',
  'extractionCandidates',
  'duplicateCandidates',
  'templateClones',
]);

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  let out = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        // Consume optional following slash so `**/foo` matches both `foo` and `a/b/foo`
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
}

function buildExcludeMatcher(excludeGlob?: string | string[]): ((relPath: string) => boolean) | undefined {
  if (!excludeGlob) return undefined;
  const rawList = Array.isArray(excludeGlob) ? excludeGlob : [excludeGlob];
  const patterns = rawList.map((p) => p.trim()).filter(Boolean);
  if (patterns.length === 0) return undefined;
  const regexes = patterns.map(globToRegExp);
  return (relPath: string): boolean => {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    return regexes.some((re) => re.test(norm));
  };
}

/**
 * Read-Only Workspace Query Service:
 * Provides workspace orientation (packages, routes, file inventory, and unused candidates) from the SQLite index.
 */
export async function mapWorkspace(
  request: MapWorkspaceRequest
): Promise<QueryEnvelope<WorkspaceMapData>> {
  const view: WorkspaceMapView = request.view ?? 'overview';
  if (!VALID_VIEWS.has(view)) {
    throw new ValidationError(
      `Invalid view "${String(view)}". Expected one of: overview, packages, routes, files, flows, health.`
    );
  }

  const { absRoot, effectivePackageKey, db, syncStats, workspaceRevision } =
    await openSyncedWorkspaceDb(request.workspaceRoot, {
      db: request.db,
      dbFilename: request.dbFilename,
      skipSync: request.skipSync,
      packageKey: request.packageKey,
      forceSync: request.forceSync,
      syncPackageScoped: true,
      expectedRevision: request.expectedRevision,
      semanticPool: request.semanticPool,
      syncCoordinator: request.syncCoordinator,
    });

  const extraDiagnostics: Array<{ code: string; message: string }> = [];
  if (request.forceSync && syncStats) {
    extraDiagnostics.push({
      code: 'SYNC_FORCED',
      message: `Deterministic re-index completed (mode=${syncStats.mode}, added=${syncStats.added}, modified=${syncStats.modified}, deleted=${syncStats.deleted}, unchanged=${syncStats.unchanged}, durationMs=${syncStats.durationMs}).`,
    });
  }

  if (request.sortBy !== undefined && !VALID_SORT_BY.has(request.sortBy)) {
    throw new ValidationError(
      `Invalid sort_by "${String(request.sortBy)}". Expected one of: path, lines, template_lines, fan_out.`
    );
  }
  if (request.snapshot !== undefined && !VALID_SNAPSHOT_ACTIONS.has(request.snapshot)) {
    throw new ValidationError(
      `Invalid snapshot action "${String(request.snapshot)}". Expected one of: save, diff, clear.`
    );
  }
  if (request.categories !== undefined) {
    for (const cat of request.categories) {
      if (!VALID_HEALTH_CATEGORIES.has(cat)) {
        throw new ValidationError(
          `Invalid health category "${String(cat)}". Expected one of: ${[...VALID_HEALTH_CATEGORIES].join(', ')}.`
        );
      }
    }
  }

  const excludeMatcher = buildExcludeMatcher(request.excludeGlob);
  const limit = request.limit ?? 100;
  const scope = effectivePackageKey ? `${absRoot} (package: ${effectivePackageKey})` : absRoot;

  if (view === 'overview' || view === 'packages') {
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
      data: {
        view,
        packages: page,
        totals,
      },
      pagination,
      omissions: [],
      diagnostics: extraDiagnostics,
    });
  }

  if (view === 'routes') {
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
      data: { view, routes: page },
      pagination,
      omissions: [],
      diagnostics: extraDiagnostics,
    });
  }

  if (view === 'files') {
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
      data: { view, files: page },
      pagination,
      omissions: [],
      diagnostics: extraDiagnostics,
    });
  }

  if (view === 'flows') {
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
    const readCached = (filePath: string): string => {
      let cached = fileContentCache.get(filePath);
      if (cached === undefined) {
        cached = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
        fileContentCache.set(filePath, cached);
      }
      return cached;
    };

    const seen = new Set<string>();
    const allFlows: WorkspaceFlowItem[] = [];
    for (const r of filteredRows) {
      let payload: OutboundHttpPayload = {};
      if (r.payload_json) {
        try {
          payload = JSON.parse(r.payload_json) as OutboundHttpPayload;
        } catch {
          payload = {};
        }
      }
      const method = payload.method
        ? payload.method.toUpperCase()
        : payload.isDynamicMethod
          ? 'DYNAMIC'
          : extractHttpMethodFromCall(readCached(r.file_path), r.start_offset, r.end_offset);
      const url = normalizeHttpUrl(payload.url ?? r.target_name ?? '');
      const dedupeKey = `${r.file_path}:${r.line_number}:${method}:${url}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const hash8 = r.content_hash ? shortHashFromFull(r.content_hash) : shortHash('');
      const sourceRef = formatSourceRef(r.file_path, hash8, r.start_offset, r.end_offset);
      let backendTargetHint = matchApiRoute(url, method);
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
      data: { view, flows: page },
      pagination,
      omissions: [],
      diagnostics: extraDiagnostics,
    });
  }

  // view === 'health': candidate unused non-page/non-layout components
  const selectedCats =
    request.categories && request.categories.length > 0
      ? new Set<HealthCategory>(request.categories)
      : null;
  const wantsCat = (cat: HealthCategory): boolean => !selectedCats || selectedCats.has(cat);

  const extractionSortBy =
    request.sortBy === 'lines' || request.sortBy === 'templateLines' || request.sortBy === 'fanOut'
      ? request.sortBy
      : 'score';

  const canUseHealthCache =
    !request.db &&
    !request.snapshot &&
    Boolean(workspaceRevision) &&
    extraDiagnostics.length === 0;
  const healthCacheKey = canUseHealthCache
    ? [
        absRoot,
        workspaceRevision,
        effectivePackageKey ?? '',
        selectedCats ? [...selectedCats].sort().join(',') : '*',
        request.pathPrefix ?? '',
        Array.isArray(request.excludeGlob) ? request.excludeGlob.join(',') : request.excludeGlob ?? '',
        extractionSortBy,
        String(limit),
        request.cursor ?? '',
      ].join('\0')
    : undefined;
  if (healthCacheKey) {
    const cached = getCachedHealthEnvelope(healthCacheKey);
    if (cached) return cached;
  }

  const healthPrefix = request.pathPrefix
    ? request.pathPrefix.replace(/\\/g, '/').replace(/^\/+/, '')
    : null;
  const healthExcludeMatcher = healthPrefix
    ? (relPath: string): boolean => {
        const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!norm.startsWith(healthPrefix)) return true;
        return Boolean(excludeMatcher && excludeMatcher(relPath));
      }
    : excludeMatcher;

  const unusedCompRows = wantsCat('unusedComponents')
    ? (db
        .query(
          `SELECT
             p.package_key,
             s.symbol_uid,
             s.name,
             s.kind,
             f.path AS file_path,
             f.rel_path,
             s.start_line
           FROM symbols s
           JOIN files f ON f.id = s.file_id
           JOIN packages p ON p.id = s.package_id
           WHERE s.kind = 'component'
             AND f.is_page = 0
             AND f.is_layout = 0
             AND NOT EXISTS (SELECT 1 FROM routes r WHERE r.file_id = f.id)
             AND (? IS NULL OR p.package_key = ?)
             AND NOT EXISTS (
               SELECT 1 FROM symbol_edges e
               WHERE e.target_file_id = f.id
                 AND e.source_file_id != f.id
                 AND e.edge_kind IN ('imports', 'reexports', 'renders')
             )
             AND NOT EXISTS (
               SELECT 1 FROM symbol_edges e
               WHERE e.target_name = s.name
                 AND e.source_file_id != f.id
                 AND e.edge_kind IN ('imports', 'reexports', 'renders')
             )
           ORDER BY p.package_key ASC, f.rel_path ASC`
        )
        .all(effectivePackageKey ?? null, effectivePackageKey ?? null) as Array<{
        package_key: string;
        symbol_uid: string;
        name: string;
        kind: string;
        file_path: string;
        rel_path: string;
        start_line: number;
      }>)
    : [];

  const toWsPath = (filePath: string): string => relative(absRoot, filePath).replace(/\\/g, '/');

  const unusedComponents: HealthCandidateItem[] = unusedCompRows
    .filter((r) => !isFrameworkRootEntry(r.rel_path) && !(healthExcludeMatcher && healthExcludeMatcher(r.rel_path)))
    .map((r) => ({
      packageKey: r.package_key,
      symbolId: r.symbol_uid,
      name: r.name,
      kind: r.kind,
      filePath: r.file_path,
      relPath: r.rel_path,
      workspacePath: toWsPath(r.file_path),
      line: r.start_line,
      reason: 'No static import, re-export, or render edge found across indexed workspace files.',
      confidence: 'medium',
    }));

  const { page: pagedUnused, pagination: healthPagination } = paginateItems(
    unusedComponents,
    limit,
    request.cursor,
    workspaceRevision,
    extraDiagnostics
  );

  const orphanFiles = (wantsCat('orphanFiles')
    ? computeOrphanFiles(db, effectivePackageKey, { excludeMatcher: healthExcludeMatcher })
    : []
  ).map((o) => ({ ...o, workspacePath: toWsPath(o.filePath) }));
  const couplingHotspots = (wantsCat('couplingHotspots')
    ? computeCouplingHotspots(db, effectivePackageKey, { excludeMatcher: healthExcludeMatcher })
    : []
  ).map((c) => ({ ...c, workspacePath: toWsPath(c.filePath) }));
  const circularDependencies = wantsCat('circularDependencies')
    ? computeCircularDependencies(db, effectivePackageKey, {
        excludeMatcher: healthExcludeMatcher,
      })
    : [];
  const stateCouplingHotspots = wantsCat('stateCouplingHotspots')
    ? computeStateCouplingHotspots(db, effectivePackageKey, {
        excludeMatcher: healthExcludeMatcher,
      })
    : [];
  const extractionCandidates = (wantsCat('extractionCandidates')
    ? computeExtractionCandidates(db, effectivePackageKey, {
        excludeMatcher: healthExcludeMatcher,
        sortBy: extractionSortBy,
      })
    : []
  ).map((e) => ({ ...e, workspacePath: toWsPath(e.filePath) }));
  const duplicateCandidates = (wantsCat('duplicateCandidates')
    ? computeDuplicateCandidates(db, effectivePackageKey, {
        excludeMatcher: healthExcludeMatcher,
      })
    : []
  ).map((d) => ({
    ...d,
    workspacePaths: [toWsPath(d.files[0]), toWsPath(d.files[1])] as [string, string],
  }));
  const templateClones = wantsCat('templateClones')
    ? computeTemplateCloneClusters(db, effectivePackageKey, {
        excludeMatcher: healthExcludeMatcher,
      })
    : [];

  const pkgSummaryMap = new Map<string, HealthPackageSummaryItem>();
  const ensurePkgSummary = (pkgKey: string): HealthPackageSummaryItem => {
    let item = pkgSummaryMap.get(pkgKey);
    if (!item) {
      item = {
        packageKey: pkgKey,
        unused: 0,
        orphans: 0,
        hotspots: 0,
        cycles: 0,
        stateCoupling: 0,
        extraction: 0,
        duplicates: 0,
        templateClones: 0,
      };
      pkgSummaryMap.set(pkgKey, item);
    }
    return item;
  };
  for (const u of unusedComponents) ensurePkgSummary(u.packageKey).unused++;
  for (const o of orphanFiles) ensurePkgSummary(o.packageKey).orphans++;
  for (const h of couplingHotspots) ensurePkgSummary(h.packageKey).hotspots++;
  for (const c of circularDependencies) ensurePkgSummary(c.packageKey).cycles++;
  for (const s of stateCouplingHotspots) ensurePkgSummary(s.packageKey).stateCoupling++;
  for (const e of extractionCandidates) ensurePkgSummary(e.packageKey).extraction++;
  for (const d of duplicateCandidates) ensurePkgSummary(d.packageKey).duplicates++;
  for (const t of templateClones) ensurePkgSummary(t.packageKey).templateClones++;
  const packageSummary =
    pkgSummaryMap.size > 1
      ? [...pkgSummaryMap.values()].sort((a, b) => a.packageKey.localeCompare(b.packageKey))
      : undefined;

  const snapshotLabel = request.snapshotLabel?.trim() || 'baseline';
  let snapshotSaved: { label: string; capturedAt: string } | undefined;
  let snapshotCleared: { label: string; existed: boolean } | undefined;
  let diff: HealthDiffSummary | undefined;

  if (request.snapshot === 'save') {
    const snap = buildHealthSnapshot({
      label: snapshotLabel,
      packageKey: effectivePackageKey,
      unusedComponents,
      extractionCandidates,
      duplicateCandidates,
      templateClones,
      orphanFiles,
      couplingHotspots,
      circularDependencies,
      stateCouplingHotspots,
    });
    saveHealthSnapshot(db, effectivePackageKey, snap);
    snapshotSaved = { label: snap.label, capturedAt: snap.capturedAt };
    extraDiagnostics.push({
      code: 'HEALTH_SNAPSHOT_SAVED',
      message: `Saved health baseline snapshot "${snap.label}" at ${snap.capturedAt}.`,
    });
  } else if (request.snapshot === 'diff') {
    const baseline = loadHealthSnapshot(db, effectivePackageKey, snapshotLabel);
    if (!baseline) {
      extraDiagnostics.push({
        code: 'NO_BASELINE_SNAPSHOT',
        message: `No health snapshot found for label "${snapshotLabel}". Run map_workspace(view="health", snapshot="save", snapshot_label="${snapshotLabel}") before refactoring.`,
      });
    } else {
      const currentSnap = buildHealthSnapshot({
        label: snapshotLabel,
        packageKey: effectivePackageKey,
        unusedComponents,
        extractionCandidates,
        duplicateCandidates,
        templateClones,
        orphanFiles,
        couplingHotspots,
        circularDependencies,
        stateCouplingHotspots,
      });
      diff = computeHealthDiff(baseline, currentSnap);
    }
  } else if (request.snapshot === 'clear') {
    const existed = clearHealthSnapshot(db, effectivePackageKey, snapshotLabel);
    snapshotCleared = { label: snapshotLabel, existed };
    extraDiagnostics.push({
      code: 'HEALTH_SNAPSHOT_CLEARED',
      message: existed
        ? `Cleared health baseline snapshot "${snapshotLabel}".`
        : `No health snapshot existed for label "${snapshotLabel}".`,
    });
  }

  const healthDiagnostics = [...extraDiagnostics];
  if (
    unusedComponents.length > 0 ||
    orphanFiles.length > 0 ||
    couplingHotspots.length > 0 ||
    circularDependencies.length > 0 ||
    stateCouplingHotspots.length > 0 ||
    extractionCandidates.length > 0 ||
    duplicateCandidates.length > 0 ||
    templateClones.length > 0
  ) {
    healthDiagnostics.push({
      code: 'STATIC_CANDIDATE_ONLY',
      message:
        'Health candidates reflect static graph symbols/edges and structural template fingerprints; dynamically registered components and semantic equivalence require manual confirmation.',
    });
  }

  const healthResult = createQueryEnvelope({
    scope,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      view,
      health: {
        ...(packageSummary ? { packageSummary } : {}),
        unusedComponents: pagedUnused,
        unusedExports: [],
        orphanFiles,
        couplingHotspots,
        circularDependencies,
        stateCouplingHotspots,
        extractionCandidates,
        duplicateCandidates,
        templateClones,
        ...(snapshotSaved ? { snapshotSaved } : {}),
        ...(snapshotCleared ? { snapshotCleared } : {}),
        ...(diff ? { diff } : {}),
      },
    },
    pagination: healthPagination,
    omissions: [],
    diagnostics: healthDiagnostics,
  });
  if (healthCacheKey) {
    setCachedHealthEnvelope(healthCacheKey, healthResult);
  }
  return healthResult;
}
