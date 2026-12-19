import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { readSourceFileSync } from '../../source-file';
import { computeCodeSimilarity } from './shared';
import type { DuplicateCandidateItem, HealthSignalOptions } from './types';

const GENERIC_SYMBOL_NAMES = new Set([
  'props', 'emit', 'emits', 'slots', 'data', 'state', 'loading', 'isLoading',
  'error', 'errors', 'route', 'router', 'store', 'toast', 'open', 'close',
  'submit', 'handleSubmit', 'handleClick', 'handleChange', 'handleClose',
  'reset', 'refresh', 'fetch', 'load', 'init', 'default', 'index', 'items',
  'list', 'columns', 'rows', 'form', 'model', 'value', 'modelValue', 'search',
  'query', 'filter', 'filters', 'page', 'limit', 'total', 'selected', 'active',
  'visible', 'disabled', 'pending', 'status', 'config', 'options', 'meta',
  'headers', 'params', 'name', 'title', 'label', 'type', 'container', 'wrapper',
  'isSubmitting', 'isOpen', 'isEditing', 'selectedId', 'activeTab',
]);

interface SymbolOccurrence {
  fileId: number;
  filePath: string;
  relPath: string;
  symbolKind: string;
  startOffset: number;
  endOffset: number;
}

const TYPE_ONLY_SYMBOL_KINDS = new Set(['interface', 'type', 'type_alias', 'enum']);

