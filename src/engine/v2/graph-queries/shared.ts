import type { Database } from 'bun:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { lineStarts, positionFromLineStarts } from '../../../utils/source-position';
import { NotFoundError, ValidationError } from '../errors';
import {
  createUnindexedFileNotFoundError,
  formatSourceRef,
  resolveIndexedPathWithinWorkspace,
  shortHash,
  shortHashFromFull,
} from '../source-ref';
import type {
  GraphLocationItem,
  GraphQueryKind,
  GraphQueryTarget,
  LocationItemBuilder,
  PackageGroupSummary,
  RawLocationDescriptor,
  ResolvedTarget,
} from './types';

export const VALID_QUERIES = new Set<GraphQueryKind>([
  'definition',
  'references',
  'callHierarchy',
  'componentTree',
  'stateFlow',
  'impact',
]);

const GENERATED_FRAMEWORK_PATH_RE = /(?:^|[\\/])(?:\.nuxt|\.next|\.output|\.svelte-kit|dist)(?:[\\/]|$)/i;

export function isGeneratedFrameworkPath(filePath: string): boolean {
  return GENERATED_FRAMEWORK_PATH_RE.test(filePath);
}

export function normalizeGraphDirection(raw?: string): 'up' | 'down' | 'both' {
  const normalized = (raw ?? 'up').toLowerCase();
  if (normalized === 'up' || normalized === 'incoming' || normalized === 'callers') return 'up';
  if (normalized === 'down' || normalized === 'outgoing' || normalized === 'callees') return 'down';
  if (normalized === 'both') return 'both';
  throw new ValidationError(
    `Invalid direction "${String(raw)}". Expected one of: up, down, both, incoming, outgoing.`
  );
}

export function filterGeneratedDescriptors(
  descriptors: RawLocationDescriptor[],
  excludeGenerated: boolean,
  diagnostics: Array<{ code: string; message: string }>
): RawLocationDescriptor[] {
  if (!excludeGenerated || descriptors.length === 0) {
    return descriptors;
  }
  const filtered: RawLocationDescriptor[] = [];
  let omitted = 0;
  for (const d of descriptors) {
    if (isGeneratedFrameworkPath(d.filePath)) {
      omitted++;
    } else {
      filtered.push(d);
    }
  }
  if (omitted > 0) {
    diagnostics.push({
      code: 'GENERATED_REFS_OMITTED',
      message: `Omitted ${omitted} generated framework hit(s) (.nuxt/.next/.output/.svelte-kit/dist). Pass exclude_generated=false to include them.`,
    });
  }
  return filtered;
}

