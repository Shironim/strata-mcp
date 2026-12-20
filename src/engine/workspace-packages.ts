import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, extname, join, relative, resolve } from 'node:path';
import {
  canonicalizePath,
  getRequestAllowedRoot,
  isBroadOrHomeDirectory,
  isPathWithinPrefix,
  resolveRealOrExistingAncestor,
} from './path-resolver';
import {
  extractTsconfigAliases,
  findPackageTsconfig,
  type PathAliasSource,
} from './workspace-aliases';
import type { FrontendFrameworkId } from '../contracts/plugin-types';

export type { PathAliasSource };

export interface WorkspacePackageInfo {
  packageKey: string;            // e.g. "apps/web", "packages/ui", "."
  name: string | null;           // package.json "name"
  rootPath: string;              // canonical absolute path
  tsconfigPath: string | null;   // nearest tsconfig.json / jsconfig.json
  framework: FrontendFrameworkId | 'js' | 'unknown';
  router: string;
  exportsMap: Record<string, string>; // subpath (".", "./types") -> relative source file
  manifestHash: string;
  workspaceDeps: string[];       // names of other workspace packages referenced
  aliasBaseUrl?: string;         // resolved tsconfig baseUrl (or pkg.rootPath)
  pathAliases?: Record<string, string[]>; // tsconfig/jsconfig compilerOptions.paths
  pathAliasSources?: PathAliasSource[];   // ordered per-tsconfig alias tables (supports Nuxt 4 project references)
}

export interface ResolvedMonorepoScope {
  /** Canonical workspace root owning the unified `.strata/graph.db` index. */
  workspaceRoot: string;
  /** Canonical directory originally requested by the caller. */
  requestedRoot: string;
  /** Package key (e.g. "apps/retail-pos") when requestedRoot is a sub-package of a parent monorepo. */
  impliedPackageKey?: string;
}

function readJsonSafe(filePath: string): Record<string, any> | null {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripYamlInlineComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function normalizeWorkspacePattern(rawToken: string): string | null {
  let token = rawToken.trim();
  if (
    token.length >= 2 &&
    ((token.startsWith("'") && token.endsWith("'")) || (token.startsWith('"') && token.endsWith('"')))
  ) {
    token = token.slice(1, -1).trim();
  }
  if (!token || token.startsWith('!')) return null;
  return token.replace(/\/+$/, '');
}

function splitInlineYamlArrayItems(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += inner[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      if (current.trim()) items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

export function parsePnpmWorkspaceYaml(raw: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  let inInlineArray = false;
  let inlineBuffer = '';

  const flushInlineArray = (chunk: string) => {
    for (const item of splitInlineYamlArrayItems(chunk)) {
      const norm = normalizeWorkspacePattern(item);
      if (norm) patterns.push(norm);
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    const cleaned = stripYamlInlineComment(line);
    if (!cleaned) continue;

    if (inInlineArray) {
      const closeIdx = cleaned.indexOf(']');
      if (closeIdx !== -1) {
        inlineBuffer += `,${cleaned.slice(0, closeIdx)}`;
        flushInlineArray(inlineBuffer);
        break;
      }
      inlineBuffer += `,${cleaned}`;
      continue;
    }

    if (!inPackages) {
      const pkgMatch = /^packages\s*:\s*(.*)$/.exec(cleaned);
      if (!pkgMatch) continue;
      const rest = (pkgMatch[1] ?? '').trim();
      if (rest.startsWith('[')) {
        const closeIdx = rest.indexOf(']');
        if (closeIdx !== -1) {
          flushInlineArray(rest.slice(1, closeIdx));
          break;
        }
        inInlineArray = true;
        inlineBuffer = rest.slice(1);
        continue;
      }
      if (rest) break;
      inPackages = true;
      continue;
    }

    if (/^[a-zA-Z0-9_-]+\s*:/.test(cleaned)) break;
    if (cleaned.startsWith('-')) {
      const norm = normalizeWorkspacePattern(cleaned.slice(1));
      if (norm) patterns.push(norm);
    }
  }
  return patterns;
}

function parsePnpmWorkspacePatterns(rootDir: string): string[] {
  const yamlPath = join(rootDir, 'pnpm-workspace.yaml');
  if (!existsSync(yamlPath)) return [];
  try {
    return parsePnpmWorkspaceYaml(readFileSync(yamlPath, 'utf8'));
  } catch {
    return [];
  }
}

function parsePackageJsonWorkspaces(rootDir: string): string[] {
  const pkg = readJsonSafe(join(rootDir, 'package.json'));
  if (!pkg?.workspaces) return [];
  const list = Array.isArray(pkg.workspaces)
    ? pkg.workspaces
    : Array.isArray(pkg.workspaces.packages)
      ? pkg.workspaces.packages
      : [];
  return list
    .filter((item: unknown): item is string => typeof item === 'string' && !item.startsWith('!'))
    .map((item: string) => item.replace(/\/+$/, ''));
}

function expandWorkspacePattern(rootDir: string, pattern: string): string[] {
  const results: string[] = [];
  if (!pattern.includes('*')) {
    const full = resolve(rootDir, pattern);
    if (existsSync(join(full, 'package.json'))) results.push(full);
    return results;
  }

  // Handle standard "dir/*" and "dir/**" patterns
  const isDeep = pattern.endsWith('/**');
  const baseRel = pattern.replace(/\/?\*\*?$/, '');
  const baseDir = resolve(rootDir, baseRel);
  if (!existsSync(baseDir)) return results;

  const walk = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === 'node_modules' || entry === '.git' || entry === 'dist' || entry === '.strata') {
        continue;
      }
      const full = join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      if (existsSync(join(full, 'package.json'))) {
        results.push(full);
      } else if (isDeep && depth < 4) {
        walk(full, depth + 1);
      }
    }
  };

  walk(baseDir, 0);
  return results;
}

function normalizeExportTarget(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of ['source', 'development', 'import', 'types', 'default']) {
      const candidate = normalizeExportTarget(obj[key]);
      if (candidate) return candidate;
    }
  }
  return null;
}

