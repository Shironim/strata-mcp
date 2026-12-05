import { paginateItems, type QueryEnvelope, type VerificationTier } from '../contracts';
import { formatSourceRef, shortHash, shortHashFromFull } from '../source-ref';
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

export function executeImpactQuery(
  ctx: GraphQueryContext,
  resolved: ResolvedTarget
): QueryEnvelope<GraphQueryData> {
  const { db, absRoot, request, semanticPool, limit, omissions, diagnostics, workspaceRevision } = ctx;
  const { getFileMeta, getCachedFile, computeColumn, buildFromDescriptor } = ctx.builder;

  const member = request.target.member;
  const candidatePackages = findCandidatePackagesForTarget(db, resolved, request.scope?.packages);
  const candidatePkgSet = new Set(candidatePackages);

  // 1. Single-SQL batch CTE: collect consumer render edges & surface DYNAMIC_SPREAD omissions without touching disk
  const impactRenderRows = resolved.symbolId
    ? (db
        .query(
          `WITH RECURSIVE consumers(file_id, depth) AS (
             SELECT ?, 0
             UNION
             SELECT e.source_file_id, 1
             FROM symbol_edges e
             WHERE e.target_file_id IS NULL
               AND e.target_name = ?
               AND e.edge_kind = 'renders'
             UNION
             SELECT e.source_file_id, c.depth + 1
             FROM symbol_edges e
             JOIN consumers c ON e.target_file_id = c.file_id
             WHERE c.depth < 3 AND e.edge_kind IN ('imports', 'reexports', 'renders')
           )
           SELECT f.id AS file_id, f.path, f.rel_path, f.content_hash, p.package_key,
                  e.line_number, e.start_offset, e.end_offset, e.is_dynamic, e.payload_json,
                  e.confidence, ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name
           FROM (SELECT DISTINCT file_id FROM consumers) c
           JOIN files f ON f.id = c.file_id
           JOIN packages p ON p.id = f.package_id
           JOIN symbol_edges e ON e.source_file_id = f.id
           LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
           WHERE e.edge_kind = 'renders'
             AND (
               e.target_symbol_id = ?
               OR (e.target_symbol_id IS NULL AND (e.target_file_id = ? OR e.target_file_id IS NULL) AND e.target_name = ?)
             )
             AND (e.source_symbol_id IS NULL OR e.source_symbol_id != ?)
           ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
        )
        .all(
          resolved.fileId,
          resolved.symbolName,
          resolved.symbolId,
          resolved.fileId,
          resolved.symbolName,
          resolved.symbolId
        ) as Array<{
        file_id: number;
        path: string;
        rel_path: string;
        content_hash: string;
        package_key: string;
        line_number: number;
        start_offset: number;
        end_offset: number;
        is_dynamic: number;
        payload_json: string | null;
        confidence: string;
        owner_symbol_uid: string | null;
        owner_name: string | null;
      }>)
    : (db
        .query(
          `WITH RECURSIVE consumers(file_id, depth) AS (
             SELECT ?, 0
             UNION
             SELECT e.source_file_id, 1
             FROM symbol_edges e
             WHERE e.target_file_id IS NULL
               AND e.target_name = ?
               AND e.edge_kind = 'renders'
             UNION
             SELECT e.source_file_id, c.depth + 1
             FROM symbol_edges e
             JOIN consumers c ON e.target_file_id = c.file_id
             WHERE c.depth < 3 AND e.edge_kind IN ('imports', 'reexports', 'renders')
           )
           SELECT f.id AS file_id, f.path, f.rel_path, f.content_hash, p.package_key,
                  e.line_number, e.start_offset, e.end_offset, e.is_dynamic, e.payload_json,
                  e.confidence, ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name
           FROM (SELECT DISTINCT file_id FROM consumers WHERE file_id != ?) c
           JOIN files f ON f.id = c.file_id
           JOIN packages p ON p.id = f.package_id
           JOIN symbol_edges e ON e.source_file_id = f.id
           LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
           WHERE e.edge_kind = 'renders'
             AND (e.target_file_id = ? OR e.target_name = ?)
           ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
        )
        .all(resolved.fileId, resolved.symbolName, resolved.fileId, resolved.fileId, resolved.symbolName) as Array<{
        file_id: number;
        path: string;
        rel_path: string;
        content_hash: string;
        package_key: string;
        line_number: number;
        start_offset: number;
        end_offset: number;
        is_dynamic: number;
        payload_json: string | null;
        confidence: string;
        owner_symbol_uid: string | null;
        owner_name: string | null;
      }>);

  const impactDescriptors: RawLocationDescriptor[] = [];
  let verification: VerificationTier = 'graph';

  for (const edge of impactRenderRows) {
    if (!candidatePkgSet.has(edge.package_key)) continue;

    const payload = edge.payload_json
      ? (JSON.parse(edge.payload_json) as {
          props?: string[];
          events?: string[];
          hasDynamicSpread?: boolean;
        })
      : {};

    const matchesMember =
      !member ||
      (payload.props ?? []).includes(member) ||
      (payload.events ?? []).includes(member);
    const isDynamicSpread = Boolean(payload.hasDynamicSpread || edge.is_dynamic === 1);
    if (!matchesMember && !isDynamicSpread) continue;

    if (matchesMember) {
      impactDescriptors.push({
        packageKey: edge.package_key,
        filePath: edge.path,
        relPath: edge.rel_path,
        contentHash: edge.content_hash,
        line: edge.line_number,
        column: 0,
        startOffset: edge.start_offset,
        endOffset: edge.end_offset,
        kind: member ? `component-member:${member}` : 'component-render',
        edgeKind: 'renders',
        confidence: edge.confidence,
        ...(edge.owner_symbol_uid ? { ownerSymbolId: edge.owner_symbol_uid } : {}),
        ...(edge.owner_name ? { ownerName: edge.owner_name } : {}),
      });
    }

    if (isDynamicSpread) {
      const hash8 = edge.content_hash ? shortHashFromFull(edge.content_hash) : shortHash('');
      omissions.push({
        code: 'DYNAMIC_SPREAD',
        filePath: edge.path,
        line: edge.line_number,
        column: computeColumn(edge.path, edge.start_offset, 0),
        reason: `Dynamic attribute spread on <${resolved.symbolName}> may pass or override "${member ?? 'props'}" at runtime.`,
        sourceRef: formatSourceRef(edge.path, hash8, edge.start_offset, edge.end_offset),
      });
    }
  }

  // 2. Supplement with TypeScript semantic references for non-component symbols or member definitions
  if (resolved.symbolKind !== 'component') {
    const refs = semanticPool.findReferencesAtOffset(
      absRoot,
      resolved.filePath,
      resolved.offset,
      candidatePackages
    );
    verification = 'semantic';
    for (const r of refs) {
      if (r.isDefinition) continue;
      const meta = getFileMeta(r.filePath);
      impactDescriptors.push({
        packageKey: meta.packageKey,
        filePath: r.filePath,
        relPath: meta.relPath,
        contentHash: meta.contentHash,
        line: r.line,
        column: r.column,
        startOffset: r.startOffset,
        endOffset: r.endOffset,
        kind: 'semantic-reference',
        isWriteAccess: r.isWriteAccess,
      });
    }
  }

  const excludeGenerated = request.excludeGenerated !== false;
  const visibleDescriptors = filterGeneratedDescriptors(impactDescriptors, excludeGenerated, diagnostics);

  const { page, pagination } = paginateItems(
    visibleDescriptors,
    limit,
    request.cursor,
    workspaceRevision,
    diagnostics
  );

  return {
    scope: `${absRoot} (${candidatePackages.length} candidate package(s): ${candidatePackages.join(', ')})`,
    verification,
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      query: 'impact',
      targetSummary: member ? `${resolved.symbolName}#${member}` : resolved.symbolName,
      items: page.map(buildFromDescriptor),
      summaryByPackage: summarizeByPackage(visibleDescriptors),
    },
    pagination,
    omissions,
    diagnostics,
  };
}
