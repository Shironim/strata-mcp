import {
  type QueryEnvelope,
  type ServiceRuntimeOptions,
} from './contracts';
import { ValidationError } from './errors';
import { type BoundaryBackendTargetHint } from './http-boundaries';
import { openSyncedWorkspaceDb } from './service-context';
import {
  buildFilesView,
  buildFlowsView,
  buildPackagesOverviewView,
  buildRoutesView,
  type BasicViewContext,
} from './workspace-map/basic-views';
import { buildHealthView } from './workspace-map/health-view';
import type {
  CircularDependencyItem,
  CouplingHotspotItem,
  DirectStorageAccessItem,
  DuplicateCandidateItem,
  ExtractionCandidateItem,
  HealthCandidateItem,
  OrphanFileItem,
  StateCouplingHotspotItem,
  UntypedVueScriptItem,
} from './health-signals';
export type {
  CircularDependencyItem,
  CouplingHotspotItem,
  CouplingHotspotRole,
  DirectStorageAccessItem,
  HealthCandidateItem,
  OrphanFileItem,
  StateCouplingHotspotItem,
  StateCouplingSeverity,
  UntypedVueScriptItem,
} from './health-signals';
import type {
  HealthDiffSummary,
  HealthSnapshotAction,
} from './health-snapshot';
import type { TemplateCloneClusterItem } from './template-clones';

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
  | 'templateClones'
  | 'untypedVueScripts'
  | 'directStorageAccess';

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
    untypedVueScripts?: UntypedVueScriptItem[];
    directStorageAccess?: DirectStorageAccessItem[];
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
  'untypedVueScripts',
  'directStorageAccess',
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

  const basicCtx: BasicViewContext = {
    db,
    absRoot,
    scope,
    effectivePackageKey,
    limit,
    request,
    workspaceRevision,
    extraDiagnostics,
    excludeMatcher,
  };

  if (view === 'overview' || view === 'packages') {
    return buildPackagesOverviewView(basicCtx, view);
  }

  if (view === 'routes') {
    return buildRoutesView(basicCtx);
  }

  if (view === 'files') {
    return buildFilesView(basicCtx);
  }

  if (view === 'flows') {
    return await buildFlowsView(basicCtx);
  }

  return buildHealthView(basicCtx);
}

export interface ComponentIndexEntry {
  symbolId: string;
  name: string;
  packageKey: string;
  relPath: string;
  filePath: string;
  framework: string;
  isPage: boolean;
  isLayout: boolean;
}

export interface ComponentsIndexResult {
  workspaceRoot: string;
  workspaceRevision: string | undefined;
  totalComponents: number;
  components: ComponentIndexEntry[];
}

export async function listComponentsIndex(
  workspaceRoot: string,
  limit = 150
): Promise<ComponentsIndexResult> {
  const { absRoot, db, workspaceRevision } = await openSyncedWorkspaceDb(workspaceRoot);
  const rows = db
    .query(
      `SELECT s.symbol_uid AS symbolId, s.name, p.package_key AS packageKey,
              f.rel_path AS relPath, f.path AS filePath, f.framework,
              f.is_page AS isPage, f.is_layout AS isLayout
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       JOIN packages p ON p.id = s.package_id
       WHERE s.kind = 'component'
       ORDER BY p.package_key ASC, f.rel_path ASC, s.name ASC
       LIMIT ?`
    )
    .all(limit) as Array<{
    symbolId: string;
    name: string;
    packageKey: string;
    relPath: string;
    filePath: string;
    framework: string;
    isPage: number;
    isLayout: number;
  }>;
  const totalRow = db
    .query(`SELECT count(*) AS cnt FROM symbols WHERE kind = 'component'`)
    .get() as { cnt?: number } | undefined;

  return {
    workspaceRoot: absRoot,
    workspaceRevision,
    totalComponents: Number(totalRow?.cnt ?? rows.length),
    components: rows.map((r) => ({
      symbolId: r.symbolId,
      name: r.name,
      packageKey: r.packageKey,
      relPath: r.relPath,
      filePath: r.filePath,
      framework: r.framework,
      isPage: r.isPage === 1,
      isLayout: r.isLayout === 1,
    })),
  };
}
