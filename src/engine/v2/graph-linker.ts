import type { Database } from 'bun:sqlite';
export {
  parseNuxtComponentsDts,
  parseNuxtImportsDts,
  type NuxtAutoImportEntry,
} from '../../contracts/nuxt-auto-imports';
import {
  addTargetRef,
  deriveComponentNames,
  extractPayloadExportedName,
  loadPluginAutoImports,
  loadReexportsByFile,
  pickSymbolInFile,
  pickUnambiguousTarget,
  resolveBarrelTarget,
  stripLazyComponentPrefix,
  type DerivedComponentNames,
  type FileSymbolLookupRow,
  type NuxtAutoImportMaps,
  type TargetRef,
} from './graph-linker-helpers';
export {
  deriveComponentNames,
  stripLazyComponentPrefix,
  type DerivedComponentNames,
  type NuxtAutoImportMaps,
};

function normalizeAbsPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function stripTsJsExt(p: string): string {
  return p.replace(/\.(?:[cm]?[tj]sx?|vue|svelte|astro)$/i, '');
}

interface ComponentSymbolRow {
  symbol_id: number;
  symbol_name: string;
  file_id: number;
  package_id: number;
  rel_path: string;
}

interface UnlinkedRenderEdgeRow {
  id: number;
  source_package_id: number;
  target_name: string;
}

export interface LinkWorkspaceEdgesOptions {
  scopedSourceFileIds?: readonly number[];
}

interface UnlinkedSymbolTargetRow {
  id: number;
  source_file_id: number;
  target_file_id: number | null;
  target_name: string;
  edge_kind: string;
  payload_json: string | null;
}

/**
 * Cross-file Graph Linker:
 * 1. Resolves intra-file & direct file-targeted edges (`target_symbol_id`).
 * 2. Resolves barrel re-export `renders` edges through `reexports`.
 * 3. Resolves unlinked auto-imported `renders` and `use*` composable `calls` edges.
 *
 * Must be executed inside an active SQLite write transaction after file/symbol upserts.
 */
