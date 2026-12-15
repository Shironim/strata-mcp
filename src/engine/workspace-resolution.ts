import { existsSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { canonicalizePath } from './path-resolver';
import type { PathAliasSource } from './workspace-aliases';
import type { WorkspacePackageInfo } from './workspace-packages';

const RESOLVE_FILE_EXTS = ['', '.ts', '.tsx', '.vue', '.svelte', '.astro', '.js', '.jsx'] as const;
const KNOWN_SOURCE_EXTS = new Set<string>(['.ts', '.tsx', '.vue', '.svelte', '.astro', '.js', '.jsx', '.mjs', '.cjs', '.json']);
const RESOLVE_INDEX_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.vue'] as const;

function tryResolveCandidateFile(candidate: string, fileSet?: ReadonlySet<string>): string | null {
  const canonBase = canonicalizePath(candidate);
  const existingExt = extname(canonBase).toLowerCase();
  const exts = KNOWN_SOURCE_EXTS.has(existingExt) ? ([''] as const) : RESOLVE_FILE_EXTS;
  if (fileSet) {
    for (const ext of exts) {
      const full = canonBase + ext;
      if (fileSet.has(full)) return full;
    }
    for (const ext of RESOLVE_INDEX_EXTS) {
      const idx = join(canonBase, `index${ext}`);
      if (fileSet.has(idx)) return idx;
    }
    return null;
  }
  for (const ext of exts) {
    const full = canonBase + ext;
    if (existsSync(full) && statSync(full).isFile()) return full;
  }
  for (const ext of RESOLVE_INDEX_EXTS) {
    const idx = join(canonBase, `index${ext}`);
    if (existsSync(idx) && statSync(idx).isFile()) return idx;
  }
  return null;
}

const packageByNameCache = new WeakMap<
  readonly WorkspacePackageInfo[],
  Map<string, WorkspacePackageInfo>
>();

function getPackageByNameMap(
  packages: readonly WorkspacePackageInfo[]
): Map<string, WorkspacePackageInfo> {
  let map = packageByNameCache.get(packages);
  if (!map) {
    map = new Map<string, WorkspacePackageInfo>();
    for (const pkg of packages) {
      if (pkg.name && !map.has(pkg.name)) {
        map.set(pkg.name, pkg);
      }
    }
    packageByNameCache.set(packages, map);
  }
  return map;
}

function extractPackageNameFromSpecifier(specifier: string): string | null {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/')) return null;
  if (specifier.startsWith('@')) {
    const firstSlash = specifier.indexOf('/');
    if (firstSlash === -1) return null;
    const secondSlash = specifier.indexOf('/', firstSlash + 1);
    return secondSlash === -1 ? specifier : specifier.slice(0, secondSlash);
  }
  const firstSlash = specifier.indexOf('/');
  return firstSlash === -1 ? specifier : specifier.slice(0, firstSlash);
}

/**
 * Resolves a workspace package import (e.g. "@acme/ui" or "@acme/ui/BaseButton.vue")
 * directly to its canonical source file path.
 * When `fileSet` is provided, uses O(1) in-memory Set lookups instead of filesystem stat syscalls.
 */
export function resolveWorkspacePackageImport(
  specifier: string,
  packages: readonly WorkspacePackageInfo[],
  fileSet?: ReadonlySet<string>
): string | null {
  const pkgName = extractPackageNameFromSpecifier(specifier);
  if (!pkgName) return null;

  const pkg = getPackageByNameMap(packages).get(pkgName);
  if (!pkg || !pkg.name) return null;

  if (specifier === pkg.name) {
    const target = pkg.exportsMap['.'];
    if (target) {
      const hit = tryResolveCandidateFile(resolve(pkg.rootPath, target), fileSet);
      if (hit) return hit;
    }
    return tryResolveCandidateFile(join(pkg.rootPath, 'src', 'index'), fileSet);
  }
  if (specifier.startsWith(`${pkg.name}/`)) {
    const subpath = `./${specifier.slice(pkg.name.length + 1)}`;
    const exact = pkg.exportsMap[subpath];
    if (exact) {
      const hit = tryResolveCandidateFile(resolve(pkg.rootPath, exact), fileSet);
      if (hit) return hit;
    }
    // Wildcard export e.g. "./*": "./src/*"
    for (const [expKey, expVal] of Object.entries(pkg.exportsMap)) {
      if (expKey.endsWith('/*') && expVal.endsWith('/*')) {
        const prefix = expKey.slice(0, -1);
        if (subpath.startsWith(prefix)) {
          const rest = subpath.slice(prefix.length);
          const hit = tryResolveCandidateFile(resolve(pkg.rootPath, expVal.slice(0, -1) + rest), fileSet);
          if (hit) return hit;
        }
      }
    }
    // Fallback: package root or src/
    const direct =
      tryResolveCandidateFile(resolve(pkg.rootPath, subpath), fileSet) ??
      tryResolveCandidateFile(resolve(pkg.rootPath, 'src', subpath.slice(2)), fileSet);
    if (direct) return direct;
  }
  return null;
}

/**
 * Finds the most specific owning package for a file path (longest rootPath match).
 */
export function matchOwningPackage(
  filePath: string,
  packages: readonly WorkspacePackageInfo[]
): WorkspacePackageInfo | null {
  const abs = canonicalizePath(filePath);
  let best: WorkspacePackageInfo | null = null;
  for (const pkg of packages) {
    if (abs === pkg.rootPath || abs.startsWith(pkg.rootPath + '/') || abs.startsWith(pkg.rootPath + '\\')) {
      if (!best || pkg.rootPath.length > best.rootPath.length) {
        best = pkg;
      }
    }
  }
  return best;
}

/**
 * Resolves a relative import specifier from `containingFile` to a canonical file path.
 * When `fileSet` is provided, uses O(1) in-memory Set lookups instead of filesystem stat syscalls.
 */
export function resolveRelativeModuleFile(
  containingFile: string,
  specifier: string,
  fileSet?: ReadonlySet<string>
): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(containingFile), specifier);
  return tryResolveCandidateFile(base, fileSet);
}