function extractExportsMap(pkg: Record<string, any> | null): Record<string, string> {
  const map: Record<string, string> = {};
  if (!pkg) return map;

  if (typeof pkg.exports === 'string') {
    map['.'] = pkg.exports;
  } else if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      const resolved = normalizeExportTarget(target);
      if (resolved) map[subpath] = resolved;
    }
  }

  if (!map['.']) {
    const fallback = pkg.source || pkg.module || pkg.main;
    if (typeof fallback === 'string') map['.'] = fallback;
  }
  return map;
}

function hasFileWithExtension(
  dir: string,
  targetExt: string,
  maxDepth = 3,
  excludeDeclarationFiles = false,
  excludeNonSourceDirs = false
): boolean {
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.strata']);
  if (excludeNonSourceDirs) {
    skipDirs.add('examples');
    skipDirs.add('example');
    skipDirs.add('test');
    skipDirs.add('tests');
    skipDirs.add('__tests__');
    skipDirs.add('fixtures');
    skipDirs.add('e2e');
  }
  const walk = (currentDir: string, depth: number): boolean => {
    if (depth > maxDepth) return false;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isFile() && extname(entry.name) === targetExt) {
        if (excludeDeclarationFiles && entry.name.endsWith('.d.ts')) continue;
        return true;
      }
      if (entry.isDirectory() && !skipDirs.has(entry.name) && !entry.name.startsWith('.')) {
        if (walk(join(currentDir, entry.name), depth + 1)) return true;
      }
    }
    return false;
  };
  return walk(dir, 0);
}

