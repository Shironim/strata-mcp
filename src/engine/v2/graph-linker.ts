import type { Database } from 'bun:sqlite';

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

interface TargetRef {
  fileId: number;
  symbolId: number;
  relPath: string;
}

/**
 * Converts a kebab-case / snake_case / dot-separated path segment into PascalCase.
 */
function toPascalCase(segment: string): string {
  return segment
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/**
 * Normalizes a component directory subpath into Nuxt's auto-imported PascalCase name,
 * deduplicating adjacent or prefix-overlapping segments (e.g. `home/HomeLogoCarousel` -> `HomeLogoCarousel`,
 * `home/LogoCarousel` -> `HomeLogoCarousel`, `ui/button/index` -> `UiButton`).
 */
function buildPrefixedComponentName(segments: string[]): string {
  const pascalParts = segments.map(toPascalCase).filter(Boolean);
  if (pascalParts.length === 0) return '';

  const deduped: string[] = [];
  for (let i = 0; i < pascalParts.length; i++) {
    const part = pascalParts[i]!;
    const next = pascalParts[i + 1];
    // Nuxt strips a directory segment if the next segment already starts with it (case-insensitive)
    if (next && next.toLowerCase().startsWith(part.toLowerCase())) {
      continue;
    }
    deduped.push(part);
  }
  return deduped.join('');
}

export interface DerivedComponentNames {
  /** Primary canonical name (Nuxt path-prefixed if inside `components/`, else symbolName). */
  primary: string;
  /** Secondary fallback aliases (e.g. unprefixed basename when pathPrefix is disabled). */
  fallbacks: string[];
}

/**
 * Derives auto-import component lookup names for a component symbol from its workspace-relative path.
 */
export function deriveComponentNames(relPath: string, symbolName: string): DerivedComponentNames {
  const norm = relPath.replace(/\\/g, '/');
  const match = norm.match(/(?:^|\/)components\/(.+)\.(?:vue|tsx|jsx|svelte|astro)$/i);
  if (!match) {
    return { primary: symbolName, fallbacks: [] };
  }

  const subPath = match[1]!;
  const rawSegments = subPath.split('/').filter(Boolean);
  if (rawSegments.length === 0) {
    return { primary: symbolName, fallbacks: [] };
  }

  const last = rawSegments[rawSegments.length - 1]!;
  const isIndexFile = last.toLowerCase() === 'index' && rawSegments.length > 1;
  const effectiveSegments = isIndexFile ? rawSegments.slice(0, -1) : rawSegments;

  const primary = buildPrefixedComponentName(effectiveSegments) || symbolName;
  const fallbackSet = new Set<string>();

  if (symbolName && symbolName !== primary && symbolName.toLowerCase() !== 'index') {
    fallbackSet.add(symbolName);
  }

  const leaf = toPascalCase(effectiveSegments[effectiveSegments.length - 1] ?? '');
  if (leaf && leaf !== primary) {
    fallbackSet.add(leaf);
  }

  return {
    primary,
    fallbacks: [...fallbackSet],
  };
}

/**
 * Strips Nuxt's `Lazy` component prefix (e.g. `LazyDocsL10nEditor` -> `DocsL10nEditor`).
 */
export function stripLazyComponentPrefix(name: string): string | null {
  if (name.length > 4 && name.startsWith('Lazy') && /^[A-Z]/.test(name.charAt(4))) {
    return name.slice(4);
  }
  return null;
}

function addTargetRef(map: Map<string, TargetRef[]>, key: string, ref: TargetRef): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, [ref]);
    return;
  }
  if (!existing.some((item) => item.fileId === ref.fileId)) {
    existing.push(ref);
  }
}

/**
 * Picks a deterministic target when resolving an auto-imported component name:
 * - Unambiguous single match wins immediately.
 * - If multiple exist due to Nuxt layers (`layers/...` vs app root), prefer non-layer app component.
 * - Otherwise treat as ambiguous (null) to avoid false-positive cross-file edges.
 */