export function resolveTarget(
  db: Database,
  absRoot: string,
  requestedRoot: string,
  target: GraphQueryTarget
): ResolvedTarget {
  if (target.symbolId) {
    const row = db
      .query(
        `SELECT s.id, s.symbol_uid, f.id AS file_id, f.path AS file_path, p.package_key,
                s.name, s.kind, s.start_offset
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         JOIN packages p ON p.id = f.package_id
         WHERE s.symbol_uid = ?`
      )
      .get(target.symbolId) as {
      id: number;
      symbol_uid: string;
      file_id: number;
      file_path: string;
      package_key: string;
      name: string;
      kind: string;
      start_offset: number;
    } | null;
    if (!row) throw new NotFoundError(`Symbol not found: "${target.symbolId}"`);
    return {
      fileId: row.file_id,
      filePath: row.file_path,
      packageKey: row.package_key,
      symbolId: row.id,
      symbolUid: row.symbol_uid,
      symbolName: row.name,
      symbolKind: row.kind,
      offset: row.start_offset,
    };
  }

  if (target.file) {
    const absFile = resolveIndexedPathWithinWorkspace(db, absRoot, requestedRoot, target.file);
    const fileRow = db
      .query(
        `SELECT f.id AS file_id, f.path AS file_path, p.package_key
         FROM files f
         JOIN packages p ON p.id = f.package_id
         WHERE f.path = ?`
      )
      .get(absFile) as { file_id: number; file_path: string; package_key: string } | null;
    if (!fileRow) throw createUnindexedFileNotFoundError(absRoot, absFile);

    if (target.line !== undefined) {
      const raw = readFileSync(absFile, 'utf8');
      const lines = raw.split('\n');
      let offset = 0;
      for (let i = 0; i < Math.max(0, target.line - 1) && i < lines.length; i++) {
        offset += (lines[i]?.length ?? 0) + 1;
      }
      offset += Math.max(0, (target.column ?? 1) - 1);
      const enclosing = db
        .query(
          `SELECT id, symbol_uid, name FROM symbols
           WHERE file_id = ?
             AND kind IN ('component', 'function', 'method', 'composable', 'store')
             AND start_offset <= ? AND end_offset >= ?
           ORDER BY (end_offset - start_offset) ASC
           LIMIT 1`
        )
        .get(fileRow.file_id, offset, offset) as {
        id: number;
        symbol_uid: string;
        name: string;
      } | null;
      return {
        fileId: fileRow.file_id,
        filePath: fileRow.file_path,
        packageKey: fileRow.package_key,
        symbolId: enclosing?.id,
        symbolUid: enclosing?.symbol_uid,
        symbolName: target.symbol ?? target.member ?? enclosing?.name ?? `line:${target.line}`,
        symbolKind: 'position',
        offset,
      };
    }

    if (target.symbol) {
      const symRow = db
        .query(
          `SELECT id, symbol_uid, name, kind, start_offset FROM symbols
           WHERE file_id = ? AND name = ?
           ORDER BY is_exported DESC, start_offset ASC LIMIT 1`
        )
        .get(fileRow.file_id, target.symbol) as {
        id: number;
        symbol_uid: string;
        name: string;
        kind: string;
        start_offset: number;
      } | null;
      if (!symRow) {
        throw new NotFoundError(`Symbol "${target.symbol}" not found in "${absFile}"`);
      }
      const raw = readFileSync(absFile, 'utf8');
      const nameIdx = raw.indexOf(symRow.name, symRow.start_offset);
      return {
        fileId: fileRow.file_id,
        filePath: fileRow.file_path,
        packageKey: fileRow.package_key,
        symbolId: symRow.id,
        symbolUid: symRow.symbol_uid,
        symbolName: symRow.name,
        symbolKind: symRow.kind,
        offset: nameIdx >= 0 ? nameIdx : symRow.start_offset,
      };
    }

    // Default to primary exported/default component or symbol in the file
    const primary = db
      .query(
        `SELECT id, symbol_uid, name, kind, start_offset FROM symbols
         WHERE file_id = ?
         ORDER BY CASE kind WHEN 'component' THEN 0 ELSE 1 END, is_default DESC, is_exported DESC, start_offset ASC
         LIMIT 1`
      )
      .get(fileRow.file_id) as {
      id: number;
      symbol_uid: string;
      name: string;
      kind: string;
      start_offset: number;
    } | null;

    return {
      fileId: fileRow.file_id,
      filePath: fileRow.file_path,
      packageKey: fileRow.package_key,
      symbolId: primary?.id,
      symbolUid: primary?.symbol_uid,
      symbolName: primary?.name ?? absFile,
      symbolKind: primary?.kind ?? 'file',
      offset: primary?.start_offset ?? 0,
    };
  }

  if (target.symbol) {
    const symRow = db
      .query(
        `SELECT s.id, s.symbol_uid, f.id AS file_id, f.path AS file_path, p.package_key,
                s.name, s.kind, s.start_offset
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         JOIN packages p ON p.id = f.package_id
         WHERE s.name = ?
         ORDER BY s.is_exported DESC, CASE s.kind WHEN 'component' THEN 0 ELSE 1 END, s.id ASC
         LIMIT 1`
      )
      .get(target.symbol) as {
      id: number;
      symbol_uid: string;
      file_id: number;
      file_path: string;
      package_key: string;
      name: string;
      kind: string;
      start_offset: number;
    } | null;
    if (!symRow) throw new NotFoundError(`Symbol not found in workspace: "${target.symbol}"`);
    const raw = readFileSync(symRow.file_path, 'utf8');
    const nameIdx = raw.indexOf(symRow.name, symRow.start_offset);
    return {
      fileId: symRow.file_id,
      filePath: symRow.file_path,
      packageKey: symRow.package_key,
      symbolId: symRow.id,
      symbolUid: symRow.symbol_uid,
      symbolName: symRow.name,
      symbolKind: symRow.kind,
      offset: nameIdx >= 0 ? nameIdx : symRow.start_offset,
    };
  }

  throw new ValidationError('target must specify at least one of: symbol_id, file, or symbol.');
}

