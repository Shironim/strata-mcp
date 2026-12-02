import type { Database } from 'bun:sqlite';
import { existsSync, readFileSync } from 'node:fs';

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

export interface ExtractionCandidateItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  componentName: string;
  lineCount: number;
  templateLines: number;
  symbolCount: number;
  renderedComponentCount: number;
  dialogRenderCount: number;
  inlineHttpCount: number;
  score: number;
  severity: 'high' | 'medium';
  reasons: string[];
}

export interface DuplicateCandidateItem {
  packageKey: string;
  files: [string, string];
  relPaths: [string, string];
  sharedSymbols: string[];
  verifiedSimilarSymbols: string[];
  sharedRenderCount: number;
  confidence: 'high' | 'medium';
  reason: string;
}

const COMPOUND_SUBPART_SUFFIXES = [
  'ScrollDownButton',
  'ScrollUpButton',
  'Description',
  'Separator',
  'Viewport',
  'Content',
  'Trigger',
  'Overlay',
  'Caption',
  'Header',
  'Footer',
  'Portal',
  'Action',
  'Cancel',
  'Title',
  'Close',
  'Label',
  'Group',
  'Body',
  'Item',
  'List',
  'Head',
  'Cell',
  'Row',
] as const;

const OVERLAY_ROOT_RE = /(?:Dialog|Modal|Sheet|Drawer)$/;

/**
 * Returns true when a rendered component name is a compound UI primitive sub-part
 * (e.g. `DialogContent`, `DialogHeader`, `SheetTrigger`, `TableRow`, `CardFooter`).
 */
