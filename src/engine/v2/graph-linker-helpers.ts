import type { Database } from 'bun:sqlite';
import { getDefaultPluginRegistry } from '../../contracts/plugin-registry';
import type { NuxtAutoImportEntry } from '../../contracts/nuxt-auto-imports';

export interface NuxtAutoImportMaps {
  /** packageId -> componentName -> normalized absolute target path */
  componentsByPkg: Map<number, Map<string, string>>;
  /** packageId -> importName -> NuxtAutoImportEntry */
  importsByPkg: Map<number, Map<string, NuxtAutoImportEntry>>;
}

export interface ReexportEntry {
  targetFileId: number;
  names: string[];
  aliases: Record<string, string>;
}

export interface TargetRef {
  fileId: number;
  symbolId: number;
  relPath: string;
}

export interface DerivedComponentNames {
  /** Primary canonical name (Nuxt path-prefixed if inside `components/`, else symbolName). */
  primary: string;
  /** Secondary fallback aliases (e.g. unprefixed basename when pathPrefix is disabled). */
  fallbacks: string[];
}

export interface FileSymbolLookupRow {
  id: number;
  file_id: number;
  name: string;
  kind: string;
  is_exported: number;
  is_default: number;
}

export function loadReexportsByFile(db: Database): Map<number, ReexportEntry[]> {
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

  const reexportsByFile = new Map<number, ReexportEntry[]>();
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
  return reexportsByFile;
}

export function resolveBarrelTarget(
  startFileId: number,
  targetName: string,
  reexportsByFile: Map<number, ReexportEntry[]>,
  pickSymbolId: (targetFileId: number, lookupName: string) => number | null,
  maxHops = 3
): { fileId: number; symbolId: number } | null {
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
        const symbolId = pickSymbolId(ent.targetFileId, nextLookup);
        if (symbolId !== null) {
          return { fileId: ent.targetFileId, symbolId };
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
}

export function loadPluginAutoImports(db: Database): NuxtAutoImportMaps {
  const componentsByPkg = new Map<number, Map<string, string>>();
  const importsByPkg = new Map<number, Map<string, NuxtAutoImportEntry>>();

  const pkgRows = db
    .query('SELECT id, root_path FROM packages')
    .all() as Array<{ id: number; root_path: string }>;

  const pluginsWithAutoImports = getDefaultPluginRegistry()
    .list()
    .filter((plugin) => typeof plugin.collectPackageAutoImports === 'function');

  if (pluginsWithAutoImports.length === 0) {
    return { componentsByPkg, importsByPkg };
  }

  for (const pkg of pkgRows) {
    for (const plugin of pluginsWithAutoImports) {
      const collected = plugin.collectPackageAutoImports!(pkg.root_path);
      if (collected.components.size > 0) {
        let compMap = componentsByPkg.get(pkg.id);
        if (!compMap) {
          compMap = new Map<string, string>();
          componentsByPkg.set(pkg.id, compMap);
        }
        for (const [k, v] of collected.components) compMap.set(k, v);
      }
      if (collected.imports.size > 0) {
        let impMap = importsByPkg.get(pkg.id);
        if (!impMap) {
          impMap = new Map<string, NuxtAutoImportEntry>();
          importsByPkg.set(pkg.id, impMap);
        }
        for (const [k, v] of collected.imports) impMap.set(k, v);
      }
    }
  }

  return { componentsByPkg, importsByPkg };
}

function toPascalCase(segment: string): string {
  return segment
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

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

export function addTargetRef(map: Map<string, TargetRef[]>, key: string, ref: TargetRef): void {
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
export function pickUnambiguousTarget(candidates: TargetRef[] | undefined): TargetRef | null {
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const nonLayer = candidates.filter((c) => !c.relPath.replace(/\\/g, '/').startsWith('layers/'));
  if (nonLayer.length === 1) return nonLayer[0]!;

  return null;
}

export function extractPayloadExportedName(payloadJson: string | null): string | undefined {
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

export function pickSymbolInFile(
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
