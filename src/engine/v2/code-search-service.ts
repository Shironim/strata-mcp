import { escapePathForSqlLike } from '../path-resolver';
import { readFile } from 'node:fs/promises';
import { checkAnalysisCancelled } from '../analysis-context';
import { readSourceFile } from '../source-file';
import { lineStarts, positionFromLineStarts } from '../../utils/source-position';
import {
  createQueryEnvelope,
  paginateItems,
  type DiagnosticRecord,
  type QueryEnvelope,
  type ServiceRuntimeOptions,
} from './contracts';
import { ValidationError } from './errors';
import { normalizeRelPrefix, openSyncedWorkspaceDb } from './service-context';
import { formatSourceRef, shortHashFromFull } from './source-ref';
import { stripLazyComponentPrefix } from './graph-linker-helpers';

const TEXT_READ_BATCH_SIZE = 32;

function extractLineSnippet(raw: string, starts: readonly number[], line: number): string {
  const start = starts[line - 1] ?? 0;
  const nextStart = line < starts.length ? starts[line]! : raw.length;
  const end = nextStart > start && raw.charCodeAt(nextStart - 1) === 10 ? nextStart - 1 : nextStart;
  return raw.slice(start, end).trim().slice(0, 140);
}

export type CodeSearchKind = 'symbol' | 'componentUsage' | 'propUsage' | 'text';

export interface SearchCodeRequest extends ServiceRuntimeOptions {
  workspaceRoot: string;
  query: string;
  kind?: CodeSearchKind;
  symbolKinds?: string[];
  packageKey?: string;
  pathPrefix?: string;
  caseSensitive?: boolean;
  regex?: boolean;
  aggregateOnly?: boolean;
  limit?: number;
  cursor?: string;
}

export interface CodeSearchMatchItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  line: number;
  column: number;
  kind: string;
  name: string;
  snippet: string;
  symbolId?: string;
  ownerSymbolId?: string;
  ownerName?: string;
  targetSymbolId?: string;
  targetFilePath?: string;
  targetRelPath?: string;
  sourceRef: string;
}

export interface CodeSearchAggregateFileItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  hits: number;
}

export interface CodeSearchAggregateSummary {
  totalHits: number;
  totalFiles: number;
  topFiles: CodeSearchAggregateFileItem[];
}

export interface CodeSearchResultData {
  kind: CodeSearchKind;
  matches: CodeSearchMatchItem[];
  summary?: CodeSearchAggregateSummary;
}

const VALID_SEARCH_KINDS = new Set<CodeSearchKind>(['symbol', 'componentUsage', 'propUsage', 'text']);

function buildAggregateSummary(
  rows: ReadonlyArray<{ package_key: string; file_path: string; rel_path: string }>,
  topLimit: number
): CodeSearchAggregateSummary {
  const byFile = new Map<string, CodeSearchAggregateFileItem>();
  for (const r of rows) {
    const existing = byFile.get(r.file_path);
    if (existing) {
      existing.hits++;
    } else {
      byFile.set(r.file_path, {
        packageKey: r.package_key,
        filePath: r.file_path,
        relPath: r.rel_path,
        hits: 1,
      });
    }
  }
  const topFiles = [...byFile.values()]
    .sort((a, b) => b.hits - a.hits || a.relPath.localeCompare(b.relPath))
    .slice(0, topLimit);
  return {
    totalHits: rows.length,
    totalFiles: byFile.size,
    topFiles,
  };
}