function detectPackageFrameworkAndRouter(
  pkgRoot: string,
  pkg: Record<string, any> | null
): { framework: FrontendFrameworkId | 'js' | 'unknown'; router: string } {
  const deps: Record<string, unknown> = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  };

  const has = (file: string) => existsSync(join(pkgRoot, file));

  if (has('nuxt.config.ts') || has('nuxt.config.js') || has('nuxt.config.mjs') || deps.nuxt || deps.nuxt3) {
    return { framework: 'nuxt', router: 'nuxt' };
  }
  if (has('next.config.ts') || has('next.config.mjs') || has('next.config.js') || deps.next) {
    const hasApp = existsSync(join(pkgRoot, 'app')) || existsSync(join(pkgRoot, 'src', 'app'));
    return { framework: 'next', router: hasApp ? 'next-app' : 'next-pages' };
  }
  if (has('astro.config.mjs') || has('astro.config.ts') || has('astro.config.js') || deps.astro) {
    return { framework: 'astro', router: 'astro' };
  }
  const hasInertiaDep = Boolean(
    deps['@inertiajs/vue3'] ||
      deps['@inertiajs/react'] ||
      deps['@inertiajs/svelte'] ||
      deps['@inertiajs/inertia-vue3'] ||
      deps['@inertiajs/inertia-react'] ||
      deps['@inertiajs/inertia-svelte']
  );
  const hasInertiaPagesDir =
    has('resources/js/Pages') ||
    has('resources/js/pages') ||
    has('resources/ts/Pages') ||
    has('resources/ts/pages') ||
    has('resources/scripts/Pages');

  if (
    has('svelte.config.js') ||
    has('svelte.config.ts') ||
    has('svelte.config.mjs') ||
    deps['@sveltejs/kit'] ||
    (deps.svelte && hasFileWithExtension(pkgRoot, '.svelte'))
  ) {
    return {
      framework: 'svelte',
      router: deps['@sveltejs/kit'] ? 'sveltekit' : hasInertiaDep || hasInertiaPagesDir ? 'inertia' : 'none',
    };
  }
  if (deps.vue) {
    return {
      framework: 'vue',
      router: deps['vue-router'] ? 'vue-router' : hasInertiaDep || hasInertiaPagesDir ? 'inertia' : 'none',
    };
  }
  if (deps.react) {
    return {
      framework: 'react',
      router:
        deps['react-router-dom'] || deps['react-router']
          ? 'react-router'
          : hasInertiaDep || hasInertiaPagesDir
            ? 'inertia'
            : 'none',
    };
  }
  if (hasInertiaDep || hasInertiaPagesDir) {
    const isVueInertia = hasFileWithExtension(pkgRoot, '.vue');
    return {
      framework: isVueInertia ? 'vue' : hasFileWithExtension(pkgRoot, '.svelte') ? 'svelte' : 'react',
      router: 'inertia',
    };
  }
  if (deps['@angular/core'] || has('angular.json')) {
    return {
      framework: 'angular',
      router: deps['@angular/router'] ? 'angular-router' : 'none',
    };
  }
  const hasTsConfig = has('tsconfig.json') || has('tsconfig.base.json');
  if (
    !hasTsConfig &&
    !hasFileWithExtension(pkgRoot, '.ts', 3, true, true) &&
    !hasFileWithExtension(pkgRoot, '.tsx', 3, true, true)
  ) {
    const hasJsOrTemplateSources =
      hasFileWithExtension(pkgRoot, '.js', 3, true, true) ||
      hasFileWithExtension(pkgRoot, '.jsx', 3, true, true) ||
      hasFileWithExtension(pkgRoot, '.mjs', 3, true, true) ||
      hasFileWithExtension(pkgRoot, '.cjs', 3, true, true);
    return {
      framework: hasJsOrTemplateSources ? 'js' : 'unknown',
      router: 'none',
    };
  }
  return { framework: 'ts', router: 'none' };
}

