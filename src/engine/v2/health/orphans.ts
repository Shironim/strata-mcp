import type { Database } from 'bun:sqlite';
import { safeJsonParse } from '../service-context';
import { isFrameworkRootEntry } from './shared';
import type { HealthSignalOptions, OrphanFileItem } from './types';

function collectExportTargetPaths(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const norm = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (norm) out.add(norm);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargetPaths(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectExportTargetPaths(v, out);
    }
  }
}

function isNonOrphanEntryOrConvention(relPath: string, exportTargets: ReadonlySet<string>): boolean {
  if (isFrameworkRootEntry(relPath)) return true;
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = norm.toLowerCase();

  if (exportTargets.has(norm)) return true;
  if (lower.endsWith('.d.ts')) return true;
  if (/\.(?:test|spec|stories|story|config)\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(lower)) {
    return true;
  }
  if (/^(?:src\/)?(?:main|index|entry(?:-client|-server)?|instrumentation)\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(lower)) {
    return true;
  }
  if (/(?:^|\/)(?:plugins|middleware|server|layouts|pages|routes|api)\//.test(lower)) {
    return true;
  }
  if (/^(?:src\/)?hooks\.(?:server|client)\.(?:ts|js)$/.test(lower)) {
    return true;
  }
  return false;
}

/**
 * Finds indexed non-route/non-entrypoint files that have zero incoming static edges
 * and no exported/component symbol referenced by name elsewhere in the workspace.
 */
export function computeOrphanFiles(
  db: Database,
  packageKey?: string,
  options?: Pick<HealthSignalOptions, 'excludeMatcher'>
): OrphanFileItem[] {
  const pkgRows = db
    .query(
      `SELECT package_key, exports_json FROM packages
       WHERE (? IS NULL OR package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    exports_json: string | null;
  }>;

  const exportTargetsByPkg = new Map<string, Set<string>>();
  for (const p of pkgRows) {
    const targets = new Set<string>();
    if (p.exports_json) {
      collectExportTargetPaths(safeJsonParse<unknown>(p.exports_json, null), targets);
    }
    exportTargetsByPkg.set(p.package_key, targets);
  }

  const rows = db
    .query(
      `SELECT
         p.package_key,
         f.path AS file_path,
         f.rel_path,
         f.framework,
         f.line_count,
         (
           SELECT s.name FROM symbols s
           WHERE s.file_id = f.id
           ORDER BY CASE s.kind WHEN 'component' THEN 0 ELSE 1 END,
                    s.is_default DESC, s.is_exported DESC, s.start_offset ASC
           LIMIT 1
         ) AS primary_symbol
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE f.is_page = 0
         AND f.is_layout = 0
         AND NOT EXISTS (SELECT 1 FROM routes r WHERE r.file_id = f.id)
         AND (? IS NULL OR p.package_key = ?)
         AND NOT EXISTS (
           SELECT 1 FROM symbol_edges e
           WHERE e.target_file_id = f.id
             AND e.source_file_id != f.id
             AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls', 'reads_state', 'writes_state')
         )
         AND NOT EXISTS (
           SELECT 1 FROM symbols s
           JOIN symbol_edges e ON e.target_name = s.name
           WHERE s.file_id = f.id
             AND (s.is_exported = 1 OR s.kind = 'component')
             AND s.name NOT IN ('default', 'index')
             AND e.source_file_id != f.id
             AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls', 'reads_state', 'writes_state')
         )
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_path: string;
    rel_path: string;
    framework: string;
    line_count: number;
    primary_symbol: string | null;
  }>;

  const excludeMatcher = options?.excludeMatcher;
  const items: OrphanFileItem[] = [];

  for (const r of rows) {
    if (excludeMatcher && excludeMatcher(r.rel_path)) continue;
    const exportTargets = exportTargetsByPkg.get(r.package_key) ?? new Set<string>();
    if (isNonOrphanEntryOrConvention(r.rel_path, exportTargets)) continue;

    items.push({
      packageKey: r.package_key,
      filePath: r.file_path,
      relPath: r.rel_path,
      framework: r.framework,
      lineCount: r.line_count ?? 0,
      ...(r.primary_symbol ? { primarySymbol: r.primary_symbol } : {}),
      reason: 'No incoming import, re-export, render, call, or state edge found from other workspace files.',
      confidence: 'medium',
    });
    if (items.length >= 50) break;
  }

  return items;
}
