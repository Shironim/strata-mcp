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
   * Traverses component render edges (`down` or `up`) up to `maxDepth` using root-seeded
   * iterative BFS with explicit `visited` cycle guards and indexed per-node SQL lookups
   * (O(V_sub + E_sub)), avoiding global recursive CTE scans on large workspaces.
   */
  const MAX_BFS_EDGE_ROWS = 2500;
  const UI_EXT_RE = /\.(?:vue|tsx|jsx|svelte|astro)$/i;
  const compareEdgeRows = (a: CteEdgeRow, b: CteEdgeRow): number => {
    if (a.line_number !== b.line_number) return a.line_number - b.line_number;
    if (a.start_offset !== b.start_offset) return a.start_offset - b.start_offset;
    return a.node_key < b.node_key ? -1 : a.node_key > b.node_key ? 1 : 0;
  };

  type FileStatRow = {
    file_id: number;
    path: string;
    rel_path: string;
    is_page: number;
    content_hash: string;
    package_key: string;
  };
  type SymbolMiniRow = {
    id: number;
    symbol_uid: string;
    name: string;
    kind: string;
    file_id: number;
    parent_symbol_id: number | null;
    is_default: number;
    is_exported: number;
    start_offset: number;
  };
  type CachedFileStats = FileStatRow & {
    compCount: number;
    primaryComp: SymbolMiniRow | null;
    components: SymbolMiniRow[];
  };
  type RawRenderEdgeRow = {
    source_file_id: number;
    source_symbol_id: number | null;
    target_file_id: number | null;
    target_symbol_id: number | null;
    target_name: string | null;
    line_number: number;
    start_offset: number;
    end_offset: number;
    confidence: string;
  };

  const stmtFileInfo = db.query(
    `SELECT f.id AS file_id, f.path, f.rel_path, f.is_page, f.content_hash, p.package_key
     FROM files f
     JOIN packages p ON p.id = f.package_id
     WHERE f.id = ?`
  );
  const stmtFileComponents = db.query(
    `SELECT id, symbol_uid, name, kind, file_id, parent_symbol_id, is_default, is_exported, start_offset
     FROM symbols
     WHERE file_id = ? AND kind = 'component'
     ORDER BY is_default DESC, is_exported DESC, start_offset ASC`
  );
  const stmtSymbolById = db.query(
    `SELECT id, symbol_uid, name, kind, file_id, parent_symbol_id, is_default, is_exported, start_offset
     FROM symbols
     WHERE id = ?`
  );
  const stmtChildNonCompSymbols = db.query(
    `SELECT id
     FROM symbols
     WHERE parent_symbol_id = ? AND kind != 'component'`
  );
  const stmtSameFileNonCompCallees = db.query(
    `SELECT e.target_symbol_id AS id
     FROM symbol_edges e
     JOIN symbols ts ON ts.id = e.target_symbol_id AND ts.kind != 'component'
     WHERE e.source_symbol_id = ?
       AND e.source_file_id = e.target_file_id
       AND e.edge_kind = 'calls'`
  );
  const stmtSameFileCallers = db.query(
    `SELECT e.source_symbol_id AS id
     FROM symbol_edges e
     WHERE e.target_symbol_id = ?
       AND e.source_file_id = e.target_file_id
       AND e.edge_kind = 'calls'
       AND e.source_symbol_id IS NOT NULL`
  );
  const stmtReexportTargets = db.query(
    `SELECT target_file_id
     FROM symbol_edges
     WHERE source_file_id = ?
       AND edge_kind = 'reexports'
       AND target_file_id IS NOT NULL`
  );
  const stmtDownEdgesBySym = db.query(
    `SELECT source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name,
            line_number, start_offset, end_offset, confidence
     FROM symbol_edges
     WHERE source_symbol_id = ? AND edge_kind = 'renders'`
  );
  const stmtDownEdgesByFileNullSym = db.query(
    `SELECT source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name,
            line_number, start_offset, end_offset, confidence
     FROM symbol_edges
     WHERE source_file_id = ? AND edge_kind = 'renders' AND source_symbol_id IS NULL`
  );
  const stmtUpEdgesByTargetSym = db.query(
    `SELECT source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name,
            line_number, start_offset, end_offset, confidence
     FROM symbol_edges
     WHERE target_symbol_id = ? AND edge_kind = 'renders'`
  );
  const stmtUpEdgesByTargetFileNullSym = db.query(
    `SELECT source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name,
            line_number, start_offset, end_offset, confidence
     FROM symbol_edges
     WHERE target_file_id = ? AND edge_kind = 'renders' AND target_symbol_id IS NULL`
  );
  const stmtUpEdgesByTargetFileAny = db.query(
    `SELECT source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name,
            line_number, start_offset, end_offset, confidence
     FROM symbol_edges
     WHERE target_file_id = ? AND edge_kind = 'renders'`
  );
  const stmtUpEdgesByTargetNameNullFile = db.query(
    `SELECT source_file_id, source_symbol_id, target_file_id, target_symbol_id, target_name,
            line_number, start_offset, end_offset, confidence
     FROM symbol_edges
     WHERE target_name = ? AND edge_kind = 'renders' AND target_file_id IS NULL`
  );

  const fileStatsCache = new Map<number, CachedFileStats | null>();
  const symbolCache = new Map<number, SymbolMiniRow | null>();
  const barrelCache = new Map<number, number[]>();

  const getFileStats = (fileId: number): CachedFileStats | null => {
    if (fileStatsCache.has(fileId)) return fileStatsCache.get(fileId)!;
    const row = stmtFileInfo.get(fileId) as FileStatRow | null;
    if (!row) {
      fileStatsCache.set(fileId, null);
      return null;
    }
    const components = stmtFileComponents.all(fileId) as SymbolMiniRow[];
    const cached: CachedFileStats = {
      ...row,
      compCount: components.length,
      primaryComp: components[0] ?? null,
      components,
    };
    fileStatsCache.set(fileId, cached);
    return cached;
  };

  const getSymbol = (symbolId: number): SymbolMiniRow | null => {
    if (symbolCache.has(symbolId)) return symbolCache.get(symbolId)!;
    const row = stmtSymbolById.get(symbolId) as SymbolMiniRow | null;
    symbolCache.set(symbolId, row ?? null);
    return row ?? null;
  };

  const getBarrelTargetFiles = (startFileId: number): number[] => {
    const cached = barrelCache.get(startFileId);
    if (cached) return cached;
    const startStats = getFileStats(startFileId);
    if (!startStats || startStats.compCount > 0) {
      const single = [startFileId];
      barrelCache.set(startFileId, single);
      return single;
    }
    const visitedFiles = new Set<number>([startFileId]);
    const queue: Array<{ fileId: number; hop: number }> = [{ fileId: startFileId, hop: 0 }];
    const targets: number[] = [startFileId];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur.hop >= 2) continue;
      const rows = stmtReexportTargets.all(cur.fileId) as Array<{ target_file_id: number }>;
      for (const row of rows) {
        if (visitedFiles.has(row.target_file_id)) continue;
        visitedFiles.add(row.target_file_id);
        targets.push(row.target_file_id);
        queue.push({ fileId: row.target_file_id, hop: cur.hop + 1 });
      }
    }
    barrelCache.set(startFileId, targets);
    return targets;
  };

  const collectDownOwnerSymbols = (rootCompId: number): number[] => {
    const lexicalVisited = new Set<number>([rootCompId]);
    const queue: Array<{ symId: number; hop: number }> = [{ symId: rootCompId, hop: 0 }];
    const ownerSyms = new Set<number>([rootCompId]);
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur.hop >= 5) continue;
      const children = stmtChildNonCompSymbols.all(cur.symId) as Array<{ id: number }>;
      for (const ch of children) {
        if (!lexicalVisited.has(ch.id)) {
          lexicalVisited.add(ch.id);
          ownerSyms.add(ch.id);
          queue.push({ symId: ch.id, hop: cur.hop + 1 });
        }
      }
    }
    for (const symId of lexicalVisited) {
      const callees = stmtSameFileNonCompCallees.all(symId) as Array<{ id: number }>;
      for (const callee of callees) {
        ownerSyms.add(callee.id);
      }
    }
    return [...ownerSyms];
  };

  const collectLexicalOwnerComponents = (startSymId: number, out: Map<number, SymbolMiniRow>): void => {
    const seen = new Set<number>();
    let curId: number | null = startSymId;
    for (let hop = 0; hop <= 5 && curId !== null; hop++) {
      if (seen.has(curId)) break;
      seen.add(curId);
      const sym = getSymbol(curId);
      if (!sym) break;
      if (sym.kind === 'component') {
        out.set(sym.id, sym);
        return;
      }
      curId = sym.parent_symbol_id;
    }
  };

  const resolveUpOwnerComponents = (sourceSymbolId: number): SymbolMiniRow[] => {
    const owners = new Map<number, SymbolMiniRow>();
    collectLexicalOwnerComponents(sourceSymbolId, owners);
    const callers = stmtSameFileCallers.all(sourceSymbolId) as Array<{ id: number }>;
    for (const caller of callers) {
      collectLexicalOwnerComponents(caller.id, owners);
    }
    return [...owners.values()];
  };

  const queryCteEdges = (root: TreeNodeIdentity, walkDir: 'up' | 'down'): CteEdgeRow[] => {
    const result: CteEdgeRow[] = [];
    const visited = new Set<string>([root.key]);

    if (walkDir === 'down') {
      const queue: Array<{ key: string; symbolId: number | null; fileId: number; depth: number }> = [
        { key: root.key, symbolId: root.symbolId, fileId: root.fileId, depth: 0 },
      ];
      let head = 0;

      while (head < queue.length && result.length < MAX_BFS_EDGE_ROWS) {
        const cur = queue[head++]!;
        if (cur.depth >= maxDepth) continue;

        const rawEdges: RawRenderEdgeRow[] = [];
        if (cur.symbolId !== null) {
          const ownerSyms = collectDownOwnerSymbols(cur.symbolId);
          for (const ownerSymId of ownerSyms) {
            const rows = stmtDownEdgesBySym.all(ownerSymId) as RawRenderEdgeRow[];
            if (rows.length > 0) rawEdges.push(...rows);
          }
        } else {
          const sfStats = getFileStats(cur.fileId);
          if (sfStats && sfStats.compCount <= 1) {
            const rows = stmtDownEdgesByFileNullSym.all(cur.fileId) as RawRenderEdgeRow[];
            if (rows.length > 0) rawEdges.push(...rows);
          }
        }
        if (rawEdges.length === 0) continue;

        const nextRows: CteEdgeRow[] = [];
        for (const edge of rawEdges) {
          const sfStats = getFileStats(edge.source_file_id);
          if (!sfStats) continue;

          const targetComponents: SymbolMiniRow[] = [];
          if (edge.target_symbol_id !== null) {
            const ts = getSymbol(edge.target_symbol_id);
            if (ts && ts.kind === 'component') targetComponents.push(ts);
          } else if (edge.target_file_id !== null) {
            const candidateFiles = getBarrelTargetFiles(edge.target_file_id);
            for (const candFileId of candidateFiles) {
              const tfStats = getFileStats(candFileId);
              if (!tfStats || tfStats.compCount === 0) continue;
              if (tfStats.compCount === 1) {
                if (tfStats.primaryComp) targetComponents.push(tfStats.primaryComp);
              } else if (edge.target_name !== null) {
                for (const comp of tfStats.components) {
                  if (comp.name === edge.target_name) targetComponents.push(comp);
                }
              }
            }
          }

          for (const ts of targetComponents) {
            const nodeKey = `sym:${ts.id}`;
            if (nodeKey === cur.key || visited.has(nodeKey)) continue;
            const tfStats = getFileStats(ts.file_id);
            if (!tfStats) continue;
            visited.add(nodeKey);
            nextRows.push({
              depth: cur.depth + 1,
              parent_key: cur.key,
              node_key: nodeKey,
              symbol_id: ts.id,
              symbol_uid: ts.symbol_uid,
              file_id: tfStats.file_id,
              package_key: tfStats.package_key,
              file_path: tfStats.path,
              rel_path: tfStats.rel_path,
              component_name: ts.name,
              is_page: tfStats.is_page,
              src_file_path: sfStats.path,
              src_content_hash: sfStats.content_hash,
              line_number: edge.line_number,
              start_offset: edge.start_offset,
              end_offset: edge.end_offset,
              confidence: edge.confidence,
            });
          }
        }

        nextRows.sort(compareEdgeRows);
        for (const row of nextRows) {
          if (result.length >= MAX_BFS_EDGE_ROWS) {
            truncated = true;
            break;
          }
          result.push(row);
          if (row.depth < maxDepth) {
            queue.push({ key: row.node_key, symbolId: row.symbol_id, fileId: row.file_id, depth: row.depth });
          }
        }
      }
      return result;
    }

    // walkDir === 'up'
    const queue: Array<{ key: string; symbolId: number | null; fileId: number; componentName: string; depth: number }> = [
      { key: root.key, symbolId: root.symbolId, fileId: root.fileId, componentName: root.componentName, depth: 0 },
    ];
    let head = 0;

    while (head < queue.length && result.length < MAX_BFS_EDGE_ROWS) {
      const cur = queue[head++]!;
      if (cur.depth >= maxDepth) continue;

      const matched: RawRenderEdgeRow[] = [];
      if (cur.symbolId !== null) {
        const direct = stmtUpEdgesByTargetSym.all(cur.symbolId) as RawRenderEdgeRow[];
        if (direct.length > 0) matched.push(...direct);
        const byFile = stmtUpEdgesByTargetFileNullSym.all(cur.fileId) as RawRenderEdgeRow[];
        if (byFile.length > 0) {
          const curFileStats = getFileStats(cur.fileId);
          const singleCompFile = (curFileStats?.compCount ?? 0) <= 1;
          for (const edge of byFile) {
            if (singleCompFile || edge.target_name === cur.componentName) {
              matched.push(edge);
            }
          }
        }
        const byName = stmtUpEdgesByTargetNameNullFile.all(cur.componentName) as RawRenderEdgeRow[];
        if (byName.length > 0) matched.push(...byName);
      } else {
        const byFile = stmtUpEdgesByTargetFileAny.all(cur.fileId) as RawRenderEdgeRow[];
        if (byFile.length > 0) matched.push(...byFile);
      }
      if (matched.length === 0) continue;

      const nextRows: CteEdgeRow[] = [];
      for (const edge of matched) {
        const sfStats = getFileStats(edge.source_file_id);
        if (!sfStats) continue;

        const ownerComps = edge.source_symbol_id !== null ? resolveUpOwnerComponents(edge.source_symbol_id) : [];
        if (ownerComps.length > 0) {
          for (const owner of ownerComps) {
            const nodeKey = `sym:${owner.id}`;
            if (nodeKey === cur.key || visited.has(nodeKey)) continue;
            visited.add(nodeKey);
            nextRows.push({
              depth: cur.depth + 1,
              parent_key: cur.key,
              node_key: nodeKey,
              symbol_id: owner.id,
              symbol_uid: owner.symbol_uid,
              file_id: sfStats.file_id,
              package_key: sfStats.package_key,
              file_path: sfStats.path,
              rel_path: sfStats.rel_path,
              component_name: owner.name,
              is_page: sfStats.is_page,
              src_file_path: sfStats.path,
              src_content_hash: sfStats.content_hash,
              line_number: edge.line_number,
              start_offset: edge.start_offset,
              end_offset: edge.end_offset,
              confidence: edge.confidence,
            });
          }
          continue;
        }

        if (sfStats.compCount === 1 && sfStats.primaryComp) {
          const owner = sfStats.primaryComp;
          const nodeKey = `sym:${owner.id}`;
          if (nodeKey === cur.key || visited.has(nodeKey)) continue;
          visited.add(nodeKey);
          nextRows.push({
            depth: cur.depth + 1,
            parent_key: cur.key,
            node_key: nodeKey,
            symbol_id: owner.id,
            symbol_uid: owner.symbol_uid,
            file_id: sfStats.file_id,
            package_key: sfStats.package_key,
            file_path: sfStats.path,
            rel_path: sfStats.rel_path,
            component_name: owner.name,
            is_page: sfStats.is_page,
            src_file_path: sfStats.path,
            src_content_hash: sfStats.content_hash,
            line_number: edge.line_number,
            start_offset: edge.start_offset,
            end_offset: edge.end_offset,
            confidence: edge.confidence,
          });
        } else if (sfStats.compCount === 0 && (sfStats.is_page === 1 || UI_EXT_RE.test(sfStats.rel_path))) {
          const nodeKey = `file:${sfStats.file_id}`;
          if (nodeKey === cur.key || visited.has(nodeKey)) continue;
          visited.add(nodeKey);
          nextRows.push({
            depth: cur.depth + 1,
            parent_key: cur.key,
            node_key: nodeKey,
            symbol_id: null,
            symbol_uid: null,
            file_id: sfStats.file_id,
            package_key: sfStats.package_key,
            file_path: sfStats.path,
            rel_path: sfStats.rel_path,
            component_name: sfStats.rel_path,
            is_page: sfStats.is_page,
            src_file_path: sfStats.path,
            src_content_hash: sfStats.content_hash,
            line_number: edge.line_number,
            start_offset: edge.start_offset,
            end_offset: edge.end_offset,
            confidence: edge.confidence,
          });
        }
      }

      nextRows.sort(compareEdgeRows);
      for (const row of nextRows) {
        if (result.length >= MAX_BFS_EDGE_ROWS) {
          truncated = true;
          break;
        }
        result.push(row);
        if (row.depth < maxDepth) {
          queue.push({
            key: row.node_key,
            symbolId: row.symbol_id,
            fileId: row.file_id,
            componentName: row.component_name,
            depth: row.depth,
          });
        }
      }
    }
    return result;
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