function buildPackageInfo(workspaceRoot: string, pkgRoot: string): WorkspacePackageInfo {
  const canonicalPkgRoot = canonicalizePath(pkgRoot);
  const rel = relative(workspaceRoot, canonicalPkgRoot).replace(/\\/g, '/');
  const packageKey = rel === '' ? '.' : rel;

  const pkgPath = join(canonicalPkgRoot, 'package.json');
  const rawPkg = existsSync(pkgPath) ? readFileSync(pkgPath, 'utf8') : '';
  let pkg: Record<string, any> | null = null;
  if (rawPkg) {
    try {
      pkg = JSON.parse(rawPkg) as Record<string, any>;
    } catch {
      pkg = null;
    }
  }
  const tsconfigPath = findPackageTsconfig(canonicalPkgRoot);
  const rawTsconfig = tsconfigPath && existsSync(tsconfigPath) ? readFileSync(tsconfigPath, 'utf8') : '';

  const { framework, router } = detectPackageFrameworkAndRouter(canonicalPkgRoot, pkg);
  const exportsMap = extractExportsMap(pkg);
  const { aliasBaseUrl, pathAliases, pathAliasSources, extraManifestTexts } =
    extractTsconfigAliases(
      canonicalPkgRoot,
      tsconfigPath,
      framework === 'js' || framework === 'angular' ? 'unknown' : framework
    );

  const hash = createHash('sha256')
    .update(rawPkg)
    .update('\0')
    .update(rawTsconfig);
  for (const extra of extraManifestTexts) {
    hash.update('\0').update(extra);
  }
  const manifestHash = hash.digest('hex');

  const allDeps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const workspaceDeps = Object.keys(allDeps);

  return {
    packageKey,
    name: typeof pkg?.name === 'string' ? pkg.name : null,
    rootPath: canonicalPkgRoot,
    tsconfigPath,
    framework,
    router,
    exportsMap,
    manifestHash,
    workspaceDeps,
    ...(aliasBaseUrl ? { aliasBaseUrl } : {}),
    ...(pathAliases ? { pathAliases } : {}),
    ...(pathAliasSources ? { pathAliasSources } : {}),
  };
}

const FRONTEND_CONFIG_FILES = [
  'nuxt.config.ts',
  'nuxt.config.js',
  'nuxt.config.mjs',
  'next.config.ts',
  'next.config.mjs',
  'next.config.js',
  'astro.config.mjs',
  'astro.config.ts',
  'astro.config.js',
  'svelte.config.js',
  'svelte.config.ts',
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mjs',
  'angular.json',
] as const;

function hasFrontendProjectMarkers(dir: string): boolean {
  if (FRONTEND_CONFIG_FILES.some((cfg) => existsSync(join(dir, cfg)))) {
    return true;
  }
  const pkg = readJsonSafe(join(dir, 'package.json'));
  if (!pkg) return false;
  const deps: Record<string, unknown> = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };
  return Boolean(
    deps.vue ||
      deps.nuxt ||
      deps.nuxt3 ||
      deps.react ||
      deps.next ||
      deps.svelte ||
      deps['@sveltejs/kit'] ||
      deps.astro ||
      deps['@angular/core']
  );
}

/**
 * Shallow scan (depth <= 2) for monolith repositories where frontend and backend
 * live in separate subdirectories without a root workspace manifest (e.g. backend/ + frontend/).
 */
function discoverMonolithSubprojects(absRoot: string): string[] {
  const found: string[] = [];
  const skip = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    '.strata',
    '.next',
    '.nuxt',
    '.output',
    'vendor',
    'target',
    'coverage',
    '__pycache__',
  ]);

  const scan = (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry) || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      const nestedPatterns = new Set<string>([
        ...parsePnpmWorkspacePatterns(full),
        ...parsePackageJsonWorkspaces(full),
      ]);
      if (nestedPatterns.size > 0) {
        for (const pattern of nestedPatterns) {
          for (const pkgRoot of expandWorkspacePattern(full, pattern)) {
            found.push(canonicalizePath(pkgRoot));
          }
        }
        continue;
      }
      if (existsSync(join(full, 'package.json')) && hasFrontendProjectMarkers(full)) {
        found.push(canonicalizePath(full));
      } else if (depth < 2) {
        scan(full, depth + 1);
      }
    }
  };

  scan(absRoot, 1);
  return found;
}

/**
 * Discovers frontend packages across all supported repository layouts:
 * - Monorepo (pnpm-workspace.yaml or package.json#workspaces)
 * - Monolith with separate frontend subdirectory (e.g. backend/ + frontend/ or web/)
 * - Single-repo frontend or fullstack JS/TS application (Next.js, Nuxt, SvelteKit, Astro, Vue, React)
 */
