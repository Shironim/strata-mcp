import { paginateItems, type QueryEnvelope } from '../contracts';
import { ValidationError } from '../errors';
import { resolveIndexedPathWithinWorkspace } from '../source-ref';
import { summarizeByPackage } from './shared';
import type { GraphQueryContext, GraphQueryData, RawLocationDescriptor } from './types';

export function executeStateFlowQuery(ctx: GraphQueryContext): QueryEnvelope<GraphQueryData> {
  const { db, absRoot, requestedRoot, request, limit, omissions, diagnostics, workspaceRevision } = ctx;
  const { computeColumn, buildFromDescriptor } = ctx.builder;

  const stateName = request.target.symbol ?? request.target.member;
  if (!stateName) {
    throw new ValidationError('stateFlow requires target.symbol (e.g. "useOrderStore").');
  }

  const scopePkgs = request.scope?.packages;
  const stateEdgeQuery = db.query(
    `SELECT f.path AS file_path, f.rel_path, f.content_hash, p.package_key,
            e.edge_kind, e.line_number, e.start_offset, e.end_offset
     FROM symbol_edges e
     JOIN files f ON f.id = e.source_file_id
     JOIN packages p ON p.id = f.package_id
     WHERE e.target_name = ?
       AND e.edge_kind IN ('reads_state', 'writes_state', 'watches_state', 'calls', 'provides_context', 'consumes_context')
     ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC`
  );
  type StateEdgeRow = {
    file_path: string;
    rel_path: string;
    content_hash: string;
    package_key: string;
    edge_kind: string;
    line_number: number;
    start_offset: number;
    end_offset: number;
  };

  let resolvedStateKey = stateName;
  let rows = stateEdgeQuery.all(stateName) as StateEdgeRow[];

  if (rows.length === 0) {
    const aliasRow = db
      .query(
        `SELECT e.target_name AS state_key
         FROM symbol_edges e
         JOIN files f ON f.id = e.source_file_id
         WHERE e.edge_kind IN ('reads_state', 'writes_state')
           AND json_extract(e.payload_json, '$.stateVar') = ?
           AND (? IS NULL OR f.path = ?)
         LIMIT 1`
      )
      .get(
        stateName,
        request.target.file ? resolveIndexedPathWithinWorkspace(db, absRoot, requestedRoot, request.target.file) : null,
        request.target.file ? resolveIndexedPathWithinWorkspace(db, absRoot, requestedRoot, request.target.file) : null
      ) as { state_key: string } | null;

    if (aliasRow?.state_key) {
      resolvedStateKey = aliasRow.state_key;
      rows = stateEdgeQuery.all(resolvedStateKey) as StateEdgeRow[];
    } else {
      const storeIdRow = db
        .query(
          `SELECT name AS store_name
           FROM symbols
           WHERE kind = 'store'
             AND json_extract(meta_json, '$.storeSchema.storeId') = ?
           LIMIT 1`
        )
        .get(stateName) as { store_name: string } | null;
      if (storeIdRow?.store_name) {
        resolvedStateKey = storeIdRow.store_name;
        rows = stateEdgeQuery.all(resolvedStateKey) as StateEdgeRow[];
      }
    }
  }

  const filtered = scopePkgs?.length
    ? rows.filter((r) => scopePkgs.includes(r.package_key))
    : rows;

  const descriptors: RawLocationDescriptor[] = filtered.map((r) => ({
    packageKey: r.package_key,
    filePath: r.file_path,
    relPath: r.rel_path,
    contentHash: r.content_hash,
    line: r.line_number,
    column: 0,
    startOffset: r.start_offset,
    endOffset: r.end_offset,
    kind: r.edge_kind,
    isWriteAccess: r.edge_kind === 'writes_state',
  }));
  if (descriptors.length === 0) {
    diagnostics.push({
      code: 'STATE_FLOW_NO_MATCHES',
      message: `No indexed state reads, writes, context providers/consumers, or store calls found for "${stateName}". Static stateFlow tracks Pinia stores (use*Store), Nuxt useState(), React Context (createContext/Provider/useContext), and Vue provide/inject.`,
    });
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
      query: 'stateFlow',
      targetSummary:
        resolvedStateKey !== stateName
          ? `state:${stateName} -> key:${resolvedStateKey}`
          : `state:${stateName}`,
      items: page.map(buildFromDescriptor),
      summaryByPackage: summarizeByPackage(descriptors),
    },
    pagination,
    omissions,
    diagnostics,
  };
}
