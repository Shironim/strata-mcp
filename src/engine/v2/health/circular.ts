import type { Database } from 'bun:sqlite';
import { safeJsonParse } from '../../../utils/json';
import type { CircularDependencyItem, HealthSignalOptions } from './types';

/**
 * Detects runtime circular file/component dependencies via Tarjan's Strongly Connected Components (O(V + E)),
 * excluding TypeScript `import type` edges to avoid false positives.
 */
export function computeCircularDependencies(
  db: Database,
  packageKey?: string,
  options?: Pick<HealthSignalOptions, 'excludeMatcher'>
): CircularDependencyItem[] {
  const edgeRows = db
    .query(
      `SELECT DISTINCT
         sp.package_key AS source_package,
         tp.package_key AS target_package,
         sf.id AS source_id,
         sf.path AS source_path,
         sf.rel_path AS source_rel,
         tf.id AS target_id,
         tf.path AS target_path,
         tf.rel_path AS target_rel,
         e.edge_kind,
         e.payload_json
       FROM symbol_edges e
       JOIN files sf ON sf.id = e.source_file_id
       JOIN packages sp ON sp.id = sf.package_id
       JOIN files tf ON tf.id = e.target_file_id
       JOIN packages tp ON tp.id = tf.package_id
       WHERE e.target_file_id IS NOT NULL
         AND e.source_file_id != e.target_file_id
         AND e.edge_kind IN ('imports', 'reexports', 'renders')
         AND (? IS NULL OR sp.package_key = ? OR tp.package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null, packageKey ?? null) as Array<{
    source_package: string;
    target_package: string;
    source_id: number;
    source_path: string;
    source_rel: string;
    target_id: number;
    target_path: string;
    target_rel: string;
    edge_kind: string;
    payload_json: string | null;
  }>;

  if (edgeRows.length === 0) return [];

  interface NodeMeta {
    id: number;
    packageKey: string;
    filePath: string;
    relPath: string;
  }
  interface DirectedEdge {
    to: number;
    edgeKind: string;
  }

  const excludeMatcher = options?.excludeMatcher;
  const nodeMeta = new Map<number, NodeMeta>();
  const adj = new Map<number, DirectedEdge[]>();
  const seenEdgePair = new Set<string>();

  for (const r of edgeRows) {
    if (excludeMatcher && (excludeMatcher(r.source_rel) || excludeMatcher(r.target_rel))) {
      continue;
    }
    if (r.edge_kind === 'imports' && r.payload_json) {
      const payload = safeJsonParse<{ isTypeOnly?: boolean }>(r.payload_json, {});
      if (payload.isTypeOnly) continue;
    }

    if (!nodeMeta.has(r.source_id)) {
      nodeMeta.set(r.source_id, {
        id: r.source_id,
        packageKey: r.source_package,
        filePath: r.source_path,
        relPath: r.source_rel,
      });
    }
    if (!nodeMeta.has(r.target_id)) {
      nodeMeta.set(r.target_id, {
        id: r.target_id,
        packageKey: r.target_package,
        filePath: r.target_path,
        relPath: r.target_rel,
      });
    }

    const dedupKey = `${r.source_id}\0${r.target_id}\0${r.edge_kind}`;
    if (seenEdgePair.has(dedupKey)) continue;
    seenEdgePair.add(dedupKey);

    let list = adj.get(r.source_id);
    if (!list) {
      list = [];
      adj.set(r.source_id, list);
    }
    list.push({ to: r.target_id, edgeKind: r.edge_kind });
  }

  if (adj.size === 0) return [];

  // Deterministic neighbor ordering by target relPath
  for (const list of adj.values()) {
    list.sort((a, b) => {
      const relA = nodeMeta.get(a.to)?.relPath ?? '';
      const relB = nodeMeta.get(b.to)?.relPath ?? '';
      return relA.localeCompare(relB) || a.edgeKind.localeCompare(b.edgeKind);
    });
  }

  // Iterative Tarjan SCC to avoid call-stack overflow on deep workspaces
  let indexCounter = 0;
  const indices = new Map<number, number>();
  const lowlink = new Map<number, number>();
  const onStack = new Set<number>();
  const tarjanStack: number[] = [];
  const sccs: number[][] = [];

  const sortedNodes = [...adj.keys()].sort((a, b) =>
    (nodeMeta.get(a)?.relPath ?? '').localeCompare(nodeMeta.get(b)?.relPath ?? '')
  );

  for (const rootId of sortedNodes) {
    if (indices.has(rootId)) continue;

    interface Frame {
      v: number;
      edgeIdx: number;
    }
    const callStack: Frame[] = [{ v: rootId, edgeIdx: 0 }];
    indices.set(rootId, indexCounter);
    lowlink.set(rootId, indexCounter);
    indexCounter++;
    tarjanStack.push(rootId);
    onStack.add(rootId);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      const edges = adj.get(frame.v) ?? [];

      if (frame.edgeIdx < edges.length) {
        const w = edges[frame.edgeIdx]!.to;
        frame.edgeIdx++;

        if (!indices.has(w)) {
          indices.set(w, indexCounter);
          lowlink.set(w, indexCounter);
          indexCounter++;
          tarjanStack.push(w);
          onStack.add(w);
          callStack.push({ v: w, edgeIdx: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(frame.v, Math.min(lowlink.get(frame.v)!, indices.get(w)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]!.v;
          lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(frame.v)!));
        }

        if (lowlink.get(frame.v) === indices.get(frame.v)) {
          const component: number[] = [];
          while (tarjanStack.length > 0) {
            const w = tarjanStack.pop()!;
            onStack.delete(w);
            component.push(w);
            if (w === frame.v) break;
          }
          if (component.length >= 2) {
            sccs.push(component);
          }
        }
      }
    }
  }

  if (sccs.length === 0) return [];

  const cycles: CircularDependencyItem[] = [];
  for (const scc of sccs) {
    const sccSet = new Set(scc);
    const orderedScc = [...scc].sort((a, b) =>
      (nodeMeta.get(a)?.relPath ?? '').localeCompare(nodeMeta.get(b)?.relPath ?? '')
    );
    const startId = orderedScc[0]!;

    // BFS from startId inside sccSet to find the shortest canonical cycle back to startId
    const parent = new Map<number, { prev: number; edgeKind: string }>();
    const queue: number[] = [];
    const visited = new Set<number>();

    for (const edge of adj.get(startId) ?? []) {
      if (!sccSet.has(edge.to) || visited.has(edge.to)) continue;
      visited.add(edge.to);
      parent.set(edge.to, { prev: startId, edgeKind: edge.edgeKind });
      queue.push(edge.to);
    }

    let found = false;
    let head = 0;
    while (head < queue.length && !found) {
      const cur = queue[head++]!;
      if (cur === startId) {
        found = true;
        break;
      }
      for (const edge of adj.get(cur) ?? []) {
        if (!sccSet.has(edge.to)) continue;
        if (edge.to === startId) {
          parent.set(startId, { prev: cur, edgeKind: edge.edgeKind });
          found = true;
          break;
        }
        if (!visited.has(edge.to)) {
          visited.add(edge.to);
          parent.set(edge.to, { prev: cur, edgeKind: edge.edgeKind });
          queue.push(edge.to);
        }
      }
    }

    const cycleNodeIds: number[] = [];
    const edgeKindsSet = new Set<string>();
    if (found) {
      let cur = startId;
      for (let guard = 0; guard <= scc.length; guard++) {
        const step = parent.get(cur);
        if (!step) break;
        edgeKindsSet.add(step.edgeKind);
        cycleNodeIds.push(step.prev);
        cur = step.prev;
        if (cur === startId) break;
      }
      cycleNodeIds.reverse();
    }

    const effectiveNodes = cycleNodeIds.length >= 2 ? cycleNodeIds : orderedScc;
    if (edgeKindsSet.size === 0) {
      for (const nodeId of effectiveNodes) {
        for (const e of adj.get(nodeId) ?? []) {
          if (sccSet.has(e.to)) edgeKindsSet.add(e.edgeKind);
        }
      }
    }

    const metas = effectiveNodes.map((id) => nodeMeta.get(id)!).filter(Boolean);
    if (metas.length < 2) continue;

    const edgeKinds = [...edgeKindsSet].sort();
    const length = metas.length;
    cycles.push({
      packageKey: metas[0]!.packageKey,
      cycle: metas.map((m) => m.relPath),
      filePaths: metas.map((m) => m.filePath),
      edgeKinds,
      length,
      severity: length === 2 || edgeKinds.includes('renders') ? 'high' : 'medium',
    });
  }

  return cycles
    .sort((a, b) => a.length - b.length || a.cycle[0]!.localeCompare(b.cycle[0]!))
    .slice(0, 25);
}
