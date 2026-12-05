import { paginateItems, type QueryEnvelope, type VerificationTier } from '../contracts';
import {
  filterGeneratedDescriptors,
  findCandidatePackagesForTarget,
  summarizeByPackage,
} from './shared';
import type {
  GraphQueryContext,
  GraphQueryData,
  RawLocationDescriptor,
  ResolvedTarget,
} from './types';

export function executeDefinitionQuery(
  ctx: GraphQueryContext,
  resolved: ResolvedTarget
): QueryEnvelope<GraphQueryData> {
  const { db, absRoot, request, semanticPool, omissions, diagnostics, workspaceRevision } = ctx;
  const { computeColumn, toLocationItem } = ctx.builder;

  const defs = semanticPool.getDefinitionsAtOffset(absRoot, resolved.filePath, resolved.offset);
  let verification: VerificationTier = 'semantic';
  const items = defs.map((d) =>
    toLocationItem(d.filePath, d.line, d.column, d.startOffset, d.endOffset, d.kind ?? 'definition', {
      isDefinition: true,
    })
  );
  if (items.length === 0 && resolved.symbolKind === 'position') {
    const edgeTarget = db
      .query(
        `SELECT tf.path AS target_path, tf.rel_path AS target_rel_path, tf.content_hash AS target_hash,
                tp.package_key AS target_pkg,
                ts.symbol_uid AS target_symbol_uid, ts.name AS target_sym_name, ts.kind AS target_kind,
                ts.start_line AS target_line, ts.start_offset AS target_start, ts.end_offset AS target_end
         FROM symbol_edges e
         LEFT JOIN files tf ON tf.id = e.target_file_id
         LEFT JOIN packages tp ON tp.id = tf.package_id
         LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
         WHERE e.source_file_id = ?
           AND e.start_offset <= ?
           AND e.end_offset >= ?
           AND (e.target_symbol_id IS NOT NULL OR e.target_file_id IS NOT NULL)
         ORDER BY (e.end_offset - e.start_offset) ASC, e.id ASC
         LIMIT 1`
      )
      .get(resolved.fileId, resolved.offset, resolved.offset) as {
      target_path: string | null;
      target_rel_path: string | null;
      target_hash: string | null;
      target_pkg: string | null;
      target_symbol_uid: string | null;
      target_sym_name: string | null;
      target_kind: string | null;
      target_line: number | null;
      target_start: number | null;
      target_end: number | null;
    } | null;
    if (edgeTarget?.target_path) {
      verification = 'graph';
      const line = edgeTarget.target_line ?? 1;
      const startOffset = edgeTarget.target_start ?? 0;
      const endOffset = edgeTarget.target_end ?? startOffset;
      const item = toLocationItem(
        edgeTarget.target_path,
        line,
        0,
        startOffset,
        endOffset,
        edgeTarget.target_kind ?? 'component',
        {
          isDefinition: true,
          packageKey: edgeTarget.target_pkg ?? undefined,
          relPath: edgeTarget.target_rel_path ?? undefined,
          contentHash: edgeTarget.target_hash ?? undefined,
          targetSymbolId: edgeTarget.target_symbol_uid ?? undefined,
          targetName: edgeTarget.target_sym_name ?? undefined,
        }
      );
      items.push(item);
    }
  }
  return {
    scope: resolved.filePath,
    verification,
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      query: 'definition',
      targetSummary: `${resolved.symbolName} @ ${resolved.filePath}`,
      items,
    },
    omissions,
    diagnostics,
  };
}