export function linkWorkspaceEdges(
  db: Database,
  options?: LinkWorkspaceEdgesOptions
): { linkedRenders: number; linkedCalls: number } {
  const rawScopedIds = options?.scopedSourceFileIds
    ? [...new Set(options.scopedSourceFileIds.map((id) => Math.trunc(id)))]
    : null;
  if (rawScopedIds && rawScopedIds.length === 0) {
    return { linkedRenders: 0, linkedCalls: 0 };
  }
  // Guard against SQLITE_MAX_VARIABLE_NUMBER (999) when duplicating scoped IDs across source/target
  const scopedIds = rawScopedIds && rawScopedIds.length <= 400 ? rawScopedIds : null;

  const placeholders = scopedIds ? scopedIds.map(() => '?').join(',') : '';
  const scopedSourceClause = scopedIds ? ` AND e.source_file_id IN (${placeholders})` : '';
  const scopedEitherClause = scopedIds
    ? ` AND (e.source_file_id IN (${placeholders}) OR e.target_file_id IN (${placeholders}))`
    : '';
  const scopedSourceParams = scopedIds ?? [];
  const scopedEitherParams = scopedIds ? [...scopedIds, ...scopedIds] : [];

  const updateEdgeStmt = db.prepare(
    'UPDATE symbol_edges SET target_file_id = ?, target_symbol_id = ? WHERE id = ?'
  );

  let linkedRenders = 0;
  let linkedCalls = 0;

  // Pass 1 & 2: Resolve `target_symbol_id` for intra-file and direct file-targeted edges
  const pendingSymbolTargetEdges = db
    .query(
      `SELECT e.id, e.source_file_id, e.target_file_id, e.target_name, e.edge_kind, e.payload_json
       FROM symbol_edges e
       WHERE e.target_symbol_id IS NULL
         AND e.target_name IS NOT NULL
         AND e.edge_kind IN ('renders', 'calls', 'listens_event', 'reads_state', 'writes_state', 'provides_context', 'consumes_context')${scopedEitherClause}`
    )
    .all(...scopedEitherParams) as UnlinkedSymbolTargetRow[];

  if (pendingSymbolTargetEdges.length > 0) {
    const fileIdsNeeded = new Set<number>();
    for (const edge of pendingSymbolTargetEdges) {
      fileIdsNeeded.add(edge.target_file_id ?? edge.source_file_id);
    }

    const symbolsByFile = new Map<number, FileSymbolLookupRow[]>();
    const neededList = [...fileIdsNeeded];
    for (let i = 0; i < neededList.length; i += 500) {
      const chunk = neededList.slice(i, i + 500);
      const rows = db
        .query(
          `SELECT id, file_id, name, kind, is_exported, is_default
           FROM symbols
           WHERE file_id IN (${chunk.map(() => '?').join(',')})
           ORDER BY start_offset ASC, id ASC`
        )
        .all(...chunk) as FileSymbolLookupRow[];
      for (const r of rows) {
        let list = symbolsByFile.get(r.file_id);
        if (!list) {
          list = [];
          symbolsByFile.set(r.file_id, list);
        }
        list.push(r);
      }
    }

    for (const edge of pendingSymbolTargetEdges) {
      const exportedName = extractPayloadExportedName(edge.payload_json);
      const lookupName = exportedName ?? edge.target_name;

      if (edge.target_file_id === null) {
        // Only link local same-file symbols here when target_file_id is NULL (e.g. CanvasInner in same .tsx).
        // Skip unresolved imports (exportedName set, e.g. `default` from an unresolved alias) so they never self-link.
        if (edge.edge_kind !== 'renders' && edge.edge_kind !== 'calls' && edge.edge_kind !== 'listens_event') {
          continue;
        }
        if (edge.edge_kind === 'renders' && (exportedName !== undefined || lookupName === 'default')) {
          continue;
        }
        const localSyms = symbolsByFile.get(edge.source_file_id);
        const match = pickSymbolInFile(localSyms, lookupName, edge.edge_kind);
        if (!match) continue;
        // Guard: for intra-file `renders`, only match actual `component` symbols
        if (edge.edge_kind === 'renders' && match.kind !== 'component') continue;
        updateEdgeStmt.run(edge.source_file_id, match.id, edge.id);
        if (edge.edge_kind === 'renders') linkedRenders++;
        else if (edge.edge_kind === 'calls') linkedCalls++;
      } else {
        const targetSyms = symbolsByFile.get(edge.target_file_id);
        const match = pickSymbolInFile(targetSyms, lookupName, edge.edge_kind);
        if (!match) continue;
        updateEdgeStmt.run(edge.target_file_id, match.id, edge.id);
        if (edge.edge_kind === 'renders') linkedRenders++;
        else if (edge.edge_kind === 'calls') linkedCalls++;
      }
    }
  }

  // Pass 3: Resolve global / auto-imported `renders` and composable/util calls (`target_file_id IS NULL`)
  const nuxtAutoImports = loadPluginAutoImports(db);
  const hasNuxtImports = nuxtAutoImports.importsByPkg.size > 0;

  const unlinkedEdges = db
    .query(
      `SELECT e.id, f.package_id AS source_package_id, e.target_name
       FROM symbol_edges e
       JOIN files f ON f.id = e.source_file_id
       WHERE e.edge_kind = 'renders'
         AND e.target_file_id IS NULL
         AND e.target_name IS NOT NULL${scopedSourceClause}`
    )
    .all(...scopedSourceParams) as UnlinkedRenderEdgeRow[];

  const unlinkedCalls = db
    .query(
      `SELECT e.id, f.package_id AS source_package_id, e.target_name
       FROM symbol_edges e
       JOIN files f ON f.id = e.source_file_id
       WHERE e.edge_kind IN ('calls', 'reads_state', 'writes_state')
         AND e.target_file_id IS NULL
         AND ${hasNuxtImports ? 'e.target_name IS NOT NULL' : "e.target_name GLOB 'use[A-Z]*'"}${scopedSourceClause}`
    )
    .all(...scopedSourceParams) as UnlinkedRenderEdgeRow[];

  const getPkgMap = (outer: Map<number, Map<string, TargetRef[]>>, pkgId: number) => {
    let inner = outer.get(pkgId);
    if (!inner) {
      inner = new Map<string, TargetRef[]>();
      outer.set(pkgId, inner);
    }
    return inner;
  };

  if (unlinkedEdges.length > 0) {
    const componentRows = db
      .query(
        `SELECT s.id AS symbol_id, s.name AS symbol_name, f.id AS file_id, f.package_id, f.path, f.rel_path
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.kind = 'component'`
      )
      .all() as Array<ComponentSymbolRow & { path: string }>;

    if (componentRows.length > 0) {
      const compByAbsPath = new Map<string, TargetRef>();
      const pkgPrimary = new Map<number, Map<string, TargetRef[]>>();
      const pkgFallback = new Map<number, Map<string, TargetRef[]>>();
      const globalPrimary = new Map<string, TargetRef[]>();
      const globalFallback = new Map<string, TargetRef[]>();

      for (const row of componentRows) {
        const ref: TargetRef = {
          fileId: row.file_id,
          symbolId: row.symbol_id,
          relPath: row.rel_path,
        };
        const normPath = normalizeAbsPath(row.path);
        if (!compByAbsPath.has(normPath)) {
          compByAbsPath.set(normPath, ref);
        }
        const noExt = stripTsJsExt(normPath);
        if (!compByAbsPath.has(noExt)) {
          compByAbsPath.set(noExt, ref);
        }

        const { primary, fallbacks } = deriveComponentNames(row.rel_path, row.symbol_name);

        addTargetRef(getPkgMap(pkgPrimary, row.package_id), primary, ref);
        addTargetRef(globalPrimary, primary, ref);

        for (const fb of fallbacks) {
          addTargetRef(getPkgMap(pkgFallback, row.package_id), fb, ref);
          addTargetRef(globalFallback, fb, ref);
        }
      }

      const resolveFromNuxtComponents = (packageId: number, name: string): TargetRef | null => {
        const pkgMap = nuxtAutoImports.componentsByPkg.get(packageId);
        if (!pkgMap) return null;
        const absTarget = pkgMap.get(name);
        if (!absTarget) return null;
        return compByAbsPath.get(absTarget) ?? compByAbsPath.get(stripTsJsExt(absTarget)) ?? null;
      };

      const resolveByName = (packageId: number, name: string): TargetRef | null => {
        return (
          resolveFromNuxtComponents(packageId, name) ??
          pickUnambiguousTarget(pkgPrimary.get(packageId)?.get(name)) ??
          pickUnambiguousTarget(pkgFallback.get(packageId)?.get(name)) ??
          pickUnambiguousTarget(globalPrimary.get(name)) ??
          pickUnambiguousTarget(globalFallback.get(name))
        );
      };

      for (const edge of unlinkedEdges) {
        let target = resolveByName(edge.source_package_id, edge.target_name);
        if (!target) {
          const stripped = stripLazyComponentPrefix(edge.target_name);
          if (stripped) {
            target = resolveByName(edge.source_package_id, stripped);
          }
        }
        if (!target) continue;

        updateEdgeStmt.run(target.fileId, target.symbolId, edge.id);
        linkedRenders++;
      }
    }
  }

  // Also link auto-imported composable/util calls when target_file_id is NULL
  if (unlinkedCalls.length > 0) {
    // Build authoritative file & symbol lookup for `.nuxt/imports.d.ts` if present
    const fileIdByAbsPath = new Map<string, number>();
    const exportedSymsByFile = new Map<number, FileSymbolLookupRow[]>();
    if (hasNuxtImports) {
      const allFiles = db
        .query('SELECT id, path FROM files')
        .all() as Array<{ id: number; path: string }>;
      for (const f of allFiles) {
        const norm = normalizeAbsPath(f.path);
        fileIdByAbsPath.set(norm, f.id);
        const noExt = stripTsJsExt(norm);
        if (!fileIdByAbsPath.has(noExt)) fileIdByAbsPath.set(noExt, f.id);
        if (noExt.endsWith('/index')) {
          const dirPath = noExt.slice(0, -'/index'.length);
          if (!fileIdByAbsPath.has(dirPath)) fileIdByAbsPath.set(dirPath, f.id);
        }
      }

      const neededFileIds = new Set<number>();
      for (const pkgMap of nuxtAutoImports.importsByPkg.values()) {
        for (const entry of pkgMap.values()) {
          const fid = fileIdByAbsPath.get(entry.absPath) ?? fileIdByAbsPath.get(stripTsJsExt(entry.absPath));
          if (fid !== undefined) neededFileIds.add(fid);
        }
      }
      const neededList = [...neededFileIds];
      for (let i = 0; i < neededList.length; i += 500) {
        const chunk = neededList.slice(i, i + 500);
        const symRows = db
          .query(
            `SELECT id, file_id, name, kind, is_exported, is_default
             FROM symbols
             WHERE file_id IN (${chunk.map(() => '?').join(',')})
               AND kind != 'component'
             ORDER BY start_offset ASC, id ASC`
          )
          .all(...chunk) as FileSymbolLookupRow[];
        for (const r of symRows) {
          let list = exportedSymsByFile.get(r.file_id);
          if (!list) {
            list = [];
            exportedSymsByFile.set(r.file_id, list);
          }
          list.push(r);
        }
      }
    }

    const resolveFromNuxtImports = (
      packageId: number,
      targetName: string
    ): { fileId: number; symbolId: number | null } | null => {
      const pkgMap = nuxtAutoImports.importsByPkg.get(packageId);
      if (!pkgMap) return null;
      const entry = pkgMap.get(targetName);
      if (!entry) return null;
      const fileId = fileIdByAbsPath.get(entry.absPath) ?? fileIdByAbsPath.get(stripTsJsExt(entry.absPath));
      if (fileId === undefined) return null;
      const lookupName = entry.exportedName ?? targetName;
      const sym = pickSymbolInFile(exportedSymsByFile.get(fileId), lookupName, 'calls');
      return { fileId, symbolId: sym ? sym.id : null };
    };

    const composableRows = db
      .query(
        `SELECT s.id AS symbol_id, s.name AS symbol_name, f.id AS file_id, f.package_id, f.rel_path
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.is_exported = 1
           AND s.name GLOB 'use[A-Z]*'
           AND s.kind != 'component'`
      )
      .all() as ComponentSymbolRow[];

    const pkgComposables = new Map<number, Map<string, TargetRef[]>>();
    const globalComposables = new Map<string, TargetRef[]>();
    for (const row of composableRows) {
      const ref: TargetRef = {
        fileId: row.file_id,
        symbolId: row.symbol_id,
        relPath: row.rel_path,
      };
      addTargetRef(getPkgMap(pkgComposables, row.package_id), row.symbol_name, ref);
      addTargetRef(globalComposables, row.symbol_name, ref);
    }

    for (const edge of unlinkedCalls) {
      const nuxtTarget = resolveFromNuxtImports(edge.source_package_id, edge.target_name);
      if (nuxtTarget) {
        updateEdgeStmt.run(nuxtTarget.fileId, nuxtTarget.symbolId, edge.id);
        linkedCalls++;
        continue;
      }
      if (!/^use[A-Z]/.test(edge.target_name)) continue;
      const target =
        pickUnambiguousTarget(pkgComposables.get(edge.source_package_id)?.get(edge.target_name)) ??
        pickUnambiguousTarget(globalComposables.get(edge.target_name));
      if (!target) continue;
      updateEdgeStmt.run(target.fileId, target.symbolId, edge.id);
      linkedCalls++;
    }
  }

  // Pass 4: Also resolve renders edges currently pointing at barrel files (e.g. components/ui/button/index.ts)
  // through their `reexports` edges to the actual component implementation file (up to 3 hops).
  const barrelRenderEdges = db
    .query(
      `SELECT e.id, e.target_file_id, e.target_name, e.payload_json
       FROM symbol_edges e
       WHERE e.edge_kind = 'renders'
         AND e.target_file_id IS NOT NULL
         AND e.target_symbol_id IS NULL
         AND e.target_name IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM symbol_edges re
           WHERE re.source_file_id = e.target_file_id
             AND re.edge_kind = 'reexports'
             AND re.target_file_id IS NOT NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM symbols cs
           WHERE cs.file_id = e.target_file_id
             AND cs.kind = 'component'
         )${scopedEitherClause}`
    )
    .all(...scopedEitherParams) as Array<{
    id: number;
    target_file_id: number;
    target_name: string;
    payload_json: string | null;
  }>;

  // Pass 4b: Also resolve barrel-reexported store/composable edges (`reads_state`, `writes_state`, `calls`)
  const barrelStateEdges = db
    .query(
      `SELECT e.id, e.target_file_id, e.target_name, e.edge_kind, e.payload_json
       FROM symbol_edges e
       WHERE e.edge_kind IN ('reads_state', 'writes_state', 'calls')
         AND e.target_file_id IS NOT NULL
         AND e.target_symbol_id IS NULL
         AND e.target_name IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM symbol_edges re
           WHERE re.source_file_id = e.target_file_id
             AND re.edge_kind = 'reexports'
             AND re.target_file_id IS NOT NULL
         )${scopedEitherClause}`
    )
    .all(...scopedEitherParams) as Array<{
    id: number;
    target_file_id: number;
    target_name: string;
    edge_kind: string;
    payload_json: string | null;
  }>;

  const reexportsByFile =
    barrelRenderEdges.length > 0 || barrelStateEdges.length > 0
      ? loadReexportsByFile(db)
      : null;

  if (barrelRenderEdges.length > 0 && reexportsByFile) {
    const compByFile = new Map<number, Array<{ symbolId: number; name: string; isDefault: boolean }>>();
    const allCompRows = db
      .query(`SELECT id AS symbol_id, file_id, name, is_default FROM symbols WHERE kind = 'component'`)
      .all() as Array<{ symbol_id: number; file_id: number; name: string; is_default: number }>;
    for (const c of allCompRows) {
      let list = compByFile.get(c.file_id);
      if (!list) {
        list = [];
        compByFile.set(c.file_id, list);
      }
      list.push({ symbolId: c.symbol_id, name: c.name, isDefault: c.is_default === 1 });
    }

    for (const edge of barrelRenderEdges) {
      const lookupName = extractPayloadExportedName(edge.payload_json) ?? edge.target_name;
      const resolved = resolveBarrelTarget(
        edge.target_file_id,
        lookupName,
        reexportsByFile,
        (targetFileId, nextLookup) => {
          const comps = compByFile.get(targetFileId);
          if (!comps || comps.length === 0) return null;
          const exact =
            nextLookup === 'default'
              ? (comps.find((c) => c.isDefault) ?? comps[0]!)
              : (comps.find((c) => c.name === nextLookup) ?? comps[0]!);
          return exact.symbolId;
        }
      );
      if (!resolved) continue;
      updateEdgeStmt.run(resolved.fileId, resolved.symbolId, edge.id);
      linkedRenders++;
    }
  }

  if (barrelStateEdges.length > 0 && reexportsByFile) {
    const symByFile = new Map<number, FileSymbolLookupRow[]>();
    const allSyms = db
      .query(
        `SELECT id, file_id, name, kind, is_exported, is_default
         FROM symbols
         WHERE is_exported = 1 AND kind NOT IN ('component', 'slot', 'prop', 'emit', 'model')`
      )
      .all() as FileSymbolLookupRow[];
    for (const s of allSyms) {
      let list = symByFile.get(s.file_id);
      if (!list) {
        list = [];
        symByFile.set(s.file_id, list);
      }
      list.push(s);
    }

    for (const edge of barrelStateEdges) {
      const lookupName = extractPayloadExportedName(edge.payload_json) ?? edge.target_name;
      const resolved = resolveBarrelTarget(
        edge.target_file_id,
        lookupName,
        reexportsByFile,
        (targetFileId, nextLookup) =>
          pickSymbolInFile(symByFile.get(targetFileId), nextLookup, edge.edge_kind)?.id ?? null
      );
      if (resolved) {
        updateEdgeStmt.run(resolved.fileId, resolved.symbolId, edge.id);
        if (edge.edge_kind === 'calls') linkedCalls++;
      }
    }
  }

  // Pass 5: Authoritative semantic classification of store method calls & imported singleton candidates
  const candidateEdges = db
    .query(
      `SELECT e.id, e.edge_kind, e.target_symbol_id, e.payload_json, s.meta_json
       FROM symbol_edges e
       LEFT JOIN symbols s ON s.id = e.target_symbol_id
       WHERE e.edge_kind IN ('reads_state', 'writes_state')
         AND e.payload_json IS NOT NULL
         AND (
           json_extract(e.payload_json, '$.isStoreMethodCall') = 1
           OR json_extract(e.payload_json, '$.importedStateCandidate') = 1
         )${scopedEitherClause}`
    )
    .all(...scopedEitherParams) as Array<{
    id: number;
    edge_kind: string;
    target_symbol_id: number | null;
    payload_json: string;
    meta_json: string | null;
  }>;

  if (candidateEdges.length > 0) {
    const updateKindStmt = db.prepare('UPDATE symbol_edges SET edge_kind = ? WHERE id = ?');
    const deleteEdgeStmt = db.prepare('DELETE FROM symbol_edges WHERE id = ?');

    for (const edge of candidateEdges) {
      let payload: {
        isStoreMethodCall?: boolean;
        member?: string;
        importedStateCandidate?: boolean;
        isMutation?: boolean;
      };
      try {
        payload = JSON.parse(edge.payload_json) as typeof payload;
      } catch {
        continue;
      }

      type ParsedSymbolMeta = {
        storeSchema?: { mutatingActions?: string[] };
        reactiveSingleton?: string;
      };
      let meta: ParsedSymbolMeta | null = null;
      if (edge.meta_json) {
        try {
          meta = JSON.parse(edge.meta_json) as ParsedSymbolMeta;
        } catch {
          meta = null;
        }
      }

      if (payload.isStoreMethodCall) {
        const isMutatingAction = Boolean(
          edge.target_symbol_id &&
            payload.member &&
            meta?.storeSchema?.mutatingActions?.includes(payload.member)
        );
        const desiredKind = isMutatingAction ? 'writes_state' : 'reads_state';
        if (edge.edge_kind !== desiredKind) {
          updateKindStmt.run(desiredKind, edge.id);
        }
      } else if (payload.importedStateCandidate) {
        if (!edge.target_symbol_id || !meta?.reactiveSingleton) {
          deleteEdgeStmt.run(edge.id);
          continue;
        }
        const desiredKind =
          meta.reactiveSingleton === 'svelte_readable'
            ? 'reads_state'
            : payload.isMutation
              ? 'writes_state'
              : 'reads_state';
        if (edge.edge_kind !== desiredKind) {
          updateKindStmt.run(desiredKind, edge.id);
        }
      }
    }
  }

  return { linkedRenders, linkedCalls };
}