export function discoverWorkspacePackages(workspaceRoot: string): WorkspacePackageInfo[] {
  const absRoot = canonicalizePath(workspaceRoot);
  const patterns = new Set<string>([
    ...parsePnpmWorkspacePatterns(absRoot),
    ...parsePackageJsonWorkspaces(absRoot),
  ]);

  const discoveredRoots = new Set<string>();
  for (const pattern of patterns) {
    for (const pkgRoot of expandWorkspacePattern(absRoot, pattern)) {
      discoveredRoots.add(canonicalizePath(pkgRoot));
    }
  }

  // If no workspace manifest is present, check for monolith frontend subdirectories
  if (discoveredRoots.size === 0) {
    const rootIsFrontend = hasFrontendProjectMarkers(absRoot);
    if (rootIsFrontend) {
      discoveredRoots.add(absRoot);
    } else {
      for (const sub of discoverMonolithSubprojects(absRoot)) {
        discoveredRoots.add(sub);
      }
    }
  }

  if (discoveredRoots.size === 0) {
    discoveredRoots.add(absRoot);
  }

  const packages = [...discoveredRoots]
    .sort()
    .map((pkgRoot) => buildPackageInfo(absRoot, pkgRoot));

  // Narrow workspaceDeps to actual internal workspace package names
  const workspaceNames = new Set(packages.map((p) => p.name).filter((n): n is string => Boolean(n)));
  for (const pkg of packages) {
    pkg.workspaceDeps = pkg.workspaceDeps.filter((dep) => workspaceNames.has(dep));
  }

  return packages;
}

export {
  matchOwningPackage,
  resolvePackageAliasImport,
  resolveRelativeModuleFile,
  resolveWorkspacePackageImport,
} from './workspace-resolution';

/**
 * Resolves a requested directory against any enclosing monorepo root (pnpm-workspace.yaml or
 * package.json#workspaces). When `requestedRoot` matches a workspace package of an enclosing
 * monorepo, returns the monorepo root as `workspaceRoot` (enabling a single unified `.strata/graph.db`)
 * and sets `impliedPackageKey` (e.g. "apps/retail-pos") as a virtual sub-scope.
 */
export function resolveMonorepoScope(requestedRoot: string, allowedRootOverride?: string): ResolvedMonorepoScope {
  const absRequested = canonicalizePath(requestedRoot);
  if (!absRequested) {
    return { workspaceRoot: absRequested, requestedRoot: absRequested };
  }
  const rawAllowed = allowedRootOverride?.trim() || getRequestAllowedRoot() || process.env.STRATA_ALLOWED_ROOT?.trim();
  const absAllowed = rawAllowed ? resolveRealOrExistingAncestor(rawAllowed) : undefined;
  const isWithinAllowed = (dir: string): boolean => {
    if (!absAllowed) return true;
    return isPathWithinPrefix(resolveRealOrExistingAncestor(dir), absAllowed);
  };

  let current = dirname(absRequested);
  while (current && current !== dirname(current)) {
    if (isBroadOrHomeDirectory(current)) break;
    if (!isWithinAllowed(current)) break;

    const patterns = new Set<string>([
      ...parsePnpmWorkspacePatterns(current),
      ...parsePackageJsonWorkspaces(current),
    ]);

    if (patterns.size > 0) {
      for (const pattern of patterns) {
        for (const pkgRoot of expandWorkspacePattern(current, pattern)) {
          const canonPkgRoot = canonicalizePath(pkgRoot);
          if (canonPkgRoot === absRequested) {
            const rel = relative(current, canonPkgRoot).replace(/\\/g, '/');
            return {
              workspaceRoot: canonicalizePath(current),
              requestedRoot: absRequested,
              impliedPackageKey: rel || undefined,
            };
          }
        }
      }
    }

    // Do not walk past a git repository boundary
    if (existsSync(join(current, '.git'))) {
      break;
    }

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return {
    workspaceRoot: absRequested,
    requestedRoot: absRequested,
  };
}
