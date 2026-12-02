import type { Database } from 'bun:sqlite';
import type { CouplingHotspotItem, CouplingHotspotRole, HealthSignalOptions } from './types';

/**
 * Identifies high-fan-in / high-fan-out coupling hotspots across all module types
 * (components, composables, hooks, stores, utilities) using O(V + E) SQL aggregations.
 */
export function computeCouplingHotspots(
  db: Database,
  packageKey?: string,
  options?: Pick<HealthSignalOptions, 'excludeMatcher'>
): CouplingHotspotItem[] {
  const fileRows = db
    .query(
      `SELECT
         f.id AS file_id,
         p.package_key,
         f.path AS file_path,
         f.rel_path,
         f.framework,
         f.line_count,
         (
           SELECT count(*) FROM symbols s
           WHERE s.file_id = f.id AND s.kind NOT IN ('slot', 'prop')
         ) AS symbol_count,
         (
           SELECT s.name FROM symbols s
           WHERE s.file_id = f.id
           ORDER BY CASE s.kind WHEN 'component' THEN 0 ELSE 1 END,
                    s.is_default DESC, s.is_exported DESC, s.start_offset ASC
           LIMIT 1
         ) AS primary_symbol
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE (? IS NULL OR p.package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    file_id: number;
    package_key: string;
    file_path: string;
    rel_path: string;
    framework: string;
    line_count: number;
    symbol_count: number;
    primary_symbol: string | null;
  }>;

  if (fileRows.length === 0) return [];

  const fanInRows = db
    .query(
      `SELECT e.target_file_id AS file_id, count(DISTINCT e.source_file_id) AS cnt
       FROM symbol_edges e
       JOIN files tf ON tf.id = e.target_file_id
       JOIN packages tp ON tp.id = tf.package_id
       WHERE e.target_file_id IS NOT NULL
         AND e.source_file_id != e.target_file_id
         AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls')
         AND (? IS NULL OR tp.package_key = ?)
       GROUP BY e.target_file_id`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{ file_id: number; cnt: number }>;

  const fanOutRows = db
    .query(
      `SELECT e.source_file_id AS file_id, count(DISTINCT e.target_file_id) AS cnt
       FROM symbol_edges e
       JOIN files sf ON sf.id = e.source_file_id
       JOIN packages sp ON sp.id = sf.package_id
       WHERE e.target_file_id IS NOT NULL
         AND e.source_file_id != e.target_file_id
         AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls')
         AND (? IS NULL OR sp.package_key = ?)
       GROUP BY e.source_file_id`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{ file_id: number; cnt: number }>;

  const fanInByFile = new Map<number, number>(fanInRows.map((r) => [r.file_id, r.cnt]));
  const fanOutByFile = new Map<number, number>(fanOutRows.map((r) => [r.file_id, r.cnt]));

  const excludeMatcher = options?.excludeMatcher;
  const hotspots: CouplingHotspotItem[] = [];

  for (const row of fileRows) {
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;
    const fanIn = fanInByFile.get(row.file_id) ?? 0;
    const fanOut = fanOutByFile.get(row.file_id) ?? 0;

    let role: CouplingHotspotRole | null = null;
    if (fanIn >= 6 && fanOut >= 6) {
      role = 'god-hub';
    } else if (fanIn >= 8) {
      role = 'high-fan-in';
    } else if (fanOut >= 8) {
      role = 'high-fan-out';
    }
    if (!role) continue;

    const totalDegree = fanIn + fanOut;
    const instability = totalDegree > 0 ? Number((fanOut / totalDegree).toFixed(2)) : 0;
    const reasons: string[] = [];
    if (role === 'god-hub') {
      reasons.push(
        `Coupling hub with both high fan-in (${fanIn} dependents) and high fan-out (${fanOut} dependencies)`
      );
    } else if (role === 'high-fan-in') {
      reasons.push(`High blast-radius module imported/used by ${fanIn} distinct workspace files`);
    } else {
      reasons.push(`High outbound coupling depending on ${fanOut} distinct workspace files (instability=${instability})`);
    }

    hotspots.push({
      packageKey: row.package_key,
      filePath: row.file_path,
      relPath: row.rel_path,
      framework: row.framework,
      lineCount: row.line_count ?? 0,
      symbolCount: row.symbol_count ?? 0,
      fanIn,
      fanOut,
      instability,
      role,
      ...(row.primary_symbol ? { primarySymbol: row.primary_symbol } : {}),
      reasons,
    });
  }

  return hotspots
    .sort(
      (a, b) =>
        b.fanIn + b.fanOut - (a.fanIn + a.fanOut) ||
        b.fanIn - a.fanIn ||
        a.relPath.localeCompare(b.relPath)
    )
    .slice(0, 25);
}
