import type { Database } from 'bun:sqlite';
import type {
  HealthSignalOptions,
  StateCouplingHotspotItem,
  StateCouplingSeverity,
} from './types';

const WRITE_EDGE_KINDS = new Set(['writes_state']);

/**
 * Detects shared mutable state / context god-objects where multiple distinct files
 * mutate the same store, state key, reactive singleton, or context, using O(E_state) SQL aggregation.
 * Read-only shared stores (e.g. useAuthStore read across many pages) and DI context providers
 * (`provides_context`) are intentionally excluded from write counts.
 */
export function computeStateCouplingHotspots(
  db: Database,
  packageKey?: string,
  options?: Pick<HealthSignalOptions, 'excludeMatcher'>
): StateCouplingHotspotItem[] {
  const rows = db
    .query(
      `SELECT
         p.package_key,
         e.target_name,
         e.edge_kind,
         f.rel_path,
         tf.path AS target_file_path,
         tf.rel_path AS target_rel_path
       FROM symbol_edges e
       JOIN files f ON f.id = e.source_file_id
       JOIN packages p ON p.id = f.package_id
       LEFT JOIN files tf ON tf.id = e.target_file_id
       WHERE e.target_name IS NOT NULL
         AND (e.target_file_id IS NULL OR e.source_file_id != e.target_file_id)
         AND e.edge_kind IN ('reads_state', 'writes_state', 'watches_state', 'provides_context', 'consumes_context')
         AND (? IS NULL OR p.package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    target_name: string;
    edge_kind: string;
    rel_path: string;
    target_file_path: string | null;
    target_rel_path: string | null;
  }>;

  if (rows.length === 0) return [];

  interface StateAggregate {
    packageKey: string;
    stateName: string;
    targetFilePath?: string;
    targetRelPath?: string;
    writerFiles: Set<string>;
    readerFiles: Set<string>;
    allFiles: Set<string>;
    writeEdgeCount: number;
    readEdgeCount: number;
  }

  const excludeMatcher = options?.excludeMatcher;
  const groups = new Map<string, StateAggregate>();

  for (const row of rows) {
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;
    const key = `${row.package_key}\0${row.target_name}`;
    let agg = groups.get(key);
    if (!agg) {
      agg = {
        packageKey: row.package_key,
        stateName: row.target_name,
        writerFiles: new Set(),
        readerFiles: new Set(),
        allFiles: new Set(),
        writeEdgeCount: 0,
        readEdgeCount: 0,
      };
      groups.set(key, agg);
    }
    if (!agg.targetFilePath && row.target_file_path) {
      agg.targetFilePath = row.target_file_path;
      agg.targetRelPath = row.target_rel_path ?? undefined;
    }
    agg.allFiles.add(row.rel_path);
    if (WRITE_EDGE_KINDS.has(row.edge_kind)) {
      agg.writerFiles.add(row.rel_path);
      agg.writeEdgeCount++;
    } else {
      agg.readerFiles.add(row.rel_path);
      agg.readEdgeCount++;
    }
  }

  const hotspots: StateCouplingHotspotItem[] = [];
  for (const agg of groups.values()) {
    const writerFileCount = agg.writerFiles.size;
    const readerFileCount = agg.readerFiles.size;
    const totalFileCount = agg.allFiles.size;

    if (writerFileCount < 2) continue;

    let severity: StateCouplingSeverity | null = null;
    if (writerFileCount >= 5) {
      severity = 'high';
    } else if (writerFileCount >= 3 || (writerFileCount >= 2 && totalFileCount >= 6)) {
      severity = 'medium';
    }
    if (!severity) continue;

    const sampleWriters = [...agg.writerFiles].sort().slice(0, 5);
    const reasons = [
      `State/context "${agg.stateName}" has ${writerFileCount} distinct writer/provider file(s) (${agg.writeEdgeCount} write edge(s)) and ${readerFileCount} reader/consumer file(s) across ${totalFileCount} total file(s).`,
    ];

    hotspots.push({
      packageKey: agg.packageKey,
      stateName: agg.stateName,
      ...(agg.targetFilePath ? { targetFilePath: agg.targetFilePath } : {}),
      ...(agg.targetRelPath ? { targetRelPath: agg.targetRelPath } : {}),
      writerFileCount,
      readerFileCount,
      totalFileCount,
      writeEdgeCount: agg.writeEdgeCount,
      readEdgeCount: agg.readEdgeCount,
      sampleWriters,
      severity,
      reasons,
    });
  }

  return hotspots
    .sort(
      (a, b) =>
        b.writerFileCount - a.writerFileCount ||
        b.totalFileCount - a.totalFileCount ||
        a.stateName.localeCompare(b.stateName) ||
        a.packageKey.localeCompare(b.packageKey)
    )
    .slice(0, 20);
}
