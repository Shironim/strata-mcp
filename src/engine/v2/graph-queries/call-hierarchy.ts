import { paginateItems, type QueryEnvelope } from '../contracts';
import { summarizeByPackage } from './shared';
import type {
  GraphQueryContext,
  GraphQueryData,
  RawLocationDescriptor,
  ResolvedTarget,
} from './types';

export function executeCallHierarchyQuery(
  ctx: GraphQueryContext,
  resolved: ResolvedTarget
): QueryEnvelope<GraphQueryData> {
  const { db, absRoot, request, limit, omissions, diagnostics, workspaceRevision } = ctx;
  const { buildFromDescriptor } = ctx.builder;

  const direction = request.direction ?? 'up';
  const descriptors: RawLocationDescriptor[] = [];

  if (direction === 'up' || direction === 'both') {
    const callerRows = resolved.symbolId
      ? (db
          .query(
            `SELECT sf.path AS file_path, sf.rel_path, sf.content_hash, sp.package_key,
                    e.line_number, e.start_offset, e.end_offset, e.edge_kind, e.confidence,
                    e.target_name, ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name,
                    ts.symbol_uid AS target_symbol_uid, tf.path AS target_file_path, tf.rel_path AS target_rel_path
             FROM symbol_edges e
             JOIN files sf ON sf.id = e.source_file_id
             JOIN packages sp ON sp.id = sf.package_id
             LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
             LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
             LEFT JOIN files tf ON tf.id = e.target_file_id
             WHERE (
                 e.target_symbol_id = ?
                 OR (e.target_symbol_id IS NULL AND e.target_file_id = ? AND e.target_name = ?)
                 OR (e.target_file_id IS NULL AND e.target_name = ?)
               )
               AND (
                 e.source_symbol_id IS NULL
                 OR e.source_symbol_id != ?
                 OR e.edge_kind IN ('calls', 'listens_event')
               )
               AND e.edge_kind IN ('calls', 'renders', 'reads_state', 'writes_state', 'listens_event')
             ORDER BY sf.path ASC, e.line_number ASC`
          )
          .all(
            resolved.symbolId,
            resolved.fileId,
            resolved.symbolName,
            resolved.symbolName,
            resolved.symbolId
          ) as Array<{
          file_path: string;
          rel_path: string;
          content_hash: string;
          package_key: string;
          line_number: number;
          start_offset: number;
          end_offset: number;
          edge_kind: string;
          confidence: string;
          target_name: string | null;
          owner_symbol_uid: string | null;
          owner_name: string | null;
          target_symbol_uid: string | null;
          target_file_path: string | null;
          target_rel_path: string | null;
        }>)
      : (db
          .query(
            `SELECT sf.path AS file_path, sf.rel_path, sf.content_hash, sp.package_key,
                    e.line_number, e.start_offset, e.end_offset, e.edge_kind, e.confidence,
                    e.target_name, ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name,
                    ts.symbol_uid AS target_symbol_uid, tf.path AS target_file_path, tf.rel_path AS target_rel_path
             FROM symbol_edges e
             JOIN files sf ON sf.id = e.source_file_id
             JOIN packages sp ON sp.id = sf.package_id
             LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
             LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
             LEFT JOIN files tf ON tf.id = e.target_file_id
             WHERE (e.target_file_id = ? OR (e.target_file_id IS NULL AND e.target_name = ?))
               AND (e.source_file_id != ? OR (e.target_name = ? AND e.edge_kind IN ('calls', 'listens_event')))
               AND e.edge_kind IN ('calls', 'renders', 'reads_state', 'writes_state', 'listens_event')
             ORDER BY sf.path ASC, e.line_number ASC`
          )
          .all(resolved.fileId, resolved.symbolName, resolved.fileId, resolved.symbolName) as Array<{
          file_path: string;
          rel_path: string;
          content_hash: string;
          package_key: string;
          line_number: number;
          start_offset: number;
          end_offset: number;
          edge_kind: string;
          confidence: string;
          target_name: string | null;
          owner_symbol_uid: string | null;
          owner_name: string | null;
          target_symbol_uid: string | null;
          target_file_path: string | null;
          target_rel_path: string | null;
        }>);
    for (const r of callerRows) {
      descriptors.push({
        packageKey: r.package_key,
        filePath: r.file_path,
        relPath: r.rel_path,
        contentHash: r.content_hash,
        line: r.line_number,
        column: 0,
        startOffset: r.start_offset,
        endOffset: r.end_offset,
        kind: `caller:${r.edge_kind}`,
        edgeKind: r.edge_kind,
        confidence: r.confidence,
        ...(r.owner_symbol_uid ? { ownerSymbolId: r.owner_symbol_uid } : {}),
        ...(r.owner_name ? { ownerName: r.owner_name } : {}),
        ...(r.target_symbol_uid ? { targetSymbolId: r.target_symbol_uid } : {}),
        ...(r.target_name ? { targetName: r.target_name } : {}),
        ...(r.target_file_path ? { targetFilePath: r.target_file_path } : {}),
        ...(r.target_rel_path ? { targetRelPath: r.target_rel_path } : {}),
      });
    }
  }

  if (direction === 'down' || direction === 'both') {
    const calleeRows = resolved.symbolId
      ? (db
          .query(
            `SELECT sf.path AS file_path,
                    sf.rel_path AS rel_path,
                    sf.content_hash AS content_hash,
                    sp.package_key AS package_key,
                    e.line_number, e.start_offset, e.end_offset, e.edge_kind, e.target_name, e.confidence,
                    ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name,
                    ts.symbol_uid AS target_symbol_uid, ts.name AS target_sym_name,
                    tf.path AS target_file_path, tf.rel_path AS target_rel_path
             FROM symbol_edges e
             JOIN files sf ON sf.id = e.source_file_id
             JOIN packages sp ON sp.id = sf.package_id
             LEFT JOIN files tf ON tf.id = e.target_file_id
             LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
             LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
             WHERE e.source_symbol_id = ?
               AND e.edge_kind IN ('calls', 'renders', 'outbound_http', 'reads_state', 'writes_state')
             ORDER BY e.line_number ASC`
          )
          .all(resolved.symbolId) as Array<{
          file_path: string;
          rel_path: string;
          content_hash: string;
          package_key: string;
          line_number: number;
          start_offset: number;
          end_offset: number;
          edge_kind: string;
          target_name: string;
          confidence: string;
          owner_symbol_uid: string | null;
          owner_name: string | null;
          target_symbol_uid: string | null;
          target_sym_name: string | null;
          target_file_path: string | null;
          target_rel_path: string | null;
        }>)
      : (db
          .query(
            `SELECT sf.path AS file_path,
                    sf.rel_path AS rel_path,
                    sf.content_hash AS content_hash,
                    sp.package_key AS package_key,
                    e.line_number, e.start_offset, e.end_offset, e.edge_kind, e.target_name, e.confidence,
                    ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name,
                    ts.symbol_uid AS target_symbol_uid, ts.name AS target_sym_name,
                    tf.path AS target_file_path, tf.rel_path AS target_rel_path
             FROM symbol_edges e
             JOIN files sf ON sf.id = e.source_file_id
             JOIN packages sp ON sp.id = sf.package_id
             LEFT JOIN files tf ON tf.id = e.target_file_id
             LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
             LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
             WHERE e.source_file_id = ?
               AND e.edge_kind IN ('calls', 'renders', 'outbound_http', 'reads_state', 'writes_state')
             ORDER BY e.line_number ASC`
          )
          .all(resolved.fileId) as Array<{
          file_path: string;
          rel_path: string;
          content_hash: string;
          package_key: string;
          line_number: number;
          start_offset: number;
          end_offset: number;
          edge_kind: string;
          target_name: string;
          confidence: string;
          owner_symbol_uid: string | null;
          owner_name: string | null;
          target_symbol_uid: string | null;
          target_sym_name: string | null;
          target_file_path: string | null;
          target_rel_path: string | null;
        }>);
    for (const r of calleeRows) {
      descriptors.push({
        packageKey: r.package_key,
        filePath: r.file_path,
        relPath: r.rel_path,
        contentHash: r.content_hash,
        line: r.line_number,
        column: 0,
        startOffset: r.start_offset,
        endOffset: r.end_offset,
        kind: `callee:${r.edge_kind}:${r.target_name}`,
        edgeKind: r.edge_kind,
        confidence: r.confidence,
        ...(r.owner_symbol_uid ? { ownerSymbolId: r.owner_symbol_uid } : {}),
        ...(r.owner_name ? { ownerName: r.owner_name } : {}),
        ...(r.target_symbol_uid ? { targetSymbolId: r.target_symbol_uid } : {}),
        targetName: r.target_sym_name ?? r.target_name,
        ...(r.target_file_path ? { targetFilePath: r.target_file_path } : {}),
        ...(r.target_rel_path ? { targetRelPath: r.target_rel_path } : {}),
      });
    }
  }

  const { page, pagination } = paginateItems(
    descriptors,
    limit,
    request.cursor,
    workspaceRevision,
    diagnostics
  );
  return {
    scope: absRoot,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      query: 'callHierarchy',
      targetSummary: `${resolved.symbolName} (${direction})`,
      items: page.map(buildFromDescriptor),
      summaryByPackage: summarizeByPackage(descriptors),
    },
    pagination,
    omissions,
    diagnostics,
  };
}
