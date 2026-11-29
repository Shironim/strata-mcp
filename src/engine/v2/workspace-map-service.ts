import { canonicalizePath } from '../path-resolver';
import {
  paginateItems,
  type QueryEnvelope,
  type ServiceRuntimeOptions,
} from './contracts';
import { ValidationError } from './errors';
import { defaultSyncCoordinator } from './sync-coordinator';
import { defaultWarmDbPool } from './schema-v3';
import { resolveMonorepoScope } from './workspace-packages';
import {
  computeDuplicateCandidates,
  computeExtractionCandidates,
  type DuplicateCandidateItem,
  type ExtractionCandidateItem,
} from './health-signals';

export type WorkspaceMapView = 'overview' | 'packages' | 'routes' | 'files' | 'health';

export interface MapWorkspaceRequest extends ServiceRuntimeOptions {
  workspaceRoot: string;
  view?: WorkspaceMapView;
  packageKey?: string;
  pathPrefix?: string;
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
  routeType: string;
  renderBoundary: string | null;
  params: string[];
  layouts: string[];
}

export interface FileInventoryItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  framework: string;
  isPage: boolean;
  isLayout: boolean;
  renderBoundary: string | null;
}

export interface HealthCandidateItem {
  packageKey: string;
  symbolId: string;
  name: string;
  kind: string;
  filePath: string;
  relPath: string;
  line: number;
  reason: string;
  confidence: 'medium' | 'low';
}

export interface WorkspaceMapData {
  view: WorkspaceMapView;
  packages?: PackageSummaryItem[];
  routes?: RouteSummaryItem[];
  files?: FileInventoryItem[];
  health?: {
    unusedComponents: HealthCandidateItem[];
    unusedExports: HealthCandidateItem[];
    extractionCandidates?: ExtractionCandidateItem[];
    duplicateCandidates?: DuplicateCandidateItem[];
  };
  totals?: {
    packages: number;
    files: number;
    symbols: number;
    routes: number;
  };
}

const VALID_VIEWS = new Set<WorkspaceMapView>(['overview', 'packages', 'routes', 'files', 'health']);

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
      `Invalid view "${String(view)}". Expected one of: overview, packages, routes, files, health.`
    );
  }

  const monorepoScope = request.db
    ? { workspaceRoot: canonicalizePath(request.workspaceRoot), requestedRoot: canonicalizePath(request.workspaceRoot) }
    : resolveMonorepoScope(request.workspaceRoot);
  const absRoot = monorepoScope.workspaceRoot;
  const effectivePackageKey = request.packageKey ?? monorepoScope.impliedPackageKey;
  const db = request.db ?? defaultWarmDbPool.get(absRoot, { dbFilename: request.dbFilename });

  if (!request.skipSync) {
    await defaultSyncCoordinator.ensureSynced(absRoot, {
      db,
      packageKey: effectivePackageKey,
    });
  }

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

    const { page, pagination } = paginateItems(allPackages, limit, request.cursor);

    return {
      scope,
      verification: 'graph',
      data: {
        view,
        packages: page,
        totals,
      },
      pagination,
      omissions: [],
      diagnostics: [],
    };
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

    const { page: pagedRows, pagination } = paginateItems(rows, limit, request.cursor);
    const page: RouteSummaryItem[] = pagedRows.map((r) => ({
      packageKey: r.package_key,
      urlPath: r.url_path,
      filePath: r.file_path,
      relPath: r.rel_path,
      routeType: r.route_type,
      renderBoundary: r.render_boundary,
      params: r.params_json ? (JSON.parse(r.params_json) as string[]) : [],
      layouts: r.layout_chain_json ? (JSON.parse(r.layout_chain_json) as string[]) : [],
    }));

    return {
      scope,
      verification: 'graph',
      data: { view, routes: page },
      pagination,
      omissions: [],
      diagnostics: [],
    };
  }

  if (view === 'files') {
    const prefix = request.pathPrefix ? request.pathPrefix.replace(/\\/g, '/').replace(/^\/+/, '') : null;
    const rows = db
      .query(
        `SELECT
           p.package_key,
           f.path AS file_path,
           f.rel_path,
           f.framework,
           f.is_page,
           f.is_layout,
           f.render_boundary
         FROM files f
         JOIN packages p ON p.id = f.package_id
         WHERE (? IS NULL OR p.package_key = ?)
           AND (? IS NULL OR f.rel_path LIKE ? || '%')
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
      render_boundary: string | null;
    }>;

    const { page: pagedRows, pagination } = paginateItems(rows, limit, request.cursor);
    const page: FileInventoryItem[] = pagedRows.map((r) => ({
      packageKey: r.package_key,
      filePath: r.file_path,
      relPath: r.rel_path,
      framework: r.framework,
      isPage: r.is_page === 1,
      isLayout: r.is_layout === 1,
      renderBoundary: r.render_boundary,
    }));

    return {
      scope,
      verification: 'graph',
      data: { view, files: page },
      pagination,
      omissions: [],
      diagnostics: [],
    };
  }

  // view === 'health': candidate unused non-page/non-layout components
  const unusedCompRows = db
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
  }>;

  const isFrameworkRootEntry = (relPath: string): boolean => {
    const norm = relPath.replace(/\\/g, '/').toLowerCase();
    if (/^(?:layers\/[^/]+\/)?(?:src\/)?(?:app\/)?(?:app|error)\.(?:vue|tsx|jsx|svelte|astro)$/.test(norm)) {
      return true;
    }
    // Next.js App Router convention files & API route handlers
    if (/(?:^|\/)(?:src\/)?app\/(?:.+\/)?(?:route|loading|error|global-error|not-found|template|default|opengraph-image|twitter-image)\.(?:ts|tsx|js|jsx)$/.test(norm)) {
      return true;
    }
    return false;
  };

  const unusedComponents: HealthCandidateItem[] = unusedCompRows
    .filter((r) => !isFrameworkRootEntry(r.rel_path))
    .map((r) => ({
      packageKey: r.package_key,
      symbolId: r.symbol_uid,
      name: r.name,
      kind: r.kind,
      filePath: r.file_path,
      relPath: r.rel_path,
      line: r.start_line,
      reason: 'No static import, re-export, or render edge found across indexed workspace files.',
      confidence: 'medium',
    }));

  const { page: pagedUnused, pagination: healthPagination } = paginateItems(
    unusedComponents,
    limit,
    request.cursor
  );

  const extractionCandidates = computeExtractionCandidates(db, effectivePackageKey);
  const duplicateCandidates = computeDuplicateCandidates(db, effectivePackageKey);

  return {
    scope,
    verification: 'graph',
    data: {
      view,
      health: {
        unusedComponents: pagedUnused,
        unusedExports: [],
        extractionCandidates,
        duplicateCandidates,
      },
    },
    pagination: healthPagination,
    omissions: [],
    diagnostics:
      unusedComponents.length > 0 || extractionCandidates.length > 0 || duplicateCandidates.length > 0
        ? [
            {
              code: 'STATIC_CANDIDATE_ONLY',
              message:
                'Health candidates reflect static graph symbols/edges; dynamically registered components and semantic equivalence require manual confirmation.',
            },
          ]
        : [],
  };
}