export function executeReferencesQuery(
  ctx: GraphQueryContext,
  resolved: ResolvedTarget
): QueryEnvelope<GraphQueryData> {
  const { db, absRoot, request, semanticPool, limit, omissions, diagnostics, workspaceRevision } = ctx;
  const { getFileMeta, computeColumn, buildFromDescriptor } = ctx.builder;

  const candidatePackages = findCandidatePackagesForTarget(db, resolved, request.scope?.packages);
  const refs = semanticPool.findReferencesAtOffset(
    absRoot,
    resolved.filePath,
    resolved.offset,
    candidatePackages
  );
  const descriptors: RawLocationDescriptor[] = refs.map((r) => {
    const meta = getFileMeta(r.filePath);
    return {
      packageKey: meta.packageKey,
      filePath: r.filePath,
      relPath: meta.relPath,
      contentHash: meta.contentHash,
      line: r.line,
      column: r.column,
      startOffset: r.startOffset,
      endOffset: r.endOffset,
      kind: r.kind ?? 'reference',
      isDefinition: r.isDefinition,
      isWriteAccess: r.isWriteAccess,
    };
  });

  // Supplement semantic references with indexed graph edges (captures Nuxt auto-imports without .nuxt/imports.d.ts)
  if (resolved.symbolKind !== 'position' && resolved.symbolKind !== 'file') {
    const seenLineKeys = new Set(descriptors.map((item) => `${item.filePath}:${item.line}`));
    const candidatePkgSet = new Set(candidatePackages);
    const graphRows = resolved.symbolId
      ? (db
          .query(
            `SELECT f.path AS file_path, f.rel_path, f.content_hash, p.package_key,
                    e.edge_kind, e.line_number, e.start_offset, e.end_offset, e.confidence,
                    ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name
             FROM symbol_edges e
             JOIN files f ON f.id = e.source_file_id
             JOIN packages p ON p.id = f.package_id
             LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
             WHERE (
                 e.target_symbol_id = ?
                 OR (e.target_symbol_id IS NULL AND e.target_file_id = ? AND e.target_name = ?)
                 OR (e.target_file_id IS NULL AND e.target_name = ?)
               )
               AND (e.source_symbol_id IS NULL OR e.source_symbol_id != ?)
               AND e.edge_kind IN ('calls', 'renders', 'reads_state', 'writes_state')
             ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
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
          edge_kind: string;
          line_number: number;
          start_offset: number;
          end_offset: number;
          confidence: string;
          owner_symbol_uid: string | null;
          owner_name: string | null;
        }>)
      : (db
          .query(
            `SELECT f.path AS file_path, f.rel_path, f.content_hash, p.package_key,
                    e.edge_kind, e.line_number, e.start_offset, e.end_offset, e.confidence,
                    ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name
             FROM symbol_edges e
             JOIN files f ON f.id = e.source_file_id
             JOIN packages p ON p.id = f.package_id
             LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
             WHERE (e.target_file_id = ? OR (e.target_file_id IS NULL AND e.target_name = ?))
               AND e.source_file_id != ?
               AND e.edge_kind IN ('calls', 'renders', 'reads_state', 'writes_state')
             ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
          )
          .all(resolved.fileId, resolved.symbolName, resolved.fileId) as Array<{
          file_path: string;
          rel_path: string;
          content_hash: string;
          package_key: string;
          edge_kind: string;
          line_number: number;
          start_offset: number;
          end_offset: number;
          confidence: string;
          owner_symbol_uid: string | null;
          owner_name: string | null;
        }>);

    for (const row of graphRows) {
      if (!candidatePkgSet.has(row.package_key)) continue;
      const key = `${row.file_path}:${row.line_number}`;
      if (seenLineKeys.has(key)) continue;
      seenLineKeys.add(key);
      descriptors.push({
        packageKey: row.package_key,
        filePath: row.file_path,
        relPath: row.rel_path,
        contentHash: row.content_hash,
        line: row.line_number,
        column: 0,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
        kind: `graph:${row.edge_kind}`,
        isWriteAccess: row.edge_kind === 'writes_state',
        edgeKind: row.edge_kind,
        confidence: row.confidence,
        ...(row.owner_symbol_uid ? { ownerSymbolId: row.owner_symbol_uid } : {}),
        ...(row.owner_name ? { ownerName: row.owner_name } : {}),
      });
    }
  }

  const excludeGenerated = request.excludeGenerated !== false;
  const visibleDescriptors = filterGeneratedDescriptors(descriptors, excludeGenerated, diagnostics);

  const { page, pagination } = paginateItems(
    visibleDescriptors,
    limit,
    request.cursor,
    workspaceRevision,
    diagnostics
  );

  return {
    scope: `${absRoot} (${candidatePackages.length} candidate package(s): ${candidatePackages.join(', ')})`,
    verification: 'semantic',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      query: 'references',
      targetSummary: `${resolved.symbolName} (${resolved.symbolKind})`,
      items: page.map(buildFromDescriptor),
      summaryByPackage: summarizeByPackage(visibleDescriptors),
    },
    pagination,
    omissions,
    diagnostics,
  };
}
