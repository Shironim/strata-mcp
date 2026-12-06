import type { Database } from 'bun:sqlite';
import { linkWorkspaceEdges } from '../graph-linker';
import type { ExtractedBatchItem } from './types';

/**
 * Persists deleted files, upserted files, symbols, symbol_edges, incremental FTS5 entries,
 * and cross-file link resolution inside an active SQLite write transaction.
 */
export function persistSyncBatch(
  db: Database,
  params: {
    deletedFileIds: number[];
    extractedBatch: ExtractedBatchItem[];
    fileIdByPath: Map<string, number>;
    useFullFtsRebuild: boolean;
    loadAllFilesForEdges: boolean;
    skipEdgeLinking?: boolean;
  }
): void {
  const { deletedFileIds, extractedBatch, fileIdByPath, useFullFtsRebuild, loadAllFilesForEdges, skipEdgeLinking } = params;
  const selectFileSymbolsStmt = db.prepare(
    'SELECT id, name, signature FROM symbols WHERE file_id = ?'
  );
  const deleteFtsStmt = db.prepare(
    "INSERT INTO symbols_fts(symbols_fts, rowid, name, signature) VALUES ('delete', ?, ?, ?)"
  );
  const insertFtsStmt = db.prepare(
    'INSERT INTO symbols_fts(rowid, name, signature) VALUES (?, ?, ?)'
  );

  const removeFileSymbolsFromFts = (fileId: number) => {
    const oldSymbols = selectFileSymbolsStmt.all(fileId) as Array<{
      id: number;
      name: string;
      signature: string | null;
    }>;
    for (const s of oldSymbols) {
      deleteFtsStmt.run(s.id, s.name, s.signature ?? '');
    }
  };

  const deleteFileStmt = db.prepare('DELETE FROM files WHERE id = ?');
  for (const id of deletedFileIds) {
    if (!useFullFtsRebuild) removeFileSymbolsFromFts(id);
    deleteFileStmt.run(id);
  }

  const upsertFileStmt = db.prepare(`
    INSERT INTO files(
      package_id, path, rel_path, framework, mtime, size, content_hash,
      is_page, is_layout, line_count, template_lines, render_boundary, boundary_directive, contract_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      package_id = excluded.package_id,
      rel_path = excluded.rel_path,
      framework = excluded.framework,
      mtime = excluded.mtime,
      size = excluded.size,
      content_hash = excluded.content_hash,
      is_page = excluded.is_page,
      is_layout = excluded.is_layout,
      line_count = excluded.line_count,
      template_lines = excluded.template_lines,
      render_boundary = excluded.render_boundary,
      boundary_directive = excluded.boundary_directive,
      contract_json = excluded.contract_json
  `);
  const selectFileIdStmt = db.prepare('SELECT id FROM files WHERE path = ?');
  const clearSymbolsStmt = db.prepare('DELETE FROM symbols WHERE file_id = ?');
  const clearEdgesStmt = db.prepare('DELETE FROM symbol_edges WHERE source_file_id = ?');

  const insertSymbolStmt = db.prepare(`
    INSERT INTO symbols(
      symbol_uid, file_id, package_id, name, kind, parent_symbol_id,
      is_exported, is_default, signature, start_offset, end_offset, start_line, end_line, meta_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertEdgeStmt = db.prepare(`
    INSERT INTO symbol_edges(
      source_file_id, source_symbol_id, target_file_id, target_symbol_id,
      target_name, edge_kind, is_dynamic, confidence, line_number, start_offset, end_offset, payload_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const symbolIdByUid = new Map<string, number>();
  const upsertedFileIds: number[] = [];

  for (const item of extractedBatch) {
    const r = item.result;
    upsertFileStmt.run(
      item.pkgId,
      r.filePath,
      r.relPath,
      r.framework,
      item.mtime,
      item.size,
      r.contentHash,
      r.isPage ? 1 : 0,
      r.isLayout ? 1 : 0,
      r.lineCount,
      r.templateLines,
      r.renderBoundary,
      r.boundaryDirective ?? null,
      JSON.stringify(r.contractSummary)
    );
    const fileRow = selectFileIdStmt.get(r.filePath) as { id: number };
    const fileId = fileRow.id;
    fileIdByPath.set(r.filePath, fileId);
    upsertedFileIds.push(fileId);

    if (!useFullFtsRebuild && !item.isNew) {
      removeFileSymbolsFromFts(fileId);
    }
    clearSymbolsStmt.run(fileId);
    clearEdgesStmt.run(fileId);

    for (const sym of r.symbols) {
      const parentId = sym.parentSymbolUid ? symbolIdByUid.get(sym.parentSymbolUid) ?? null : null;
      const info = insertSymbolStmt.run(
        sym.symbolUid,
        fileId,
        item.pkgId,
        sym.name,
        sym.kind,
        parentId,
        sym.isExported ? 1 : 0,
        sym.isDefault ? 1 : 0,
        sym.signature,
        sym.startOffset,
        sym.endOffset,
        sym.startLine,
        sym.endLine,
        sym.meta ? JSON.stringify(sym.meta) : null
      );
      const rowId = Number(info.lastInsertRowid);
      symbolIdByUid.set(sym.symbolUid, rowId);
      if (!useFullFtsRebuild) {
        insertFtsStmt.run(rowId, sym.name, sym.signature ?? '');
      }
    }
  }

  if (loadAllFilesForEdges) {
    const allFileRows = db.query('SELECT id, path FROM files').all() as Array<{
      id: number;
      path: string;
    }>;
    for (const row of allFileRows) {
      fileIdByPath.set(row.path, row.id);
    }
  }

  for (const item of extractedBatch) {
    const sourceFileId = fileIdByPath.get(item.result.filePath)!;
    for (const edge of item.result.edges) {
      const sourceSymbolId = edge.sourceSymbolUid
        ? symbolIdByUid.get(edge.sourceSymbolUid) ?? null
        : null;
      const targetFileId = edge.targetFilePath
        ? fileIdByPath.get(edge.targetFilePath) ?? null
        : null;
      insertEdgeStmt.run(
        sourceFileId,
        sourceSymbolId,
        targetFileId,
        null,
        edge.targetName,
        edge.edgeKind,
        edge.isDynamic ? 1 : 0,
        edge.confidence,
        edge.lineNumber,
        edge.startOffset,
        edge.endOffset,
        edge.payload ? JSON.stringify(edge.payload) : null
      );
    }
  }

  if (skipEdgeLinking) {
    return;
  }

  const isPartialIncrementalEdit =
    !useFullFtsRebuild &&
    deletedFileIds.length === 0 &&
    !extractedBatch.some((item) =>
      item.result.symbols.some(
        (s) =>
          s.kind === 'store' ||
          Boolean(s.meta?.reactiveSingleton) ||
          (item.isNew && (s.kind === 'component' || (s.isExported && /^use[A-Z]/.test(s.name))))
      )
    );

  if (isPartialIncrementalEdit) {
    if (upsertedFileIds.length > 0) {
      linkWorkspaceEdges(db, { scopedSourceFileIds: upsertedFileIds });
    }
  } else {
    linkWorkspaceEdges(db);
  }
}