function sanitizeFtsQuery(raw: string): string {
  const cleaned = raw.trim().replace(/['"`*():^]/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term}"*`)
    .join(' ');
}

/**
 * Code Discovery Service (In-Process, Zero ast-grep):
 * Uses SQLite FTS5 for instant workspace symbol search and indexed graph/text scanning
 * for component usage, prop usage, and scoped literal text search.
 */
// Case folding can expand a source character (for example İ becomes i + combining dot).
function buildLowercaseOffsets(source: string): number[] {
  const offsets: number[] = [];
  let sourceOffset = 0;
  for (const character of source) {
    const length = character.toLowerCase().length;
    for (let i = 0; i < length; i++) {
      offsets.push(sourceOffset + Math.min(i, character.length - 1));
    }
    sourceOffset += character.length;
  }
  return offsets;
}

export async function searchCode(
  request: SearchCodeRequest
): Promise<QueryEnvelope<CodeSearchResultData>> {
  checkAnalysisCancelled();
  const query = request.query?.trim();
  if (!query) {
    throw new ValidationError('searchCode requires a non-empty query string.');
  }

  const kind: CodeSearchKind = request.kind ?? 'symbol';
  if (!VALID_SEARCH_KINDS.has(kind)) {
    throw new ValidationError(
      `Invalid search kind "${String(kind)}". Expected one of: symbol, componentUsage, propUsage, text.`
    );
  }

  const caseSensitive = Boolean(request.caseSensitive);
  const useRegex = Boolean(request.regex);
  const aggregateOnly = Boolean(request.aggregateOnly);

  let compiledRegex: RegExp | null = null;
  if (useRegex) {
    if (kind !== 'text') {
      throw new ValidationError('regex=true is only supported when kind="text".');
    }
    if (query.length > 256) {
      throw new ValidationError('Regex pattern exceeds maximum allowed length (256 chars).');
    }
    if (/(\([^)]*[+*][^)]*\)[+*]|\([^)]*\|[^)]*\)[+*]{2,})/.test(query)) {
      throw new ValidationError('Unsafe regex pattern rejected (nested quantifier may cause catastrophic backtracking).');
    }
    try {
      compiledRegex = new RegExp(query, caseSensitive ? 'g' : 'gi');
    } catch (err) {
      throw new ValidationError(
        `Invalid regex pattern "${query}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const { absRoot, effectivePackageKey, db, workspaceRevision } = await openSyncedWorkspaceDb(
    request.workspaceRoot,
    {
      db: request.db,
      dbFilename: request.dbFilename,
      skipSync: request.skipSync,
      packageKey: request.packageKey,
      syncPackageScoped: true,
      expectedRevision: request.expectedRevision,
      semanticPool: request.semanticPool,
      syncCoordinator: request.syncCoordinator,
    }
  );

  const limit = request.limit ?? 30;
  const prefix = escapePathForSqlLike(normalizeRelPrefix(request.pathPrefix));
  const scope = effectivePackageKey ? `${absRoot} (package: ${effectivePackageKey})` : absRoot;
  const diagnostics: DiagnosticRecord[] = [];

  if (kind === 'symbol') {
    const ftsExpr = sanitizeFtsQuery(query);
    const rows = ftsExpr
      ? (db
          .query(
            `SELECT s.symbol_uid, s.name, s.kind, s.signature, s.start_line, s.start_offset, s.end_offset,
                    f.path AS file_path, f.rel_path, f.content_hash, p.package_key
             FROM symbols_fts fts
             JOIN symbols s ON s.id = fts.rowid
             JOIN files f ON f.id = s.file_id
             JOIN packages p ON p.id = s.package_id
             WHERE symbols_fts MATCH ?
               AND (? IS NULL OR p.package_key = ?)
               AND (? IS NULL OR f.rel_path LIKE ? || '%' ESCAPE '!')
             ORDER BY bm25(symbols_fts), p.package_key ASC, f.rel_path ASC`
          )
          .all(ftsExpr, effectivePackageKey ?? null, effectivePackageKey ?? null, prefix, prefix) as Array<{
          symbol_uid: string;
          name: string;
          kind: string;
          signature: string | null;
          start_line: number;
          start_offset: number;
          end_offset: number;
          file_path: string;
          rel_path: string;
          content_hash: string;
          package_key: string;
        }>)
      : [];

    const kindFilter = request.symbolKinds?.length ? new Set(request.symbolKinds) : null;
    const filteredByKind = kindFilter ? rows.filter((r) => kindFilter.has(r.kind)) : rows;
    const filtered = caseSensitive
      ? filteredByKind.filter((r) => r.name.includes(query) || (r.signature ?? '').includes(query))
      : filteredByKind;

    if (aggregateOnly) {
      return createQueryEnvelope({
        scope,
        verification: 'graph',
        ...(workspaceRevision ? { workspaceRevision } : {}),
        data: {
          kind,
          matches: [],
          summary: buildAggregateSummary(filtered, limit),
        },
        omissions: [],
        diagnostics,
      });
    }

    const { page: pagedRows, pagination } = paginateItems(
      filtered,
      limit,
      request.cursor,
      workspaceRevision,
      diagnostics
    );
    const page: CodeSearchMatchItem[] = pagedRows.map((r) => ({
      packageKey: r.package_key,
      filePath: r.file_path,
      relPath: r.rel_path,
      line: r.start_line,
      column: 1,
      kind: r.kind,
      name: r.name,
      snippet: r.signature ?? r.name,
      symbolId: r.symbol_uid,
      sourceRef: formatSourceRef(
        r.file_path,
        shortHashFromFull(r.content_hash),
        r.start_offset,
        r.end_offset
      ),
    }));

    return createQueryEnvelope({
      scope,
      verification: 'graph',
      ...(workspaceRevision ? { workspaceRevision } : {}),
      data: { kind, matches: page },
      pagination,
      omissions: [],
      diagnostics,
    });
  }

  if (kind === 'componentUsage' || kind === 'propUsage') {
    const pascalQuery = query.includes('-')
      ? query
          .split('-')
          .filter(Boolean)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join('')
      : query;

    const strippedQuery = stripLazyComponentPrefix(pascalQuery) ?? pascalQuery;
    const lazyQuery = strippedQuery.startsWith('Lazy') ? strippedQuery : `Lazy${strippedQuery}`;
    const compNameCandidates = Array.from(new Set([query, pascalQuery, strippedQuery, lazyQuery]));
    const placeholders = compNameCandidates.map(() => '?').join(', ');
    const colCmp = caseSensitive ? '' : ' COLLATE NOCASE';

    const compNameClause =
      kind === 'componentUsage'
        ? `(e.target_name IN (${compNameCandidates.map(() => `?${colCmp}`).join(', ')}) OR ts.name IN (${placeholders.split(', ').map(() => `?${colCmp}`).join(', ')}))`
        : `(e.target_name = ?${colCmp} OR e.target_name = ?${colCmp})`;

    const rows =
      kind === 'componentUsage'
        ? (db
            .query(
              `SELECT e.target_name, e.line_number, e.start_offset, e.end_offset, e.payload_json,
                      f.path AS file_path, f.rel_path, f.content_hash, p.package_key,
                      ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name,
                      ts.symbol_uid AS target_symbol_uid, tf.path AS target_file_path, tf.rel_path AS target_rel_path
               FROM symbol_edges e
               JOIN files f ON f.id = e.source_file_id
               JOIN packages p ON p.id = f.package_id
               LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
               LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
               LEFT JOIN files tf ON tf.id = e.target_file_id
               WHERE e.edge_kind = 'renders'
                 AND ${compNameClause}
                 AND (? IS NULL OR p.package_key = ?)
                 AND (? IS NULL OR f.rel_path LIKE ? || '%' ESCAPE '!')
               ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
            )
            .all(
              ...compNameCandidates,
              ...compNameCandidates,
              effectivePackageKey ?? null,
              effectivePackageKey ?? null,
              prefix,
              prefix
            ) as Array<{
            target_name: string;
            line_number: number;
            start_offset: number;
            end_offset: number;
            payload_json: string | null;
            file_path: string;
            rel_path: string;
            content_hash: string;
            package_key: string;
            owner_symbol_uid: string | null;
            owner_name: string | null;
            target_symbol_uid: string | null;
            target_file_path: string | null;
            target_rel_path: string | null;
          }>)
        : (db
            .query(
              `SELECT e.target_name, e.line_number, e.start_offset, e.end_offset, e.payload_json,
                      f.path AS file_path, f.rel_path, f.content_hash, p.package_key,
                      ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name,
                      ts.symbol_uid AS target_symbol_uid, tf.path AS target_file_path, tf.rel_path AS target_rel_path
               FROM symbol_edges e
               JOIN files f ON f.id = e.source_file_id
               JOIN packages p ON p.id = f.package_id
               LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
               LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
               LEFT JOIN files tf ON tf.id = e.target_file_id
               WHERE e.edge_kind = 'renders'
                 AND e.payload_json LIKE '%' || ? || '%'
                 AND (? IS NULL OR p.package_key = ?)
                 AND (? IS NULL OR f.rel_path LIKE ? || '%' ESCAPE '!')
               ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
            )
            .all(query, effectivePackageKey ?? null, effectivePackageKey ?? null, prefix, prefix) as Array<{
            target_name: string;
            line_number: number;
            start_offset: number;
            end_offset: number;
            payload_json: string | null;
            file_path: string;
            rel_path: string;
            content_hash: string;
            package_key: string;
            owner_symbol_uid: string | null;
            owner_name: string | null;
            target_symbol_uid: string | null;
            target_file_path: string | null;
            target_rel_path: string | null;
          }>);

    const hitRows =
      kind === 'componentUsage'
        ? rows
        : rows.filter((r) => {
            if (!r.payload_json || !r.payload_json.includes(query)) return false;
            const payload = JSON.parse(r.payload_json) as { props?: string[]; events?: string[] };
            return (payload.props ?? []).includes(query) || (payload.events ?? []).includes(query);
          });

    if (aggregateOnly) {
      return createQueryEnvelope({
        scope,
        verification: 'graph',
        ...(workspaceRevision ? { workspaceRevision } : {}),
        data: {
          kind,
          matches: [],
          summary: buildAggregateSummary(hitRows, limit),
        },
        omissions: [],
        diagnostics,
      });
    }

    const { page: pagedRows, pagination } = paginateItems(
      hitRows,
      limit,
      request.cursor,
      workspaceRevision,
      diagnostics
    );
    const linesCache = new Map<string, { lines: string[]; starts: number[]; length: number }>();
    const page: CodeSearchMatchItem[] = [];
    for (const r of pagedRows) {
      checkAnalysisCancelled();
      let cached = linesCache.get(r.file_path);
      if (!cached) {
        let raw = '';
        try {
          raw = await readSourceFile(r.file_path);
        } catch (err) {
          checkAnalysisCancelled();
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        cached = {
          lines: raw ? raw.split('\n') : [],
          starts: raw ? lineStarts(raw) : [0],
          length: raw.length,
        };
        linesCache.set(r.file_path, cached);
      }
      const lineText =
        cached.lines.length > 0 ? (cached.lines[r.line_number - 1] ?? '').trim().slice(0, 140) : r.target_name;
      const column =
        cached.length > 0 && r.start_offset >= 0 && r.start_offset <= cached.length
          ? positionFromLineStarts(cached.starts, r.start_offset).column
          : 1;
      page.push({
        packageKey: r.package_key,
        filePath: r.file_path,
        relPath: r.rel_path,
        line: r.line_number,
        column,
        kind,
        name: kind === 'componentUsage' ? r.target_name : `${r.target_name}#${query}`,
        snippet: lineText,
        ...(r.owner_symbol_uid ? { ownerSymbolId: r.owner_symbol_uid } : {}),
        ...(r.owner_name ? { ownerName: r.owner_name } : {}),
        ...(r.target_symbol_uid ? { targetSymbolId: r.target_symbol_uid } : {}),
        ...(r.target_file_path ? { targetFilePath: r.target_file_path } : {}),
        ...(r.target_rel_path ? { targetRelPath: r.target_rel_path } : {}),
        sourceRef: formatSourceRef(
          r.file_path,
          shortHashFromFull(r.content_hash),
          r.start_offset,
          r.end_offset
        ),
      });
    }

    return createQueryEnvelope({
      scope,
      verification: 'graph',
      ...(workspaceRevision ? { workspaceRevision } : {}),
      data: { kind, matches: page },
      pagination,
      omissions: [],
      diagnostics,
    });
  }

  // kind === 'text': scoped literal search over indexed frontend files
  const fileRows = db
    .query(
      `SELECT f.path AS file_path, f.rel_path, f.content_hash, p.package_key
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE (? IS NULL OR p.package_key = ?)
         AND (? IS NULL OR f.rel_path LIKE ? || '%' ESCAPE '!')
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(effectivePackageKey ?? null, effectivePackageKey ?? null, prefix, prefix) as Array<{
    file_path: string;
    rel_path: string;
    content_hash: string;
    package_key: string;
  }>;

  const matches: CodeSearchMatchItem[] = [];
  const lowerQuery = query.toLowerCase();

  if (aggregateOnly) {
    let totalHits = 0;
    const fileHits: CodeSearchAggregateFileItem[] = [];

    for (let i = 0; i < fileRows.length; i += TEXT_READ_BATCH_SIZE) {
      const batch = fileRows.slice(i, i + TEXT_READ_BATCH_SIZE);
      const contents = await Promise.all(
        batch.map((file) => readFile(file.file_path, 'utf8').catch(() => null))
      );

      for (let j = 0; j < batch.length; j++) {
        const raw = contents[j];
        if (raw === null || raw === undefined) continue;
        const file = batch[j]!;
        let hitsInFile = 0;

        if (compiledRegex) {
          compiledRegex.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = compiledRegex.exec(raw)) !== null) {
            hitsInFile++;
            if (m[0].length === 0) {
              compiledRegex.lastIndex++;
            }
          }
        } else {
          const haystack = caseSensitive ? raw : raw.toLowerCase();
          const needle = caseSensitive ? query : lowerQuery;
          let idx = haystack.indexOf(needle);
          while (idx !== -1) {
            hitsInFile++;
            idx = haystack.indexOf(needle, idx + needle.length);
          }
        }

        if (hitsInFile > 0) {
          totalHits += hitsInFile;
          fileHits.push({
            packageKey: file.package_key,
            filePath: file.file_path,
            relPath: file.rel_path,
            hits: hitsInFile,
          });
        }
      }
    }

    const topFiles = fileHits
      .sort((a, b) => b.hits - a.hits || a.relPath.localeCompare(b.relPath))
      .slice(0, limit);

    return createQueryEnvelope({
      scope,
      verification: 'graph',
      ...(workspaceRevision ? { workspaceRevision } : {}),
      data: {
        kind,
        matches: [],
        summary: {
          totalHits,
          totalFiles: fileHits.length,
          topFiles,
        },
      },
      omissions: [],
      diagnostics,
    });
  }

  for (let i = 0; i < fileRows.length && matches.length < 500; i += TEXT_READ_BATCH_SIZE) {
    const batch = fileRows.slice(i, i + TEXT_READ_BATCH_SIZE);
    const contents = await Promise.all(
      batch.map((file) => readFile(file.file_path, 'utf8').catch(() => null))
    );

    for (let j = 0; j < batch.length; j++) {
      if (matches.length >= 500) break;
      const raw = contents[j];
      if (raw === null || raw === undefined) continue;
      const file = batch[j]!;

      const hitSpans: Array<{ start: number; end: number }> = [];
      if (compiledRegex) {
        compiledRegex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = compiledRegex.exec(raw)) !== null) {
          hitSpans.push({ start: m.index, end: m.index + m[0].length });
          if (matches.length + hitSpans.length >= 500) break;
          if (m[0].length === 0) {
            compiledRegex.lastIndex++;
          }
        }
      } else {
        const haystack = caseSensitive ? raw : raw.toLowerCase();
        const needle = caseSensitive ? query : lowerQuery;
        const originalOffsets = raw.length === haystack.length ? undefined : buildLowercaseOffsets(raw);
        let idx = haystack.indexOf(needle);
        while (idx !== -1) {
          const end = idx + needle.length;
          hitSpans.push({
            start: originalOffsets?.[idx] ?? idx,
            end: originalOffsets ? originalOffsets[end - 1]! + 1 : end,
          });
          if (matches.length + hitSpans.length >= 500) break;
          idx = haystack.indexOf(needle, idx + needle.length);
        }
      }

      if (hitSpans.length === 0) continue;

      const hash8 = shortHashFromFull(file.content_hash);
      const starts = lineStarts(raw);
      for (const span of hitSpans) {
        const pos = positionFromLineStarts(starts, span.start);
        matches.push({
          packageKey: file.package_key,
          filePath: file.file_path,
          relPath: file.rel_path,
          line: pos.line,
          column: pos.column,
          kind: 'text',
          name: query,
          snippet: extractLineSnippet(raw, starts, pos.line),
          sourceRef: formatSourceRef(file.file_path, hash8, span.start, span.end),
        });
        if (matches.length >= 500) break;
      }
    }
  }

  const { page, pagination } = paginateItems(
    matches,
    limit,
    request.cursor,
    workspaceRevision,
    diagnostics
  );
  return createQueryEnvelope({
    scope,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: { kind, matches: page },
    pagination,
    omissions: [],
    diagnostics,
  });
}