function buildDirectImportEdgeSet(db: Database, packageKey?: string): Set<string> {
  const rows = db
    .query(
      `SELECT DISTINCT se.source_file_id, se.target_file_id
       FROM symbol_edges se
       JOIN files sf ON sf.id = se.source_file_id
       JOIN packages p ON p.id = sf.package_id
       WHERE se.edge_kind IN ('imports', 'reexports')
         AND se.target_file_id IS NOT NULL
         AND (? IS NULL OR p.package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    source_file_id: number;
    target_file_id: number;
  }>;
  const set = new Set<string>();
  for (const r of rows) {
    set.add(`${r.source_file_id}->${r.target_file_id}`);
  }
  return set;
}

/**
 * 2-Tier cross-file duplication detector:
 * - Tier 1: Matches `(kind, name)` pairs within the same package using adaptive IDF frequency bounds.
 * - Tier 2: Verifies top candidates via normalized token similarity on symbol source slices,
 *           promoting verified structural matches to `confidence: 'high'`.
 */
export function computeDuplicateCandidates(
  db: Database,
  packageKey?: string,
  options?: Pick<HealthSignalOptions, 'excludeMatcher' | 'onDiagnostic'>
): DuplicateCandidateItem[] {
  const pkgCounts = db
    .query(
      `SELECT p.package_key, count(f.id) AS file_count
       FROM packages p
       LEFT JOIN files f ON f.package_id = p.id
       WHERE (? IS NULL OR p.package_key = ?)
       GROUP BY p.package_key`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_count: number;
  }>;
  const fileCountByPkg = new Map<string, number>(
    pkgCounts.map((r) => [r.package_key, r.file_count])
  );

  const symRows = db
    .query(
      `SELECT
         p.package_key,
         f.id AS file_id,
         f.path AS file_path,
         f.rel_path,
         s.kind AS symbol_kind,
         s.name AS symbol_name,
         s.start_offset,
         s.end_offset
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       JOIN packages p ON p.id = s.package_id
       WHERE s.kind NOT IN ('component', 'slot', 'prop')
         AND length(s.name) >= 4
         AND (? IS NULL OR p.package_key = ?)
       ORDER BY p.package_key ASC, f.rel_path ASC, s.name ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_id: number;
    file_path: string;
    rel_path: string;
    symbol_kind: string;
    symbol_name: string;
    start_offset: number;
    end_offset: number;
  }>;

  if (symRows.length === 0) return [];

  const excludeMatcher = options?.excludeMatcher;
  // Group by (packageKey, symbolKind, symbolName), deduplicating multiple declarations in the same file
  const byPkgKindName = new Map<string, Map<number, SymbolOccurrence>>();
  for (const row of symRows) {
    if (GENERIC_SYMBOL_NAMES.has(row.symbol_name)) continue;
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;
    const key = `${row.package_key}\0${row.symbol_kind}\0${row.symbol_name}`;
    let fileMap = byPkgKindName.get(key);
    if (!fileMap) {
      fileMap = new Map<number, SymbolOccurrence>();
      byPkgKindName.set(key, fileMap);
    }
    if (!fileMap.has(row.file_id)) {
      fileMap.set(row.file_id, {
        fileId: row.file_id,
        filePath: row.file_path,
        relPath: row.rel_path,
        symbolKind: row.symbol_kind,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
      });
    }
  }

  interface CandidatePair {
    packageKey: string;
    fileIds: [number, number];
    files: [string, string];
    relPaths: [string, string];
    sharedSymbols: Map<string, [SymbolOccurrence, SymbolOccurrence]>;
  }

  const pairMap = new Map<string, CandidatePair>();

  for (const [key, fileMap] of byPkgKindName.entries()) {
    const sep1 = key.indexOf('\0');
    const sep2 = key.indexOf('\0', sep1 + 1);
    const pkgKey = key.slice(0, sep1);
    const symName = key.slice(sep2 + 1);
    const pkgFiles = fileCountByPkg.get(pkgKey) ?? 10;
    const maxOccurrences = Math.min(6, Math.max(2, Math.ceil(pkgFiles * 0.25)));

    // Adaptive IDF cap: skip unique symbols or widespread package-level conventions
    if (fileMap.size < 2 || fileMap.size > maxOccurrences) continue;

    const occurrences = [...fileMap.values()];
    for (let i = 0; i < occurrences.length; i++) {
      for (let j = i + 1; j < occurrences.length; j++) {
        const a = occurrences[i]!;
        const b = occurrences[j]!;
        const [first, second] = a.relPath <= b.relPath ? [a, b] : [b, a];
        const pairKey = `${pkgKey}\0${first.fileId}\0${second.fileId}`;
        let pair = pairMap.get(pairKey);
        if (!pair) {
          pair = {
            packageKey: pkgKey,
            fileIds: [first.fileId, second.fileId],
            files: [first.filePath, second.filePath],
            relPaths: [first.relPath, second.relPath],
            sharedSymbols: new Map(),
          };
          pairMap.set(pairKey, pair);
        }
        if (!pair.sharedSymbols.has(symName)) {
          pair.sharedSymbols.set(symName, [first, second]);
        }
      }
    }
  }

  // Preload renders edges once into Map<fileId, Set<target_name>> to avoid N+1 SQL INTERSECT queries.
  const rendersByFile = new Map<number, Set<string>>();
  const renderRows = db
    .query(`SELECT DISTINCT source_file_id, target_name FROM symbol_edges WHERE edge_kind = 'renders'`)
    .all() as Array<{ source_file_id: number; target_name: string }>;
  for (const row of renderRows) {
    let set = rendersByFile.get(row.source_file_id);
    if (!set) {
      set = new Set();
      rendersByFile.set(row.source_file_id, set);
    }
    set.add(row.target_name);
  }
  const countSharedRenders = (fileA: number, fileB: number): number => {
    const setA = rendersByFile.get(fileA);
    const setB = rendersByFile.get(fileB);
    if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
    const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    let count = 0;
    for (const target of smaller) {
      if (larger.has(target)) count++;
    }
    return count;
  };

  // Tier 1 shortlist: >= 2 shared symbols, OR 1 shared symbol + >= 3 shared renders,
  // OR 1 substantial shared pure function/composable (>= 180 chars) verified by strict body similarity.
  const hasSubstantialCallable = (pair: CandidatePair): boolean => {
    for (const [occA, occB] of pair.sharedSymbols.values()) {
      if (
        (occA.symbolKind === 'function' || occA.symbolKind === 'composable' || occA.symbolKind === 'method') &&
        occA.endOffset - occA.startOffset >= 180 &&
        occB.endOffset - occB.startOffset >= 180
      ) {
        return true;
      }
    }
    return false;
  };

  const shortlist = [...pairMap.values()]
    .map((pair) => {
      const sharedRenderCount = countSharedRenders(pair.fileIds[0], pair.fileIds[1]);
      return { pair, sharedRenderCount };
    })
    .filter(
      ({ pair, sharedRenderCount }) =>
        pair.sharedSymbols.size >= 2 ||
        (pair.sharedSymbols.size >= 1 && sharedRenderCount >= 3) ||
        (pair.sharedSymbols.size === 1 && hasSubstantialCallable(pair))
    )
    .sort(
      (a, b) =>
        b.pair.sharedSymbols.size - a.pair.sharedSymbols.size ||
        b.sharedRenderCount - a.sharedRenderCount ||
        a.pair.relPaths[0].localeCompare(b.pair.relPaths[0])
    )
    .slice(0, 30);

  if (shortlist.length === 0) return [];

  // Tier 2 lightweight body similarity verification on top candidates
  const fileContentCache = new Map<string, string>();
  const readCached = (filePath: string): string => {
    let cached = fileContentCache.get(filePath);
    if (cached === undefined) {
      try {
        cached = existsSync(filePath) ? readSourceFileSync(filePath) : '';
      } catch (err) {
        options?.onDiagnostic?.({
          code: 'HEALTH_DUPLICATE_READ_FAILED',
          message: `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        });
        cached = '';
      }
      fileContentCache.set(filePath, cached);
    }
    return cached;
  };

  const directImportEdges = buildDirectImportEdgeSet(db, packageKey);
  const results: DuplicateCandidateItem[] = shortlist
    .map(({ pair, sharedRenderCount }) => {
      const sharedSymbols = [...pair.sharedSymbols.keys()].sort();
      const verifiedSimilarSymbols: string[] = [];

      const rawA = readCached(pair.files[0]);
      const rawB = readCached(pair.files[1]);
      const simThreshold = sharedSymbols.length === 1 && sharedRenderCount < 3 ? 0.8 : 0.65;
      if (rawA && rawB) {
        for (const symName of sharedSymbols) {
          const [occA, occB] = pair.sharedSymbols.get(symName)!;
          const sliceA = rawA.slice(occA.startOffset, occA.endOffset);
          const sliceB = rawB.slice(occB.startOffset, occB.endOffset);
          if (computeCodeSimilarity(sliceA, sliceB) >= simThreshold) {
            verifiedSimilarSymbols.push(symName);
          }
        }
      }

      // Guard against false positives on shared interface/adapter method names or shared UI primitives
      // when zero symbols pass body-similarity verification.
      if (verifiedSimilarSymbols.length === 0) {
        return null;
      }

      // Guard against false positives when every verified match is purely a type/interface/enum shape.
      const hasNonTypeVerified = verifiedSimilarSymbols.some((symName) => {
        const [occA, occB] = pair.sharedSymbols.get(symName)!;
        return !TYPE_ONLY_SYMBOL_KINDS.has(occA.symbolKind) || !TYPE_ONLY_SYMBOL_KINDS.has(occB.symbolKind);
      });
      if (!hasNonTypeVerified) {
        return null;
      }

      // Guard against thin facade delegation where one file directly imports/re-exports the other.
      const firstOcc = pair.sharedSymbols.get(verifiedSimilarSymbols[0]!)!;
      const fileIdA = firstOcc[0].fileId;
      const fileIdB = firstOcc[1].fileId;
      const isDirectFacadePair =
        directImportEdges.has(`${fileIdA}->${fileIdB}`) ||
        directImportEdges.has(`${fileIdB}->${fileIdA}`);
      if (isDirectFacadePair && sharedRenderCount === 0) {
        return null;
      }

      const confidence: 'high' | 'medium' =
        verifiedSimilarSymbols.length > 0 || (sharedSymbols.length >= 3 && sharedRenderCount >= 2)
          ? 'high'
          : 'medium';

      const verifiedNote =
        verifiedSimilarSymbols.length > 0
          ? `; ${verifiedSimilarSymbols.length} body-verified (${verifiedSimilarSymbols.slice(0, 3).join(', ')})`
          : '';
      const renderNote =
        sharedRenderCount > 0 ? ` + ${sharedRenderCount} shared rendered component(s)` : '';

      return {
        packageKey: pair.packageKey,
        files: pair.files,
        relPaths: pair.relPaths,
        sharedSymbols,
        verifiedSimilarSymbols,
        sharedRenderCount,
        confidence,
        reason: `Shares ${sharedSymbols.length} typed symbol(s) (${sharedSymbols.slice(0, 4).join(', ')})${renderNote}${verifiedNote}.`,
      } satisfies DuplicateCandidateItem;
    })
    .filter((item): item is DuplicateCandidateItem => item !== null);

  return results
    .sort(
      (a, b) =>
        (a.confidence === b.confidence ? 0 : a.confidence === 'high' ? -1 : 1) ||
        b.verifiedSimilarSymbols.length - a.verifiedSimilarSymbols.length ||
        b.sharedSymbols.length - a.sharedSymbols.length ||
        b.sharedRenderCount - a.sharedRenderCount ||
        a.relPaths[0].localeCompare(b.relPaths[0])
    )
    .slice(0, 20);
}