export function isCompoundSubPart(name: string): boolean {
  for (const suffix of COMPOUND_SUBPART_SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      const prefix = name.slice(0, -suffix.length);
      if (/^[A-Z][A-Za-z0-9]*$/.test(prefix)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Collapses compound UI sub-parts to their root family name (e.g. `DialogContent` -> `Dialog`,
 * `TableCell` -> `Table`) so UI fan-out metrics are not inflated by Radix/shadcn/Headless UI parts.
 */
export function collapseCompoundFamily(name: string): string {
  for (const suffix of COMPOUND_SUBPART_SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      const prefix = name.slice(0, -suffix.length);
      if (/^[A-Z][A-Za-z0-9]*$/.test(prefix)) {
        return prefix;
      }
    }
  }
  return name;
}

/**
 * Returns true when a rendered component represents an overlay/dialog root
 * rather than a compound sub-part like `DialogContent` or `SheetHeader`.
 */
export function isOverlayRootComponent(name: string): boolean {
  if (isCompoundSubPart(name)) return false;
  return OVERLAY_ROOT_RE.test(name);
}

/**
 * Normalizes a symbol source slice by stripping comments and collapsing whitespace
 * so structurally identical declarations can be verified across files.
 */
export function normalizeCodeForSimilarity(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeNormalized(norm: string): Set<string> {
  const tokens = norm.match(/[A-Za-z_$][A-Za-z0-9_$]*|\d+|'[^']*'|"[^"]*"/g) ?? [];
  return new Set(tokens);
}

/**
 * Computes token-level Jaccard similarity between two normalized symbol bodies.
 * Returns 1 for exact normalized matches and 0 when either slice is trivially short.
 */
export function computeCodeSimilarity(rawA: string, rawB: string): number {
  const normA = normalizeCodeForSimilarity(rawA);
  const normB = normalizeCodeForSimilarity(rawB);
  if (normA.length < 24 || normB.length < 24) return 0;
  if (normA === normB) return 1;

  const setA = tokenizeNormalized(normA);
  const setB = tokenizeNormalized(normB);
  if (setA.size < 4 || setB.size < 4) return 0;

  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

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

export type ExtractionSortBy = 'score' | 'lines' | 'templateLines' | 'fanOut';

export interface HealthSignalOptions {
  excludeMatcher?: (relPath: string) => boolean;
  sortBy?: ExtractionSortBy;
}

/**
 * Computes multi-signal component extraction candidates across all supported frameworks
 * (Vue, Nuxt, React, Next.js, Svelte, Astro) using only indexed SQLite data.
 */
export function computeExtractionCandidates(
  db: Database,
  packageKey?: string,
  options?: HealthSignalOptions
): ExtractionCandidateItem[] {
  const compRows = db
    .query(
      `SELECT
         p.package_key,
         f.id AS file_id,
         f.path AS file_path,
         f.rel_path,
         s.name AS component_name,
         MAX(f.line_count, s.end_line - s.start_line + 1) AS line_count,
         f.template_lines AS template_lines,
         (
           SELECT count(*) FROM symbols s2
           WHERE s2.file_id = f.id AND s2.kind NOT IN ('component', 'slot', 'prop')
         ) AS symbol_count,
         (
           SELECT count(*) FROM symbol_edges he
           WHERE he.source_file_id = f.id AND he.edge_kind = 'outbound_http'
         ) AS inline_http_count
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       JOIN packages p ON p.id = s.package_id
       WHERE s.kind = 'component'
         AND (? IS NULL OR p.package_key = ?)
       ORDER BY MAX(f.line_count, s.end_line - s.start_line + 1) DESC, p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_id: number;
    file_path: string;
    rel_path: string;
    component_name: string;
    line_count: number;
    template_lines: number;
    symbol_count: number;
    inline_http_count: number;
  }>;

  if (compRows.length === 0) return [];

  // Query all render edges (not DISTINCT) so multiple inline overlays (e.g. 6 <Dialog> blocks) are counted accurately
  const renderRows = db
    .query(
      `SELECT e.source_file_id AS file_id, e.target_name
       FROM symbol_edges e
       JOIN files f ON f.id = e.source_file_id
       JOIN packages p ON p.id = f.package_id
       WHERE e.edge_kind = 'renders'
         AND e.target_name IS NOT NULL
         AND (? IS NULL OR p.package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    file_id: number;
    target_name: string;
  }>;

  const rendersByFile = new Map<number, string[]>();
  for (const r of renderRows) {
    let list = rendersByFile.get(r.file_id);
    if (!list) {
      list = [];
      rendersByFile.set(r.file_id, list);
    }
    list.push(r.target_name);
  }

  const excludeMatcher = options?.excludeMatcher;
  const candidates: ExtractionCandidateItem[] = [];

  for (const row of compRows) {
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;

    const rawRenders = rendersByFile.get(row.file_id) ?? [];
    const families = new Set<string>();
    const overlayRootNames = new Set<string>();
    let overlayInstanceCount = 0;
    for (const target of rawRenders) {
      families.add(collapseCompoundFamily(target));
      if (isOverlayRootComponent(target)) {
        overlayRootNames.add(target);
        overlayInstanceCount++;
      }
    }

    const renderedComponentCount = families.size;
    const dialogRenderCount = overlayInstanceCount;
    const templateLines = row.template_lines ?? 0;
    const reasons: string[] = [];
    let score = 0;

    if (row.line_count > 1000) {
      score += 5;
      reasons.push(`Monolithic component (${row.line_count} lines > 1000)`);
    } else if (row.line_count > 700) {
      score += 4;
      reasons.push(`Very large component (${row.line_count} lines > 700)`);
    } else if (row.line_count > 500) {
      score += 3;
      reasons.push(`Very large component (${row.line_count} lines > 500)`);
    } else if (
      row.line_count > 300 &&
      (row.symbol_count >= 8 || (templateLines >= 300 && (renderedComponentCount >= 3 || dialogRenderCount >= 1)))
    ) {
      score += 2;
      reasons.push(
        row.symbol_count >= 8
          ? `Large component with substantial logic (${row.line_count} lines, ${row.symbol_count} local symbols)`
          : `Large interactive template component (${row.line_count} lines, ${templateLines} template lines)`
      );
    }

    if (templateLines >= 600 && (renderedComponentCount >= 2 || dialogRenderCount >= 1 || row.symbol_count >= 4)) {
      score += 3;
      reasons.push(`Massive template block (${templateLines} lines) — candidate for child component extraction`);
    } else if (templateLines >= 350 && (renderedComponentCount >= 3 || dialogRenderCount >= 1)) {
      score += 2;
      reasons.push(`Large template block (${templateLines} lines) — candidate for child component extraction`);
    }

    if (row.symbol_count >= 15) {
      score += 2;
      reasons.push(`High local symbol density (${row.symbol_count} symbols) — candidate for composable/hook extraction`);
    }

    if (renderedComponentCount >= 12) {
      score += 2;
      reasons.push(`High UI fan-out (renders ${renderedComponentCount} distinct component families)`);
    }

    if (row.inline_http_count >= 3) {
      score += 2;
      reasons.push(`Mixes UI with ${row.inline_http_count} inline HTTP calls — candidate for data-layer extraction`);
    }

    if (dialogRenderCount >= 3) {
      score += 2;
      reasons.push(
        `Renders ${dialogRenderCount} inline overlay/dialog instances (${[...overlayRootNames].slice(0, 4).join(', ')})`
      );
    }

    if (score < 2) continue;

    candidates.push({
      packageKey: row.package_key,
      filePath: row.file_path,
      relPath: row.rel_path,
      componentName: row.component_name,
      lineCount: row.line_count,
      templateLines,
      symbolCount: row.symbol_count,
      renderedComponentCount,
      dialogRenderCount,
      inlineHttpCount: row.inline_http_count,
      score,
      severity: score >= 4 ? 'high' : 'medium',
      reasons,
    });
  }

  const sortBy = options?.sortBy ?? 'score';
  const compare = (a: ExtractionCandidateItem, b: ExtractionCandidateItem): number => {
    if (sortBy === 'lines') {
      return b.lineCount - a.lineCount || b.score - a.score || a.relPath.localeCompare(b.relPath);
    }
    if (sortBy === 'templateLines') {
      return b.templateLines - a.templateLines || b.lineCount - a.lineCount || a.relPath.localeCompare(b.relPath);
    }
    if (sortBy === 'fanOut') {
      return b.renderedComponentCount - a.renderedComponentCount || b.score - a.score || a.relPath.localeCompare(b.relPath);
    }
    return (
      b.score - a.score ||
      b.lineCount - a.lineCount ||
      b.templateLines - a.templateLines ||
      b.symbolCount - a.symbolCount ||
      a.relPath.localeCompare(b.relPath)
    );
  };

  return candidates.sort(compare).slice(0, 25);
}

interface SymbolOccurrence {
  fileId: number;
  filePath: string;
  relPath: string;
  startOffset: number;
  endOffset: number;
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
  options?: Pick<HealthSignalOptions, 'excludeMatcher'>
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

  const sharedRenderStmt = db.prepare(
    `SELECT count(*) AS cnt FROM (
       SELECT DISTINCT target_name FROM symbol_edges WHERE source_file_id = ? AND edge_kind = 'renders'
       INTERSECT
       SELECT DISTINCT target_name FROM symbol_edges WHERE source_file_id = ? AND edge_kind = 'renders'
     )`
  );

  // Tier 1 shortlist: >= 2 shared (kind, name) symbols OR (1 shared symbol + >= 3 shared renders)
  const shortlist = [...pairMap.values()]
    .map((pair) => {
      const renderRow = sharedRenderStmt.get(pair.fileIds[0], pair.fileIds[1]) as { cnt: number } | null;
      const sharedRenderCount = renderRow?.cnt ?? 0;
      return { pair, sharedRenderCount };
    })
    .filter(({ pair, sharedRenderCount }) => pair.sharedSymbols.size >= 2 || (pair.sharedSymbols.size >= 1 && sharedRenderCount >= 3))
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
      cached = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
      fileContentCache.set(filePath, cached);
    }
    return cached;
  };

  const results: DuplicateCandidateItem[] = shortlist.map(({ pair, sharedRenderCount }) => {
    const sharedSymbols = [...pair.sharedSymbols.keys()].sort();
    const verifiedSimilarSymbols: string[] = [];

    const rawA = readCached(pair.files[0]);
    const rawB = readCached(pair.files[1]);
    if (rawA && rawB) {
      for (const symName of sharedSymbols) {
        const [occA, occB] = pair.sharedSymbols.get(symName)!;
        const sliceA = rawA.slice(occA.startOffset, occA.endOffset);
        const sliceB = rawB.slice(occB.startOffset, occB.endOffset);
        if (computeCodeSimilarity(sliceA, sliceB) >= 0.65) {
          verifiedSimilarSymbols.push(symName);
        }
      }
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
    };
  });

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
