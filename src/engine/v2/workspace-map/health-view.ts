import { relative } from 'node:path';
import { createQueryEnvelope, paginateItems, type DiagnosticRecord, type QueryEnvelope } from '../contracts';
import {
  computeCircularDependencies,
  computeCouplingHotspots,
  computeDirectStorageAccess,
  computeDuplicateCandidates,
  computeExtractionCandidates,
  computeOrphanFiles,
  computeStateCouplingHotspots,
  computeUntypedVueScripts,
  isFrameworkRootEntry,
  type HealthCandidateItem,
} from '../health-signals';
import {
  buildHealthSnapshot,
  clearHealthSnapshot,
  computeHealthDiff,
  loadHealthSnapshot,
  saveHealthSnapshot,
  type HealthDiffSummary,
} from '../health-snapshot';
import { computeTemplateCloneClusters } from '../template-clones';
import type {
  HealthCategory,
  HealthPackageSummaryItem,
  WorkspaceMapData,
} from '../workspace-map-service';
import { getActiveEngineRuntime } from '../runtime-container';
import type { BasicViewContext } from './basic-views';

const MAX_HEALTH_CACHE_ENTRIES = 16;

function getCachedHealthEnvelope(key: string): QueryEnvelope<WorkspaceMapData> | undefined {
  const healthViewCache = getActiveEngineRuntime().healthCache;
  const hit = healthViewCache.get(key);
  if (!hit) return undefined;
  healthViewCache.delete(key);
  healthViewCache.set(key, hit);
  return structuredClone(hit);
}

function setCachedHealthEnvelope(key: string, value: QueryEnvelope<WorkspaceMapData>): void {
  const healthViewCache = getActiveEngineRuntime().healthCache;
  if (healthViewCache.has(key)) {
    healthViewCache.delete(key);
  } else if (healthViewCache.size >= MAX_HEALTH_CACHE_ENTRIES) {
    const oldest = healthViewCache.keys().next().value;
    if (oldest) healthViewCache.delete(oldest);
  }
  healthViewCache.set(key, structuredClone(value));
}

export function buildHealthView(ctx: BasicViewContext): QueryEnvelope<WorkspaceMapData> {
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
        request.dbFilename ?? 'graph.db',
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

  const signalDiagnostics: DiagnosticRecord[] = [];
  const onDiagnostic = (diag: DiagnosticRecord): void => {
    signalDiagnostics.push(diag);
  };

  const orphanFiles = (wantsCat('orphanFiles')
    ? computeOrphanFiles(db, effectivePackageKey, { excludeMatcher: healthExcludeMatcher, onDiagnostic })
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
        onDiagnostic,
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
  const explicitUntypedVue = Boolean(request.categories?.includes('untypedVueScripts'));
  const hasTypeScriptFiles = (() => {
    if (explicitUntypedVue) return true;
    const row = db
      .query(
        `SELECT COUNT(*) AS cnt
         FROM files f
         JOIN packages p ON p.id = f.package_id
         WHERE (? IS NULL OR p.package_key = ?)
           AND (f.rel_path LIKE '%.ts' OR f.rel_path LIKE '%.tsx' OR f.rel_path LIKE '%.mts' OR f.rel_path LIKE '%.cts')`
      )
      .get(effectivePackageKey ?? null, effectivePackageKey ?? null) as { cnt: number } | null;
    return (row?.cnt ?? 0) > 0;
  })();
  const untypedVueScripts = (wantsCat('untypedVueScripts') && (explicitUntypedVue || hasTypeScriptFiles)
    ? computeUntypedVueScripts(db, effectivePackageKey, {
        excludeMatcher: healthExcludeMatcher,
        onDiagnostic,
      })
    : []
  ).map((item) => ({ ...item, workspacePath: toWsPath(item.filePath) }));
  const directStorageAccess = (wantsCat('directStorageAccess')
    ? computeDirectStorageAccess(db, effectivePackageKey, {
        excludeMatcher: healthExcludeMatcher,
        onDiagnostic,
      })
    : []
  ).map((item) => ({ ...item, workspacePath: toWsPath(item.filePath) }));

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
      diff = computeHealthDiff(baseline, currentSnap, selectedCats);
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

  const healthDiagnostics = [...extraDiagnostics, ...signalDiagnostics];
  const fileCountRow = effectivePackageKey
    ? (db
        .query(
          `SELECT COUNT(*) AS count
           FROM files f
           JOIN packages p ON p.id = f.package_id
           WHERE p.package_key = ?`
        )
        .get(effectivePackageKey) as { count?: number } | null)
    : (db.query('SELECT COUNT(*) AS count FROM files').get() as { count?: number } | null);
  if ((fileCountRow?.count ?? 0) === 0) {
    healthDiagnostics.push({
      code: 'EMPTY_INDEX',
      message:
        'No supported frontend files (.vue, .tsx, .jsx, .svelte, .astro, .ts, .js) were indexed (0 files analyzed).',
    });
  }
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

  const healthResult = createQueryEnvelope<WorkspaceMapData>({
    scope,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      view: 'health',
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
        ...(untypedVueScripts.length > 0 || wantsCat('untypedVueScripts') ? { untypedVueScripts } : {}),
        ...(directStorageAccess.length > 0 || wantsCat('directStorageAccess') ? { directStorageAccess } : {}),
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
