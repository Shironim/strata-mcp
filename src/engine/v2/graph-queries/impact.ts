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
  const { getFileMeta, computeColumn, buildFromDescriptor } = ctx.builder;

  const member = request.target.member;
  const candidatePackages = findCandidatePackagesForTarget(db, resolved, request.scope?.packages);
  const candidatePkgSet = new Set(candidatePackages);

  // 1. Single-SQL batch CTE: collect consumer render edges & surface DYNAMIC_SPREAD omissions without touching disk
  const cFilter = resolved.symbolId ? '' : ' WHERE file_id != ?';
  const whereTarget = resolved.symbolId
    ? `(
                 e.target_symbol_id = ?
                 OR (e.target_symbol_id IS NULL AND (e.target_file_id = ? OR e.target_file_id IS NULL) AND e.target_name = ?)
               )
               AND (e.source_symbol_id IS NULL OR e.source_symbol_id != ?)`
    : `(e.target_file_id = ? OR e.target_name = ?)`;
  const params = resolved.symbolId
    ? [resolved.fileId, resolved.symbolName, resolved.symbolId, resolved.fileId, resolved.symbolName, resolved.symbolId]
    : [resolved.fileId, resolved.symbolName, resolved.fileId, resolved.fileId, resolved.symbolName];

  const impactRenderRows = db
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
       FROM (SELECT DISTINCT file_id FROM consumers${cFilter}) c
       JOIN files f ON f.id = c.file_id
       JOIN packages p ON p.id = f.package_id
       JOIN symbol_edges e ON e.source_file_id = f.id
       LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
       WHERE e.edge_kind = 'renders'
         AND ${whereTarget}
       ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
    )
    .all(...params) as Array<{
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
  }>;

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

  // 2. For file-only impact queries (no symbol/symbolId/line/member), aggregate all
  //    inbound file-level consumers (imports, reexports, renders) so blast radius covers
  //    the whole file rather than only the first exported symbol.
  const isFileOnlyTarget =
    Boolean(request.target.file) &&
    !request.target.symbol &&
    !request.target.symbolId &&
    !request.target.line &&
    !member;
  const seenKeys = new Set<string>(
    impactDescriptors.map((d) => `${d.filePath}:${d.line}:${d.edgeKind ?? d.kind}`)
  );

  if (isFileOnlyTarget) {
    const fileConsumerRows = db
      .query(
        `SELECT DISTINCT f.path, f.rel_path, f.content_hash, p.package_key,
                e.edge_kind, e.line_number, e.start_offset, e.end_offset, e.confidence,
                ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name
         FROM symbol_edges e
         JOIN files f ON f.id = e.source_file_id
         JOIN packages p ON p.id = f.package_id
         LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
         WHERE e.target_file_id = ?
           AND e.source_file_id != ?
           AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls', 'reads_state', 'writes_state')
         ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
      )
      .all(resolved.fileId, resolved.fileId) as Array<{
      path: string;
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
    }>;

    for (const row of fileConsumerRows) {
      if (!candidatePkgSet.has(row.package_key)) continue;
      const key = `${row.path}:${row.line_number}:${row.edge_kind}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      impactDescriptors.push({
        packageKey: row.package_key,
        filePath: row.path,
        relPath: row.rel_path,
        contentHash: row.content_hash,
        line: row.line_number,
        column: 0,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
        kind: `file-${row.edge_kind}`,
        edgeKind: row.edge_kind,
        confidence: row.confidence,
        ...(row.owner_symbol_uid ? { ownerSymbolId: row.owner_symbol_uid } : {}),
        ...(row.owner_name ? { ownerName: row.owner_name } : {}),
      });
    }
  }

  // 3. Supplement with TypeScript semantic references for non-component symbols or member definitions
  if (!isFileOnlyTarget && resolved.symbolKind !== 'component') {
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
      const key = `${r.filePath}:${r.line}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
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

    // 3b. Merge indexed graph call/state edges so Nuxt auto-imports (whose TS findReferences
    //     stops at .nuxt/imports.d.ts) still contribute their real call-site blast radius.
    if (resolved.symbolKind !== 'position' && resolved.symbolKind !== 'file') {
      const whereGraphTarget = resolved.symbolId
        ? `(
               e.target_symbol_id = ?
               OR (e.target_symbol_id IS NULL AND e.target_file_id = ? AND e.target_name = ?)
               OR (e.target_file_id IS NULL AND e.target_name = ?)
             )
             AND (e.source_symbol_id IS NULL OR e.source_symbol_id != ?)`
        : `(e.target_file_id = ? OR (e.target_file_id IS NULL AND e.target_name = ?))
             AND e.source_file_id != ?`;
      const graphParams = resolved.symbolId
        ? [resolved.symbolId, resolved.fileId, resolved.symbolName, resolved.symbolName, resolved.symbolId]
        : [resolved.fileId, resolved.symbolName, resolved.fileId];

      const graphRows = db
        .query(
          `SELECT f.path AS file_path, f.rel_path, f.content_hash, p.package_key,
                  e.edge_kind, e.line_number, e.start_offset, e.end_offset, e.confidence,
                  ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name
           FROM symbol_edges e
           JOIN files f ON f.id = e.source_file_id
           JOIN packages p ON p.id = f.package_id
           LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
           WHERE ${whereGraphTarget}
             AND e.edge_kind IN ('calls', 'renders', 'reads_state', 'writes_state')
           ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
        )
        .all(...graphParams) as Array<{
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
      }>;

      for (const row of graphRows) {
        if (!candidatePkgSet.has(row.package_key)) continue;
        const key = `${row.file_path}:${row.line_number}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        impactDescriptors.push({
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

  const targetMeta = isFileOnlyTarget ? getFileMeta(resolved.filePath) : undefined;
  return {
    scope: `${absRoot} (${candidatePackages.length} candidate package(s): ${candidatePackages.join(', ')})`,
    verification,
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      query: 'impact',
      targetSummary: isFileOnlyTarget
        ? `${targetMeta?.relPath ?? resolved.filePath} (file-level)`
        : member
          ? `${resolved.symbolName}#${member}`
          : resolved.symbolName,
      items: page.map(buildFromDescriptor),
      summaryByPackage: summarizeByPackage(visibleDescriptors),
    },
    pagination,
    omissions,
    diagnostics,
  };
}
