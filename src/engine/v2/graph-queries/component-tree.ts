import type { QueryEnvelope } from '../contracts';
import { NotFoundError } from '../errors';
import { formatSourceRef, shortHash, shortHashFromFull } from '../source-ref';
import type {
  ComponentTreeEdgeEvidence,
  ComponentTreeNodeItem,
  GraphQueryContext,
  GraphQueryData,
  ResolvedTarget,
} from './types';

export function executeComponentTreeQuery(
  ctx: GraphQueryContext,
  resolved: ResolvedTarget
): QueryEnvelope<GraphQueryData> {
  const { db, absRoot, request, omissions, diagnostics, workspaceRevision } = ctx;
  const { getCachedFile, computeColumn } = ctx.builder;

  const direction = request.direction ?? 'up';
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

  type TreeSymbolRow = {
    id: number;
    symbol_uid: string;
    name: string;
    kind: string;
    parent_symbol_id: number | null;
    file_id: number;
    path: string;
    rel_path: string;
    content_hash: string;
    is_page: number;
    package_key: string;
  };

  type TreeFileRow = {
    id: number;
    path: string;
    rel_path: string;
    content_hash: string;
    framework: string;
    is_page: number;
    package_key: string;
    comp_count: number;
    primary_comp_id: number | null;
    primary_comp_uid: string | null;
    primary_comp_name: string | null;
  };

  const getSymbolStmt = db.prepare(
    `SELECT s.id, s.symbol_uid, s.name, s.kind, s.parent_symbol_id, s.file_id,
            f.path, f.rel_path, f.content_hash, f.is_page, p.package_key
     FROM symbols s
     JOIN files f ON f.id = s.file_id
     JOIN packages p ON p.id = f.package_id
     WHERE s.id = ?`
  );

  const getFileInfoStmt = db.prepare(
    `SELECT f.id, f.path, f.rel_path, f.content_hash, f.framework, f.is_page, p.package_key,
            (SELECT count(*) FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component') AS comp_count,
            (SELECT s.id FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
             ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_id,
            (SELECT s.symbol_uid FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
             ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_uid,
            (SELECT s.name FROM symbols s WHERE s.file_id = f.id AND s.kind = 'component'
             ORDER BY s.is_default DESC, s.is_exported DESC, s.start_offset ASC LIMIT 1) AS primary_comp_name
     FROM files f
     JOIN packages p ON p.id = f.package_id
     WHERE f.id = ?`
  );

  const getFileComponentsStmt = db.prepare(
    `SELECT id, symbol_uid, name, kind, parent_symbol_id, file_id
     FROM symbols
     WHERE file_id = ? AND kind = 'component'
     ORDER BY is_default DESC, is_exported DESC, start_offset ASC`
  );

  const getChildNonComponentSymsStmt = db.prepare(
    `SELECT id FROM symbols WHERE parent_symbol_id = ? AND kind != 'component'`
  );

  const getSameFileHelperCallsDownStmt = db.prepare(
    `SELECT e.target_symbol_id
     FROM symbol_edges e
     JOIN symbols ts ON ts.id = e.target_symbol_id
     WHERE e.source_symbol_id = ?
       AND e.source_file_id = e.target_file_id
       AND e.edge_kind = 'calls'
       AND ts.kind != 'component'`
  );

  const getSameFileHelperCallsUpStmt = db.prepare(
    `SELECT e.source_symbol_id
     FROM symbol_edges e
     WHERE e.target_symbol_id = ?
       AND e.source_file_id = e.target_file_id
       AND e.edge_kind = 'calls'
       AND e.source_symbol_id IS NOT NULL`
  );

  const getBarrelReexportsStmt = db.prepare(
    `SELECT target_file_id FROM symbol_edges WHERE source_file_id = ? AND edge_kind = 'reexports' AND target_file_id IS NOT NULL`
  );

  const symCache = new Map<number, TreeSymbolRow | null>();
  const readSym = (id: number): TreeSymbolRow | null => {
    if (symCache.has(id)) return symCache.get(id)!;
    const row = (getSymbolStmt.get(id) as TreeSymbolRow | null) ?? null;
    symCache.set(id, row);
    return row;
  };

  const fileCache = new Map<number, TreeFileRow | null>();
  const readFile = (id: number): TreeFileRow | null => {
    if (fileCache.has(id)) return fileCache.get(id)!;
    const row = (getFileInfoStmt.get(id) as TreeFileRow | null) ?? null;
    fileCache.set(id, row);
    return row;
  };

  type TreeNodeIdentity = {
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
  };

  const nodeFromSym = (
    sym: TreeSymbolRow,
    evidence?: ComponentTreeEdgeEvidence
  ): TreeNodeIdentity => ({
    key: `sym:${sym.id}`,
    symbolId: sym.id,
    symbolUid: sym.symbol_uid,
    fileId: sym.file_id,
    packageKey: sym.package_key,
    filePath: sym.path,
    relPath: sym.rel_path,
    componentName: sym.name,
    isPage: sym.is_page === 1,
    ...(evidence ? { evidence } : {}),
  });

  const nodeFromFile = (
    file: TreeFileRow,
    evidence?: ComponentTreeEdgeEvidence
  ): TreeNodeIdentity => {
    if (file.primary_comp_id && file.primary_comp_name) {
      return {
        key: `sym:${file.primary_comp_id}`,
        symbolId: file.primary_comp_id,
        symbolUid: file.primary_comp_uid ?? undefined,
        fileId: file.id,
        packageKey: file.package_key,
        filePath: file.path,
        relPath: file.rel_path,
        componentName: file.primary_comp_name,
        isPage: file.is_page === 1,
        ...(evidence ? { evidence } : {}),
      };
    }
    return {
      key: `file:${file.id}`,
      symbolId: null,
      fileId: file.id,
      packageKey: file.package_key,
      filePath: file.path,
      relPath: file.rel_path,
      componentName: file.rel_path,
      isPage: file.is_page === 1,
      ...(evidence ? { evidence } : {}),
    };
  };

  const makeEvidence = (
    filePath: string,
    contentHash: string,
    line: number,
    startOffset: number,
    endOffset: number,
    edgeKind: string,
    confidence: string
  ): ComponentTreeEdgeEvidence => {
    const hash8 = contentHash ? shortHashFromFull(contentHash) : shortHash('');
    return {
      line,
      column: computeColumn(filePath, startOffset, 0),
      sourceRef: formatSourceRef(filePath, hash8, startOffset, endOffset),
      edgeKind,
      confidence,
    };
  };

  const resolveOwningComponentNodes = (
    sourceFileId: number,
    sourceSymbolId: number | null,
    evidence: ComponentTreeEdgeEvidence
  ): TreeNodeIdentity[] => {
    if (sourceSymbolId !== null) {
      const direct = readSym(sourceSymbolId);
      if (direct?.kind === 'component') {
        return [nodeFromSym(direct, evidence)];
      }
      // Walk up lexical parent_symbol_id chain to enclosing component (e.g. nested render helper)
      let cur = direct;
      for (let hop = 0; hop < 5 && cur?.parent_symbol_id; hop++) {
        const parent = readSym(cur.parent_symbol_id);
        if (!parent) break;
        if (parent.kind === 'component') {
          return [nodeFromSym(parent, evidence)];
        }
        cur = parent;
      }
      // Check 1-hop intra-file calls from a component to this helper function
      if (direct) {
        const callers = getSameFileHelperCallsUpStmt.all(direct.id) as Array<{
          source_symbol_id: number;
        }>;
        const owners: TreeNodeIdentity[] = [];
        for (const c of callers) {
          const cSym = readSym(c.source_symbol_id);
          if (!cSym) continue;
          if (cSym.kind === 'component') {
            owners.push(nodeFromSym(cSym, evidence));
          } else if (cSym.parent_symbol_id) {
            const pSym = readSym(cSym.parent_symbol_id);
            if (pSym?.kind === 'component') owners.push(nodeFromSym(pSym, evidence));
          }
        }
        if (owners.length > 0) return owners;
      }
    }

    const fInfo = readFile(sourceFileId);
    if (!fInfo) return [];
    if (fInfo.comp_count === 1 && fInfo.primary_comp_id) {
      return [nodeFromFile(fInfo, evidence)];
    }
    if (fInfo.comp_count === 0 && (fInfo.is_page === 1 || /\.(?:vue|tsx|jsx|svelte|astro)$/i.test(fInfo.rel_path))) {
      return [nodeFromFile(fInfo, evidence)];
    }
    return [];
  };

  const resolveTargetComponentNodes = (
    targetFileId: number | null,
    targetSymbolId: number | null,
    targetName: string | null,
    evidence: ComponentTreeEdgeEvidence
  ): TreeNodeIdentity[] => {
    if (targetSymbolId !== null) {
      const sym = readSym(targetSymbolId);
      if (sym && sym.kind === 'component') return [nodeFromSym(sym, evidence)];
    }
    if (targetFileId !== null) {
      const fInfo = readFile(targetFileId);
      if (!fInfo) return [];
      if (fInfo.comp_count > 0) {
        const comps = getFileComponentsStmt.all(targetFileId) as Array<{
          id: number;
          symbol_uid: string;
          name: string;
        }>;
        const matched =
          (targetName ? comps.find((c) => c.name === targetName) : undefined) ??
          (comps.length === 1 ? comps[0] : undefined);
        if (matched) {
          const sym = readSym(matched.id);
          if (sym) return [nodeFromSym(sym, evidence)];
        }
        return [];
      }
      // Fallback barrel traversal if an edge still points at a componentless barrel file
      const seenBarrels = new Set<number>([targetFileId]);
      const queue = [targetFileId];
      for (let hop = 0; hop < 2 && queue.length > 0; hop++) {
        const curId = queue.shift()!;
        const reexports = getBarrelReexportsStmt.all(curId) as Array<{ target_file_id: number }>;
        for (const re of reexports) {
          const rf = readFile(re.target_file_id);
          if (!rf) continue;
          if (rf.comp_count > 0) {
            const comps = getFileComponentsStmt.all(rf.id) as Array<{ id: number; name: string }>;
            const matched =
              (targetName ? comps.find((c) => c.name === targetName) : undefined) ?? comps[0];
            if (matched) {
              const sym = readSym(matched.id);
              if (sym) return [nodeFromSym(sym, evidence)];
            }
          } else if (!seenBarrels.has(rf.id)) {
            seenBarrels.add(rf.id);
            queue.push(rf.id);
          }
        }
      }
    }
    return [];
  };

  const maxChildrenPerNode = request.limit !== undefined ? Math.max(1, request.limit) : 50;
  const MAX_COMPONENT_TREE_NODES = request.limit !== undefined ? Math.max(1, Math.min(500, request.limit * 10)) : 500;
  let totalNodes = 0;
  let truncated = false;

  const collectDirectNeighbors = (
    nodeId: TreeNodeIdentity,
    dir: 'up' | 'down'
  ): TreeNodeIdentity[] => {
    const collected = new Map<string, TreeNodeIdentity>();

    if (dir === 'up') {
      type UpRow = {
        source_file_id: number;
        source_symbol_id: number | null;
        file_path: string;
        content_hash: string;
        line_number: number;
        start_offset: number;
        end_offset: number;
        confidence: string;
      };
      const rows = nodeId.symbolId
        ? (db
            .query(
              `SELECT e.source_file_id, e.source_symbol_id,
                      sf.path AS file_path, sf.content_hash,
                      e.line_number, e.start_offset, e.end_offset, e.confidence
               FROM symbol_edges e
               JOIN files sf ON sf.id = e.source_file_id
               WHERE e.edge_kind = 'renders'
                 AND (
                   e.target_symbol_id = ?
                   OR (
                     e.target_symbol_id IS NULL
                     AND e.target_file_id = ?
                     AND (
                       e.target_name = ?
                       OR (SELECT count(*) FROM symbols cs WHERE cs.file_id = ? AND cs.kind = 'component') <= 1
                     )
                   )
                   OR (e.target_file_id IS NULL AND e.target_name = ?)
                 )`
            )
            .all(
              nodeId.symbolId,
              nodeId.fileId,
              nodeId.componentName,
              nodeId.fileId,
              nodeId.componentName
            ) as UpRow[])
        : (db
            .query(
              `SELECT e.source_file_id, e.source_symbol_id,
                      sf.path AS file_path, sf.content_hash,
                      e.line_number, e.start_offset, e.end_offset, e.confidence
               FROM symbol_edges e
               JOIN files sf ON sf.id = e.source_file_id
               WHERE e.edge_kind = 'renders'
                 AND e.target_file_id = ?`
            )
            .all(nodeId.fileId) as UpRow[]);

      for (const r of rows) {
        const ev = makeEvidence(
          r.file_path,
          r.content_hash,
          r.line_number,
          r.start_offset,
          r.end_offset,
          'renders',
          r.confidence
        );
        for (const owner of resolveOwningComponentNodes(r.source_file_id, r.source_symbol_id, ev)) {
          if (owner.key !== nodeId.key && !collected.has(owner.key)) {
            collected.set(owner.key, owner);
          }
        }
      }
    } else {
      type DownRow = {
        target_file_id: number | null;
        target_symbol_id: number | null;
        target_name: string | null;
        file_path: string;
        content_hash: string;
        line_number: number;
        start_offset: number;
        end_offset: number;
        confidence: string;
      };

      let rows: DownRow[] = [];
      if (nodeId.symbolId) {
        // Include nested non-component helpers (parent_symbol_id) & 1-hop intra-file helper calls
        const ownerSymIds = new Set<number>([nodeId.symbolId]);
        const bfsQueue = [nodeId.symbolId];
        while (bfsQueue.length > 0 && ownerSymIds.size < 64) {
          const cur = bfsQueue.shift()!;
          for (const ch of getChildNonComponentSymsStmt.all(cur) as Array<{ id: number }>) {
            if (!ownerSymIds.has(ch.id)) {
              ownerSymIds.add(ch.id);
              bfsQueue.push(ch.id);
            }
          }
          for (const hc of getSameFileHelperCallsDownStmt.all(cur) as Array<{ target_symbol_id: number }>) {
            if (!ownerSymIds.has(hc.target_symbol_id)) {
              ownerSymIds.add(hc.target_symbol_id);
            }
          }
        }
        const ownerIdList = [...ownerSymIds];
        const fInfo = readFile(nodeId.fileId);
        const includeFileLevelNullSource = Boolean(fInfo && fInfo.comp_count <= 1);
        rows = db
          .query(
            `SELECT e.target_file_id, e.target_symbol_id, e.target_name,
                    sf.path AS file_path, sf.content_hash,
                    e.line_number, e.start_offset, e.end_offset, e.confidence
             FROM symbol_edges e
             JOIN files sf ON sf.id = e.source_file_id
             WHERE e.edge_kind = 'renders'
               AND (
                 e.source_symbol_id IN (${ownerIdList.map(() => '?').join(',')})
                 ${includeFileLevelNullSource ? 'OR (e.source_file_id = ? AND e.source_symbol_id IS NULL)' : ''}
               )
             ORDER BY e.line_number ASC, e.start_offset ASC`
          )
          .all(...(includeFileLevelNullSource ? [...ownerIdList, nodeId.fileId] : ownerIdList)) as DownRow[];
      } else {
        rows = db
          .query(
            `SELECT e.target_file_id, e.target_symbol_id, e.target_name,
                    sf.path AS file_path, sf.content_hash,
                    e.line_number, e.start_offset, e.end_offset, e.confidence
             FROM symbol_edges e
             JOIN files sf ON sf.id = e.source_file_id
             WHERE e.edge_kind = 'renders'
               AND e.source_file_id = ?
               AND e.source_symbol_id IS NULL
             ORDER BY e.line_number ASC, e.start_offset ASC`
          )
          .all(nodeId.fileId) as DownRow[];
      }

      for (const r of rows) {
        const ev = makeEvidence(
          r.file_path,
          r.content_hash,
          r.line_number,
          r.start_offset,
          r.end_offset,
          'renders',
          r.confidence
        );
        for (const target of resolveTargetComponentNodes(
          r.target_file_id,
          r.target_symbol_id,
          r.target_name,
          ev
        )) {
          if (target.key !== nodeId.key && !collected.has(target.key)) {
            collected.set(target.key, target);
          }
        }
      }
    }

    return [...collected.values()];
  };

  const buildBranch = (
    identity: TreeNodeIdentity,
    depth: number,
    walkDir: 'up' | 'down',
    expanded: Set<string>,
    pathVisited: Set<string>
  ): ComponentTreeNodeItem => {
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

    for (const nextIdentity of collectDirectNeighbors(identity, walkDir)) {
      if (pathVisited.has(nextIdentity.key)) continue;
      if (isExcludedRelPath(nextIdentity.relPath)) continue;
      if (node.children.length >= maxChildrenPerNode || totalNodes >= MAX_COMPONENT_TREE_NODES) {
        truncated = true;
        break;
      }
      if (scopePkgs && !scopePkgs.has(nextIdentity.packageKey)) continue;
      pathVisited.add(nextIdentity.key);
      node.children.push(buildBranch(nextIdentity, depth + 1, walkDir, expanded, pathVisited));
      pathVisited.delete(nextIdentity.key);
    }
    return node;
  };

  let rootIdentity: TreeNodeIdentity | null = null;
  if (resolved.symbolId) {
    const sym = readSym(resolved.symbolId);
    if (sym) rootIdentity = nodeFromSym(sym);
  }
  if (!rootIdentity) {
    const fInfo = readFile(resolved.fileId);
    if (!fInfo) throw new NotFoundError(`Indexed file not found: "${resolved.filePath}"`);
    rootIdentity = nodeFromFile(fInfo);
  }

  let tree: ComponentTreeNodeItem;
  if (direction === 'both') {
    // Separate upward ancestor chain from downward rendered subtree so layout hubs never fan-out into sibling pages
    const downTree = buildBranch(rootIdentity, 0, 'down', new Set<string>(), new Set([rootIdentity.key]));
    const upRoot = buildBranch(rootIdentity, 0, 'up', new Set<string>(), new Set([rootIdentity.key]));
    // buildBranch incremented totalNodes twice for rootIdentity; normalize count to avoid off-by-one
    totalNodes = Math.max(1, totalNodes - 1);
    tree = {
      ...downTree,
      ancestors: upRoot.children,
    };
  } else {
    tree = buildBranch(rootIdentity, 0, direction, new Set<string>(), new Set([rootIdentity.key]));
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