export function summarizeByPackage<T extends { packageKey: string; filePath: string }>(
  items: readonly T[]
): PackageGroupSummary[] {
  const counts = new Map<string, { count: number; files: Set<string> }>();
  for (const item of items) {
    const entry = counts.get(item.packageKey) ?? { count: 0, files: new Set<string>() };
    entry.count++;
    entry.files.add(item.filePath);
    counts.set(item.packageKey, entry);
  }
  return [...counts.entries()]
    .map(([packageKey, info]) => ({
      packageKey,
      count: info.count,
      fileCount: info.files.size,
    }))
    .sort((a, b) => b.count - a.count || a.packageKey.localeCompare(b.packageKey));
}

export function findCandidatePackagesForTarget(
  db: Database,
  target: ResolvedTarget,
  explicitPackages?: string[]
): string[] {
  if (explicitPackages?.length) return explicitPackages;

  const pkgSet = new Set<string>([target.packageKey]);

  // Direct reverse file importers + barrel re-exporters (up to 2 hops)
  const rows = db
    .query(
      `WITH RECURSIVE upstream(file_id, depth) AS (
         SELECT ?, 0
         UNION
         SELECT e.source_file_id, u.depth + 1
         FROM symbol_edges e
         JOIN upstream u ON e.target_file_id = u.file_id
         WHERE u.depth < 3 AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls')
       )
       SELECT DISTINCT p.package_key
       FROM upstream u
       JOIN files f ON f.id = u.file_id
       JOIN packages p ON p.id = f.package_id`
    )
    .all(target.fileId) as Array<{ package_key: string }>;

  for (const r of rows) pkgSet.add(r.package_key);
  return [...pkgSet].sort();
}

interface CachedLocationFileInfo {
  packageKey: string;
  relPath: string;
  lines: string[];
  starts: number[];
  rawLength: number;
  hash8: string;
}

interface FileMetaRow {
  packageKey: string;
  relPath: string;
  contentHash?: string;
}