function pickUnambiguousTarget(candidates: TargetRef[] | undefined): TargetRef | null {
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const nonLayer = candidates.filter((c) => !c.relPath.replace(/\\/g, '/').startsWith('layers/'));
  if (nonLayer.length === 1) return nonLayer[0]!;

  return null;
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

interface FileSymbolLookupRow {
  id: number;
  file_id: number;
  name: string;
  kind: string;
  is_exported: number;
  is_default: number;
}

function extractPayloadExportedName(payloadJson: string | null): string | undefined {
  if (!payloadJson) return undefined;
  try {
    const parsed = JSON.parse(payloadJson) as { exportedName?: unknown };
    return typeof parsed.exportedName === 'string' && parsed.exportedName.length > 0
      ? parsed.exportedName
      : undefined;
  } catch {
    return undefined;
  }
}

function pickSymbolInFile(
  fileSymbols: readonly FileSymbolLookupRow[] | undefined,
  lookupName: string,
  edgeKind: string
): FileSymbolLookupRow | null {
  if (!fileSymbols || fileSymbols.length === 0) return null;
  const preferComponent = edgeKind === 'renders';

  if (lookupName === 'default') {
    const defaultMatches = fileSymbols.filter((s) => s.is_default === 1);
    if (defaultMatches.length > 0) {
      if (preferComponent) {
        const comp = defaultMatches.find((s) => s.kind === 'component');
        if (comp) return comp;
      }
      return defaultMatches[0]!;
    }
    const compSymbols = fileSymbols.filter((s) => s.kind === 'component');
    if (compSymbols.length === 1) return compSymbols[0]!;
    return null;
  }

  const nameMatches = fileSymbols.filter((s) => s.name === lookupName);
  if (nameMatches.length === 0) return null;
  if (nameMatches.length === 1) return nameMatches[0]!;

  if (preferComponent) {
    const comp =
      nameMatches.find((s) => s.kind === 'component' && s.is_exported === 1) ??
      nameMatches.find((s) => s.kind === 'component');
    if (comp) return comp;
  } else {
    const callable =
      nameMatches.find(
        (s) => s.kind !== 'type' && s.kind !== 'interface' && s.kind !== 'enum' && s.is_exported === 1
      ) ??
      nameMatches.find((s) => s.kind !== 'type' && s.kind !== 'interface' && s.kind !== 'enum');
    if (callable) return callable;
  }

  return nameMatches.find((s) => s.is_exported === 1) ?? nameMatches[0]!;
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

  // Pass 3: Resolve global / auto-imported `renders` and `use*` composable calls (`target_file_id IS NULL`)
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
         AND e.target_name GLOB 'use[A-Z]*'${scopedSourceClause}`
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
        `SELECT s.id AS symbol_id, s.name AS symbol_name, f.id AS file_id, f.package_id, f.rel_path
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.kind = 'component'`
      )
      .all() as ComponentSymbolRow[];

    if (componentRows.length > 0) {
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
        const { primary, fallbacks } = deriveComponentNames(row.rel_path, row.symbol_name);

        addTargetRef(getPkgMap(pkgPrimary, row.package_id), primary, ref);
        addTargetRef(globalPrimary, primary, ref);

        for (const fb of fallbacks) {
          addTargetRef(getPkgMap(pkgFallback, row.package_id), fb, ref);
          addTargetRef(globalFallback, fb, ref);
        }
      }

      const resolveByName = (packageId: number, name: string): TargetRef | null => {
        return (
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

  // Also link auto-imported composable calls (`use*`) when target_file_id is NULL
  if (unlinkedCalls.length > 0) {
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

  if (barrelRenderEdges.length > 0) {
    const reexportRows = db
      .query(
        `SELECT source_file_id, target_file_id, payload_json
         FROM symbol_edges
         WHERE edge_kind = 'reexports'
           AND target_file_id IS NOT NULL`
      )
      .all() as Array<{
      source_file_id: number;
      target_file_id: number;
      payload_json: string | null;
    }>;

    // barrelFileId -> Array<{ targetFileId, names, aliases }>
    const reexportsByFile = new Map<
      number,
      Array<{ targetFileId: number; names: string[]; aliases: Record<string, string> }>
    >();
    for (const r of reexportRows) {
      let names: string[] = ['*'];
      let aliases: Record<string, string> = {};
      if (r.payload_json) {
        try {
          const parsed = JSON.parse(r.payload_json) as {
            names?: string[];
            aliases?: Record<string, string>;
          };
          if (Array.isArray(parsed.names) && parsed.names.length > 0) {
            names = parsed.names;
          }
          if (parsed.aliases && typeof parsed.aliases === 'object') {
            aliases = parsed.aliases;
          }
        } catch {
          // fallback to wildcard
        }
      }
      let list = reexportsByFile.get(r.source_file_id);
      if (!list) {
        list = [];
        reexportsByFile.set(r.source_file_id, list);
      }
      list.push({ targetFileId: r.target_file_id, names, aliases });
    }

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

    const resolveBarrelTarget = (
      startFileId: number,
      targetName: string,
      maxHops = 3
    ): { fileId: number; symbolId: number } | null => {
      const visited = new Set<number>([startFileId]);
      let frontier: Array<{ fileId: number; lookupName: string }> = [
        { fileId: startFileId, lookupName: targetName },
      ];
      for (let hop = 0; hop < maxHops && frontier.length > 0; hop++) {
        const nextFrontier: Array<{ fileId: number; lookupName: string }> = [];
        for (const item of frontier) {
          const entries = reexportsByFile.get(item.fileId);
          if (!entries) continue;
          const namedMatches = entries.filter((ent) => ent.names.includes(item.lookupName));
          const wildcardMatches = entries.filter((ent) => ent.names.includes('*'));
          for (const ent of [...namedMatches, ...wildcardMatches]) {
            const nextLookup = ent.aliases[item.lookupName] ?? item.lookupName;
            const comps = compByFile.get(ent.targetFileId);
            if (comps && comps.length > 0) {
              const exact =
                nextLookup === 'default'
                  ? (comps.find((c) => c.isDefault) ?? comps[0]!)
                  : (comps.find((c) => c.name === nextLookup) ?? comps[0]!);
              return { fileId: ent.targetFileId, symbolId: exact.symbolId };
            }
            if (!visited.has(ent.targetFileId)) {
              visited.add(ent.targetFileId);
              nextFrontier.push({ fileId: ent.targetFileId, lookupName: nextLookup });
            }
          }
        }
        frontier = nextFrontier;
      }
      return null;
    };

    for (const edge of barrelRenderEdges) {
      const lookupName = extractPayloadExportedName(edge.payload_json) ?? edge.target_name;
      const resolved = resolveBarrelTarget(edge.target_file_id, lookupName);
      if (!resolved) continue;
      updateEdgeStmt.run(resolved.fileId, resolved.symbolId, edge.id);
      linkedRenders++;
    }
  }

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

  if (barrelStateEdges.length > 0) {
    const reexportRows = db
      .query(
        `SELECT source_file_id, target_file_id, payload_json
         FROM symbol_edges
         WHERE edge_kind = 'reexports'
           AND target_file_id IS NOT NULL`
      )
      .all() as Array<{
      source_file_id: number;
      target_file_id: number;
      payload_json: string | null;
    }>;
    const reexportsByFile = new Map<
      number,
      Array<{ targetFileId: number; names: string[]; aliases: Record<string, string> }>
    >();
    for (const r of reexportRows) {
      let names: string[] = ['*'];
      let aliases: Record<string, string> = {};
      if (r.payload_json) {
        try {
          const parsed = JSON.parse(r.payload_json) as {
            names?: string[];
            aliases?: Record<string, string>;
          };
          if (Array.isArray(parsed.names) && parsed.names.length > 0) names = parsed.names;
          if (parsed.aliases && typeof parsed.aliases === 'object') aliases = parsed.aliases;
        } catch {
          // fallback
        }
      }
      let list = reexportsByFile.get(r.source_file_id);
      if (!list) {
        list = [];
        reexportsByFile.set(r.source_file_id, list);
      }
      list.push({ targetFileId: r.target_file_id, names, aliases });
    }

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
      const visited = new Set<number>([edge.target_file_id]);
      let frontier: Array<{ fileId: number; name: string }> = [
        { fileId: edge.target_file_id, name: lookupName },
      ];
      let resolved: { fileId: number; symbolId: number } | null = null;
      for (let hop = 0; hop < 3 && frontier.length > 0 && !resolved; hop++) {
        const next: Array<{ fileId: number; name: string }> = [];
        for (const item of frontier) {
          for (const ent of reexportsByFile.get(item.fileId) ?? []) {
            if (!ent.names.includes(item.name) && !ent.names.includes('*')) continue;
            const nextName = ent.aliases[item.name] ?? item.name;
            const match = pickSymbolInFile(symByFile.get(ent.targetFileId), nextName, edge.edge_kind);
            if (match) {
              resolved = { fileId: ent.targetFileId, symbolId: match.id };
              break;
            }
            if (!visited.has(ent.targetFileId)) {
              visited.add(ent.targetFileId);
              next.push({ fileId: ent.targetFileId, name: nextName });
            }
          }
          if (resolved) break;
        }
        frontier = next;
      }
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