/**
 * SSOT alias resolver for tsconfig/jsconfig `compilerOptions.paths` (including Nuxt 4
 * `.nuxt/tsconfig.app.json` project references) and common bundler/Nuxt prefixes
 * (`@/...`, `~/...`, `@@/...`, `~~/...`, `#shared/...`) within a workspace package.
 * Handles extensionless imports, `.vue`/`.svelte`/`.astro`/`.ts`/`.tsx` targets, and `/index.*`.
 */
export function resolvePackageAliasImport(
  specifier: string,
  pkg: WorkspacePackageInfo,
  fileSet?: ReadonlySet<string>
): string | null {
  const aliasSources: PathAliasSource[] =
    pkg.pathAliasSources && pkg.pathAliasSources.length > 0
      ? pkg.pathAliasSources
      : pkg.pathAliases
        ? [{ baseUrl: pkg.aliasBaseUrl ?? pkg.rootPath, paths: pkg.pathAliases }]
        : [];

  for (const source of aliasSources) {
    const base = source.baseUrl || pkg.rootPath;
    for (const [pattern, targets] of Object.entries(source.paths)) {
      if (pattern === specifier) {
        for (const t of targets) {
          const hit = tryResolveCandidateFile(resolve(base, t), fileSet);
          if (hit) return hit;
        }
      } else if (pattern.includes('*')) {
        const starIdx = pattern.indexOf('*');
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
          const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
          for (const t of targets) {
            const candidate = t.includes('*') ? t.replace('*', matched) : t + matched;
            const hit = tryResolveCandidateFile(resolve(base, candidate), fileSet);
            if (hit) return hit;
          }
        }
      }
    }
  }

  // Fallback for Nuxt rootDir aliases (`@@/`, `~~/`)
  if (specifier.startsWith('@@/') || specifier.startsWith('~~/')) {
    const rest = specifier.slice(3);
    const hit = tryResolveCandidateFile(resolve(pkg.rootPath, rest), fileSet);
    if (hit) return hit;
  }

  // Fallback for SvelteKit `$lib/` alias when .svelte-kit/tsconfig.json has not been generated yet
  if (specifier.startsWith('$lib/')) {
    const rest = specifier.slice('$lib/'.length);
    const hit = tryResolveCandidateFile(resolve(pkg.rootPath, 'src', 'lib', rest), fileSet);
    if (hit) return hit;
  }

  // Fallback for Nuxt 4 `#shared/` alias
  if (specifier.startsWith('#shared/')) {
    const rest = specifier.slice('#shared/'.length);
    const hit = tryResolveCandidateFile(resolve(pkg.rootPath, 'shared', rest), fileSet);
    if (hit) return hit;
  }

  // Fallback for Nuxt 4 (`app/`), Vite/Webpack (`src/`), Laravel Vite (`resources/js/`, `resources/ts/`), and Nuxt 3 / root-level `@/` or `~/` aliases
  if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
    const rest = specifier.slice(2);
    const candidates = [
      resolve(pkg.rootPath, 'app', rest),
      resolve(pkg.rootPath, 'src', rest),
      resolve(pkg.rootPath, 'resources', 'js', rest),
      resolve(pkg.rootPath, 'resources', 'ts', rest),
      resolve(pkg.rootPath, rest),
    ];
    for (const candidate of candidates) {
      const hit = tryResolveCandidateFile(candidate, fileSet);
      if (hit) return hit;
    }
  }

  return null;
}
