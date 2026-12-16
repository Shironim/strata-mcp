import type { QueryEnvelope } from '../contracts';
import { NotFoundError } from '../errors';
import { formatSourceRef, shortHash, shortHashFromFull } from '../source-ref';
import { normalizeGraphDirection } from './shared';
import type {
  ComponentTreeEdgeEvidence,
  ComponentTreeNodeItem,
  GraphQueryContext,
  GraphQueryData,
  ResolvedTarget,
} from './types';

interface TreeNodeIdentity {
  key: string;
  symbolId: number | null;
  symbolUid?: string;
  fileId: number;
  packageKey: string;
  filePath: string;
  relPath: string;
  componentName: string;
  isPage: boolean;
  evidence?: ComponentTreeEdgeEvidence;
}

interface CteEdgeRow {
  depth: number;
  parent_key: string;
  node_key: string;
  symbol_id: number | null;
  symbol_uid: string | null;
  file_id: number;
  package_key: string;
  file_path: string;
  rel_path: string;
  component_name: string;
  is_page: number;
  src_file_path: string;
  src_content_hash: string;
  line_number: number;
  start_offset: number;
  end_offset: number;
  confidence: string;
}

export function executeComponentTreeQuery(
  ctx: GraphQueryContext,
  resolved: ResolvedTarget
): QueryEnvelope<GraphQueryData> {
  const { db, absRoot, request, omissions, diagnostics, workspaceRevision } = ctx;
  const { computeColumn } = ctx.builder;

  const direction = normalizeGraphDirection(request.direction);
  const maxDepth = Math.max(1, Math.min(8, Math.trunc(request.scope?.maxDepth ?? 4)));
  const scopePkgs = request.scope?.packages ? new Set(request.scope.packages) : null;
  const excludePathFragments = (request.scope?.excludePaths ?? [])
    .map((p) => p.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\*+/g, '').toLowerCase())
    .filter(Boolean);
  const isExcludedRelPath = (relPath: string): boolean => {
    if (excludePathFragments.length === 0) return false;
    const norm = relPath.replace(/\\/g, '/').toLowerCase();
    return excludePathFragments.some((frag) => norm.includes(frag));
  };

  type RootSymRow = {
    id: number;
    symbol_uid: string;
    name: string;
    file_id: number;
    path: string;
    rel_path: string;
    is_page: number;
    package_key: string;
  };
  type RootFileRow = {
    id: number;
    path: string;
    rel_path: string;
    is_page: number;
    package_key: string;
    primary_comp_id: number | null;
    primary_comp_uid: string | null;
    primary_comp_name: string | null;
  };

  let rootIdentity: TreeNodeIdentity | null = null;
  if (resolved.symbolId) {
    const sym = db
      .query(
        `SELECT s.id, s.symbol_uid, s.name, s.file_id, f.path, f.rel_path, f.is_page, p.package_key
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         JOIN packages p ON p.id = f.package_id
         WHERE s.id = ?`
      )
      .get(resolved.symbolId) as RootSymRow | null;
    if (sym) {
      rootIdentity = {
        key: `sym:${sym.id}`,
        symbolId: sym.id,
        symbolUid: sym.symbol_uid,
        fileId: sym.file_id,
        packageKey: sym.package_key,
        filePath: sym.path,
        relPath: sym.rel_path,
        componentName: sym.name,
        isPage: sym.is_page === 1,
      };
    }
  }
  if (!rootIdentity) {
    const fInfo = db
      .query(
        `SELECT f.id, f.path, f.rel_path, f.is_page, p.package_key,
                (SELECT s.id FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
                 ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_id,
                (SELECT s.symbol_uid FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
                 ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_uid,
                (SELECT s.name FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
                 ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_name
         FROM files f
         JOIN packages p ON p.id = f.package_id
         WHERE f.id = ?`
      )
      .get(resolved.fileId) as RootFileRow | null;
    if (!fInfo) throw new NotFoundError(`Indexed file not found: "${resolved.filePath}"`);
    rootIdentity =
      fInfo.primary_comp_id && fInfo.primary_comp_name
        ? {
            key: `sym:${fInfo.primary_comp_id}`,
            symbolId: fInfo.primary_comp_id,
            symbolUid: fInfo.primary_comp_uid ?? undefined,
            fileId: fInfo.id,
            packageKey: fInfo.package_key,
            filePath: fInfo.path,
            relPath: fInfo.rel_path,
            componentName: fInfo.primary_comp_name,
            isPage: fInfo.is_page === 1,
          }
        : {
            key: `file:${fInfo.id}`,
            symbolId: null,
            fileId: fInfo.id,
            packageKey: fInfo.package_key,
            filePath: fInfo.path,
            relPath: fInfo.rel_path,
            componentName: fInfo.rel_path,
            isPage: fInfo.is_page === 1,
          };
  }

  const maxChildrenPerNode = request.limit !== undefined ? Math.max(1, request.limit) : 50;
  const MAX_COMPONENT_TREE_NODES =
    request.limit !== undefined ? Math.max(1, Math.min(500, request.limit * 10)) : 500;
  let totalNodes = 0;
  let truncated = false;

  const makeEvidence = (row: CteEdgeRow): ComponentTreeEdgeEvidence => {
    const hash8 = row.src_content_hash ? shortHashFromFull(row.src_content_hash) : shortHash('');
    return {
      line: row.line_number,
      column: computeColumn(row.src_file_path, row.start_offset, 0),
      sourceRef: formatSourceRef(row.src_file_path, hash8, row.start_offset, row.end_offset),
      edgeKind: 'renders',
      confidence: row.confidence,
    };
  };

  /**
   * Executes a single SQLite `WITH RECURSIVE` CTE query to traverse component render edges
   * (`down` or `up`) up to `maxDepth` with cycle prevention and helper/barrel resolution.
   */
  const queryCteEdges = (root: TreeNodeIdentity, walkDir: 'up' | 'down'): CteEdgeRow[] => {
    if (walkDir === 'down') {
      const sql = `
        WITH RECURSIVE
        file_comp_stats AS (
          SELECT f.id AS file_id,
                 f.path,
                 f.rel_path,
                 f.is_page,
                 p.package_key,
                 (SELECT count(*) FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component') AS comp_count
          FROM files f
          JOIN packages p ON p.id = f.package_id
        ),
        lexical_children(root_comp_id, sym_id, hop) AS (
          SELECT id, id, 0 FROM symbols WHERE kind = 'component'
          UNION ALL
          SELECT lc.root_comp_id, ch.id, lc.hop + 1
          FROM lexical_children lc
          JOIN symbols ch ON ch.parent_symbol_id = lc.sym_id AND ch.kind != 'component'
          WHERE lc.hop < 5
        ),
        down_owner_syms(root_comp_id, sym_id) AS (
          SELECT root_comp_id, sym_id FROM lexical_children
          UNION
          SELECT lc.root_comp_id, e.target_symbol_id
          FROM lexical_children lc
          JOIN symbol_edges e ON e.source_symbol_id = lc.sym_id
           AND e.source_file_id = e.target_file_id
           AND e.edge_kind = 'calls'
          JOIN symbols ts ON ts.id = e.target_symbol_id AND ts.kind != 'component'
        ),
        barrel_chain(start_file_id, file_id, hop) AS (
          SELECT f.id, f.id, 0
          FROM files f
          JOIN file_comp_stats fcs ON fcs.file_id = f.id
          WHERE fcs.comp_count = 0
          UNION ALL
          SELECT bc.start_file_id, e.target_file_id, bc.hop + 1
          FROM barrel_chain bc
          JOIN symbol_edges e ON e.source_file_id = bc.file_id
           AND e.edge_kind = 'reexports'
           AND e.target_file_id IS NOT NULL
          WHERE bc.hop < 2
        ),
        resolved_down_edges AS (
          SELECT
            CASE
              WHEN e.source_symbol_id IS NOT NULL THEN 'sym:' || dos.root_comp_id
              ELSE 'file:' || e.source_file_id
            END AS from_key,
            'sym:' || ts.id AS to_key,
            ts.id AS to_symbol_id,
            ts.symbol_uid AS to_symbol_uid,
            tf.file_id AS to_file_id,
            tf.package_key AS to_package_key,
            tf.path AS to_file_path,
            tf.rel_path AS to_rel_path,
            ts.name AS to_component_name,
            tf.is_page AS to_is_page,
            sf.path AS src_file_path,
            sf.content_hash AS src_content_hash,
            e.line_number,
            e.start_offset,
            e.end_offset,
            e.confidence
          FROM symbol_edges e
          JOIN files sf ON sf.id = e.source_file_id
          LEFT JOIN down_owner_syms dos ON dos.sym_id = e.source_symbol_id
          LEFT JOIN file_comp_stats sfcs ON sfcs.file_id = e.source_file_id
          LEFT JOIN barrel_chain bc ON e.target_symbol_id IS NULL AND bc.start_file_id = e.target_file_id
          JOIN symbols ts ON (
            (e.target_symbol_id IS NOT NULL AND ts.id = e.target_symbol_id AND ts.kind = 'component')
            OR (
              e.target_symbol_id IS NULL
              AND ts.file_id = COALESCE(bc.file_id, e.target_file_id)
              AND ts.kind = 'component'
              AND (
                ts.name = e.target_name
                OR (SELECT count(*) FROM symbols s2 WHERE s2.file_id = ts.file_id AND s2.kind = 'component') = 1
              )
            )
          )
          JOIN file_comp_stats tf ON tf.file_id = ts.file_id
          WHERE e.edge_kind = 'renders'
            AND (
              (e.source_symbol_id IS NOT NULL AND dos.root_comp_id IS NOT NULL)
              OR (e.source_symbol_id IS NULL AND sfcs.comp_count <= 1)
            )
        ),
        tree_walk(
          depth, parent_key, node_key, symbol_id, symbol_uid, file_id, package_key,
          file_path, rel_path, component_name, is_page,
          src_file_path, src_content_hash, line_number, start_offset, end_offset, confidence, path_keys
        ) AS (
          SELECT
            0,
            CAST(NULL AS TEXT),
            ?,
            CAST(? AS INTEGER),
            CAST(NULL AS TEXT),
            ?,
            '',
            '',
            '',
            '',
            0,
            '',
            '',
            0,
            0,
            0,
            '',
            '|' || ? || '|'
          UNION ALL
          SELECT
            w.depth + 1,
            w.node_key,
            r.to_key,
            r.to_symbol_id,
            r.to_symbol_uid,
            r.to_file_id,
            r.to_package_key,
            r.to_file_path,
            r.to_rel_path,
            r.to_component_name,
            r.to_is_page,
            r.src_file_path,
            r.src_content_hash,
            r.line_number,
            r.start_offset,
            r.end_offset,
            r.confidence,
            w.path_keys || r.to_key || '|'
          FROM tree_walk w
          JOIN resolved_down_edges r ON r.from_key = w.node_key
          WHERE w.depth < ?
            AND r.to_key != w.node_key
            AND instr(w.path_keys, '|' || r.to_key || '|') = 0
        )
        SELECT depth, parent_key, node_key, symbol_id, symbol_uid, file_id, package_key,
               file_path, rel_path, component_name, is_page,
               src_file_path, src_content_hash, line_number, start_offset, end_offset, confidence
        FROM tree_walk
        WHERE depth > 0
        ORDER BY depth ASC, line_number ASC, start_offset ASC, node_key ASC
        LIMIT 2500
      `;
      return db
        .query(sql)
        .all(root.key, root.symbolId, root.fileId, root.key, maxDepth) as CteEdgeRow[];
    }

    // walkDir === 'up'
    const sql = `
      WITH RECURSIVE
      file_comp_stats AS (
        SELECT f.id AS file_id,
               f.path,
               f.rel_path,
               f.is_page,
               p.package_key,
               (SELECT count(*) FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component') AS comp_count,
               (SELECT s.id FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
                ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_id,
               (SELECT s.symbol_uid FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
                ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_uid,
               (SELECT s.name FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
                ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_name
        FROM files f
        JOIN packages p ON p.id = f.package_id
      ),
      lexical_ancestors(sym_id, comp_id, hop) AS (
        SELECT id, id, 0 FROM symbols WHERE kind = 'component'
        UNION ALL
        SELECT ch.id, la.comp_id, la.hop + 1
        FROM lexical_ancestors la
        JOIN symbols ch ON ch.parent_symbol_id = la.sym_id AND ch.kind != 'component'
        WHERE la.hop < 5
      ),
      up_owner_syms(sym_id, owner_comp_id) AS (
        SELECT sym_id, comp_id FROM lexical_ancestors
        UNION
        SELECT e.target_symbol_id, la.comp_id
        FROM symbol_edges e
        JOIN lexical_ancestors la ON la.sym_id = e.source_symbol_id
        WHERE e.source_file_id = e.target_file_id
          AND e.edge_kind = 'calls'
          AND e.target_symbol_id IS NOT NULL
      ),
      tree_walk(
        depth, parent_key, node_key, symbol_id, symbol_uid, file_id, package_key,
        file_path, rel_path, component_name, is_page,
        src_file_path, src_content_hash, line_number, start_offset, end_offset, confidence, path_keys
      ) AS (
        SELECT
          0,
          CAST(NULL AS TEXT),
          ?,
          CAST(? AS INTEGER),
          CAST(NULL AS TEXT),
          ?,
          '',
          '',
          '',
          ?,
          0,
          '',
          '',
          0,
          0,
          0,
          '',
          '|' || ? || '|'
        UNION ALL
        SELECT
          w.depth + 1,
          w.node_key,
          COALESCE(
            'sym:' || owner_sym.id,
            CASE
              WHEN sfcs.comp_count = 1 AND sfcs.primary_comp_id IS NOT NULL THEN 'sym:' || sfcs.primary_comp_id
              ELSE 'file:' || sfcs.file_id
            END
          ) AS next_key,
          COALESCE(owner_sym.id, CASE WHEN sfcs.comp_count = 1 THEN sfcs.primary_comp_id ELSE NULL END),
          COALESCE(owner_sym.symbol_uid, CASE WHEN sfcs.comp_count = 1 THEN sfcs.primary_comp_uid ELSE NULL END),
          sfcs.file_id,
          sfcs.package_key,
          sfcs.path,
          sfcs.rel_path,
          COALESCE(owner_sym.name, CASE WHEN sfcs.comp_count = 1 THEN sfcs.primary_comp_name ELSE sfcs.rel_path END),
          sfcs.is_page,
          sfcs.path,
          sf.content_hash,
          e.line_number,
          e.start_offset,
          e.end_offset,
          e.confidence,
          w.path_keys || COALESCE(
            'sym:' || owner_sym.id,
            CASE
              WHEN sfcs.comp_count = 1 AND sfcs.primary_comp_id IS NOT NULL THEN 'sym:' || sfcs.primary_comp_id
              ELSE 'file:' || sfcs.file_id
            END
          ) || '|'
        FROM tree_walk w
        JOIN symbol_edges e ON e.edge_kind = 'renders'
          AND (
            (
              w.symbol_id IS NOT NULL
              AND (
                e.target_symbol_id = w.symbol_id
                OR (
                  e.target_symbol_id IS NULL
                  AND e.target_file_id = w.file_id
                  AND (
                    e.target_name = w.component_name
                    OR (SELECT count(*) FROM symbols cs WHERE cs.file_id = w.file_id AND cs.kind = 'component') <= 1
                  )
                )
                OR (e.target_file_id IS NULL AND e.target_name = w.component_name)
              )
            )
            OR (w.symbol_id IS NULL AND e.target_file_id = w.file_id)
          )
        JOIN files sf ON sf.id = e.source_file_id
        JOIN file_comp_stats sfcs ON sfcs.file_id = e.source_file_id
        LEFT JOIN up_owner_syms uos ON uos.sym_id = e.source_symbol_id
        LEFT JOIN symbols owner_sym ON owner_sym.id = uos.owner_comp_id
        WHERE w.depth < ?
          AND (
            owner_sym.id IS NOT NULL
            OR (sfcs.comp_count = 1 AND sfcs.primary_comp_id IS NOT NULL)
            OR (
              sfcs.comp_count = 0
              AND (
                sfcs.is_page = 1
                OR sfcs.rel_path LIKE '%.vue'
                OR sfcs.rel_path LIKE '%.tsx'
                OR sfcs.rel_path LIKE '%.jsx'
                OR sfcs.rel_path LIKE '%.svelte'
                OR sfcs.rel_path LIKE '%.astro'
              )
            )
          )
          AND COALESCE(
            'sym:' || owner_sym.id,
            CASE
              WHEN sfcs.comp_count = 1 AND sfcs.primary_comp_id IS NOT NULL THEN 'sym:' || sfcs.primary_comp_id
              ELSE 'file:' || sfcs.file_id
            END
          ) != w.node_key
          AND instr(
            w.path_keys,
            '|' || COALESCE(
              'sym:' || owner_sym.id,
              CASE
                WHEN sfcs.comp_count = 1 AND sfcs.primary_comp_id IS NOT NULL THEN 'sym:' || sfcs.primary_comp_id
                ELSE 'file:' || sfcs.file_id
              END
            ) || '|'
          ) = 0
      )
      SELECT depth, parent_key, node_key, symbol_id, symbol_uid, file_id, package_key,
             file_path, rel_path, component_name, is_page,
             src_file_path, src_content_hash, line_number, start_offset, end_offset, confidence
      FROM tree_walk
      WHERE depth > 0
      ORDER BY depth ASC, line_number ASC, start_offset ASC, node_key ASC
      LIMIT 2500
    `;
    return db
      .query(sql)
      .all(root.key, root.symbolId, root.fileId, root.componentName, root.key, maxDepth) as CteEdgeRow[];
  };

  const assembleBranchFromCte = (
    root: TreeNodeIdentity,
    walkDir: 'up' | 'down'
  ): ComponentTreeNodeItem => {
    const cteRows = queryCteEdges(root, walkDir);
    const edgesByParentAtDepth = new Map<string, CteEdgeRow[]>();
    for (const row of cteRows) {
      const groupKey = `${row.depth}\0${row.parent_key}`;
      let list = edgesByParentAtDepth.get(groupKey);
      if (!list) {
        list = [];
        edgesByParentAtDepth.set(groupKey, list);
      }
      if (!list.some((existing) => existing.node_key === row.node_key)) {
        list.push(row);
      }
    }

    const expanded = new Set<string>();
    const buildNode = (identity: TreeNodeIdentity, depth: number): ComponentTreeNodeItem => {
      totalNodes++;
      const node: ComponentTreeNodeItem = {
        ...(identity.symbolUid ? { symbolId: identity.symbolUid } : {}),
        nodeKind: identity.symbolUid ? 'component' : identity.isPage ? 'route' : 'file',
        packageKey: identity.packageKey,
        filePath: identity.filePath,
        relPath: identity.relPath,
        componentName: identity.componentName,
        depth,
        isPage: identity.isPage,
        ...(identity.evidence ? { evidence: identity.evidence } : {}),
        children: [],
      };
      if (depth >= maxDepth || expanded.has(identity.key)) return node;
      expanded.add(identity.key);

      const childRows = edgesByParentAtDepth.get(`${depth + 1}\0${identity.key}`) ?? [];
      for (const row of childRows) {
        if (isExcludedRelPath(row.rel_path)) continue;
        if (node.children.length >= maxChildrenPerNode || totalNodes >= MAX_COMPONENT_TREE_NODES) {
          truncated = true;
          break;
        }
        if (scopePkgs && !scopePkgs.has(row.package_key)) continue;
        node.children.push(
          buildNode(
            {
              key: row.node_key,
              symbolId: row.symbol_id,
              symbolUid: row.symbol_uid ?? undefined,
              fileId: row.file_id,
              packageKey: row.package_key,
              filePath: row.file_path,
              relPath: row.rel_path,
              componentName: row.component_name,
              isPage: row.is_page === 1,
              evidence: makeEvidence(row),
            },
            depth + 1
          )
        );
      }
      return node;
    };

    return buildNode(root, 0);
  };

  let tree: ComponentTreeNodeItem;
  if (direction === 'both') {
    const downTree = assembleBranchFromCte(rootIdentity, 'down');
    const upRoot = assembleBranchFromCte(rootIdentity, 'up');
    totalNodes = Math.max(1, totalNodes - 1);
    tree = {
      ...downTree,
      ancestors: upRoot.children,
    };
  } else {
    tree = assembleBranchFromCte(rootIdentity, direction);
  }

  if (truncated) {
    diagnostics.push({
      code: 'COMPONENT_TREE_TRUNCATED',
      message: `Component tree traversal reached the ${MAX_COMPONENT_TREE_NODES}-node cap; narrow scope.packages or reduce maxDepth for a focused view.`,
    });
  }

  return {
    scope: absRoot,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      query: 'componentTree',
      targetSummary: `${resolved.symbolName} (${direction}, maxDepth=${maxDepth})`,
      tree,
    },
    omissions,
    diagnostics,
  };
}