function toWorkspaceRelPath(filePath: string, absRoot?: string): string {
  if (!absRoot || !isAbsolute(filePath)) return filePath;
  const rel = relative(absRoot, filePath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return filePath;
  return rel;
}

export function createLocationItemBuilder(db: Database, absRoot?: string): LocationItemBuilder {
  const fileMetaStmt = db.prepare(
    `SELECT f.rel_path, f.content_hash, p.package_key
     FROM files f
     JOIN packages p ON p.id = f.package_id
     WHERE f.path = ?`
  );
  const metaCache = new Map<string, FileMetaRow>();
  const fileCache = new Map<string, CachedLocationFileInfo>();

  const getFileMeta = (filePath: string): FileMetaRow => {
    let meta = metaCache.get(filePath);
    if (!meta) {
      const row = fileMetaStmt.get(filePath) as
        | { rel_path: string; content_hash: string | null; package_key: string }
        | null;
      meta = {
        packageKey: row?.package_key ?? '.',
        relPath: row?.rel_path ?? toWorkspaceRelPath(filePath, absRoot),
        contentHash: row?.content_hash ?? undefined,
      };
      metaCache.set(filePath, meta);
    }
    return meta;
  };

  const getCachedFile = (
    filePath: string,
    extra?: { packageKey?: string; relPath?: string; contentHash?: string }
  ): CachedLocationFileInfo => {
    let cached = fileCache.get(filePath);
    if (!cached) {
      const meta =
        extra?.packageKey !== undefined && extra?.relPath !== undefined
          ? {
              packageKey: extra.packageKey,
              relPath: extra.relPath,
              contentHash: extra.contentHash,
            }
          : getFileMeta(filePath);
      const raw = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
      cached = {
        packageKey: meta.packageKey,
        relPath: meta.relPath,
        lines: raw ? raw.split('\n') : [],
        starts: raw ? lineStarts(raw) : [0],
        rawLength: raw.length,
        hash8: meta.contentHash ? shortHashFromFull(meta.contentHash) : shortHash(raw),
      };
      fileCache.set(filePath, cached);
    }
    return cached;
  };

  const computeColumn = (filePath: string, startOffset: number, fallbackCol: number): number => {
    if (fallbackCol > 0) return fallbackCol;
    const cached = getCachedFile(filePath);
    if (cached.rawLength === 0 || startOffset < 0 || startOffset > cached.rawLength) return 1;
    return positionFromLineStarts(cached.starts, startOffset).column;
  };

  const toLocationItem = (
    filePath: string,
    line: number,
    column: number,
    startOffset: number,
    endOffset: number,
    kind: string,
    extra?: {
      isDefinition?: boolean;
      isWriteAccess?: boolean;
      packageKey?: string;
      relPath?: string;
      contentHash?: string;
      edgeKind?: string;
      confidence?: string;
      ownerSymbolId?: string;
      ownerName?: string;
      targetSymbolId?: string;
      targetName?: string;
      targetFilePath?: string;
      targetRelPath?: string;
      callCount?: number;
      lines?: number[];
    }
  ): GraphLocationItem => {
    const cached = getCachedFile(filePath, extra);
    const resolvedColumn =
      column > 0
        ? column
        : cached.rawLength > 0 && startOffset >= 0 && startOffset <= cached.rawLength
          ? positionFromLineStarts(cached.starts, startOffset).column
          : 1;
    const snippet =
      cached.lines.length > 0 ? (cached.lines[Math.max(0, line - 1)] ?? '').trim().slice(0, 140) : '';
    const result: GraphLocationItem = {
      packageKey: cached.packageKey,
      filePath,
      relPath: cached.relPath,
      line,
      column: resolvedColumn,
      kind,
      snippet,
      sourceRef: formatSourceRef(filePath, cached.hash8, startOffset, endOffset),
    };
    if (extra?.isDefinition !== undefined) result.isDefinition = extra.isDefinition;
    if (extra?.isWriteAccess !== undefined) result.isWriteAccess = extra.isWriteAccess;
    if (extra?.edgeKind !== undefined) result.edgeKind = extra.edgeKind;
    if (extra?.confidence !== undefined) result.confidence = extra.confidence;
    if (extra?.ownerSymbolId !== undefined) result.ownerSymbolId = extra.ownerSymbolId;
    if (extra?.ownerName !== undefined) result.ownerName = extra.ownerName;
    if (extra?.targetSymbolId !== undefined) result.targetSymbolId = extra.targetSymbolId;
    if (extra?.targetName !== undefined) result.targetName = extra.targetName;
    if (extra?.targetFilePath !== undefined) result.targetFilePath = extra.targetFilePath;
    if (extra?.targetRelPath !== undefined) result.targetRelPath = extra.targetRelPath;
    if (extra?.callCount !== undefined) result.callCount = extra.callCount;
    if (extra?.lines !== undefined) result.lines = extra.lines;
    return result;
  };

  const buildFromDescriptor = (d: RawLocationDescriptor): GraphLocationItem =>
    toLocationItem(d.filePath, d.line, d.column, d.startOffset, d.endOffset, d.kind, {
      isDefinition: d.isDefinition,
      isWriteAccess: d.isWriteAccess,
      packageKey: d.packageKey,
      relPath: d.relPath,
      contentHash: d.contentHash,
      edgeKind: d.edgeKind,
      confidence: d.confidence,
      ownerSymbolId: d.ownerSymbolId,
      ownerName: d.ownerName,
      targetSymbolId: d.targetSymbolId,
      targetName: d.targetName,
      targetFilePath: d.targetFilePath,
      targetRelPath: d.targetRelPath,
      callCount: d.callCount,
      lines: d.lines,
    });

  return { getFileMeta, getCachedFile, computeColumn, toLocationItem, buildFromDescriptor };
}
