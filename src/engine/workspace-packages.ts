import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { canonicalizePath, getRequestAllowedRoot, isBroadOrHomeDirectory } from './path-resolver';
import { parseTypeScript } from './source-parser';
import type { FrontendFrameworkId } from '../plugins/types';

export interface PathAliasSource {
  baseUrl: string;
  paths: Record<string, string[]>;
}

export interface WorkspacePackageInfo {
  packageKey: string;            // e.g. "apps/web", "packages/ui", "."
  name: string | null;           // package.json "name"
  rootPath: string;              // canonical absolute path
  tsconfigPath: string | null;   // nearest tsconfig.json / jsconfig.json
  framework: FrontendFrameworkId | 'unknown';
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

function hasFileWithExtension(dir: string, targetExt: string, maxDepth = 3): boolean {
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.strata']);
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
): { framework: FrontendFrameworkId | 'unknown'; router: string } {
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
  return { framework: 'ts', router: 'none' };
}

function findPackageTsconfig(pkgRoot: string): string | null {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const candidate = join(pkgRoot, name);
    if (existsSync(candidate)) return canonicalizePath(candidate);
  }
  return null;
}

function readSingleTsconfigAliases(
  tsconfigFile: string
): {
  source?: PathAliasSource;
  baseUrl?: string;
  references: string[];
  rawText: string;
} {
  if (!existsSync(tsconfigFile)) {
    return { references: [], rawText: '' };
  }
  const rawText = (() => {
    try {
      return readFileSync(tsconfigFile, 'utf8');
    } catch {
      return '';
    }
  })();
  try {
    const readRes = ts.readConfigFile(tsconfigFile, (p) =>
      p === tsconfigFile ? rawText : ts.sys.readFile(p)
    );
    if (readRes.error || !readRes.config) {
      return { references: [], rawText };
    }
    const configDir = dirname(tsconfigFile);
    const references: string[] = [];
    if (Array.isArray(readRes.config.references)) {
      for (const ref of readRes.config.references) {
        if (!ref || typeof ref !== 'object' || typeof ref.path !== 'string') continue;
        const resolvedRef = resolve(configDir, ref.path);
        const candidate = resolvedRef.endsWith('.json')
          ? resolvedRef
          : join(resolvedRef, 'tsconfig.json');
        if (existsSync(candidate)) {
          references.push(canonicalizePath(candidate));
        }
      }
    }

    // Use a non-scanning ParseConfigHost so TypeScript resolves extends/paths/baseUrl without walking the repo tree.
    const noScanHost: ts.ParseConfigHost = {
      useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
      readDirectory: () => [],
      fileExists: ts.sys.fileExists,
      readFile: (p) => (p === tsconfigFile ? rawText : ts.sys.readFile(p)),
    };
    const parsed = ts.parseJsonConfigFileContent(
      readRes.config,
      noScanHost,
      configDir,
      undefined,
      tsconfigFile
    );
    const paths = parsed.options.paths;
    const baseUrl = parsed.options.baseUrl
      ? canonicalizePath(resolve(configDir, parsed.options.baseUrl))
      : canonicalizePath(configDir);

    if (!paths || Object.keys(paths).length === 0) {
      return {
        baseUrl: parsed.options.baseUrl ? baseUrl : undefined,
        references,
        rawText,
      };
    }

    const cleanPaths: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(paths)) {
      if (Array.isArray(v)) cleanPaths[k] = v.filter((x): x is string => typeof x === 'string');
    }
    return {
      source: { baseUrl, paths: cleanPaths },
      baseUrl,
      references,
      rawText,
    };
  } catch {
    return { references: [], rawText };
  }
}

function extractViteAliasTarget(expr: ts.Expression, pkgRoot: string): string | null {
  const unwrapped = ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) ? expr.expression : expr;

  if (ts.isStringLiteralLike(unwrapped)) {
    const raw = unwrapped.text.trim();
    if (!raw) return null;
    const normalized = raw.startsWith('/') ? raw.slice(1) : raw;
    return relative(pkgRoot, resolve(pkgRoot, normalized)).replace(/\\/g, '/') || '.';
  }

  if (ts.isNewExpression(unwrapped) && ts.isIdentifier(unwrapped.expression) && unwrapped.expression.text === 'URL') {
    const firstArg = unwrapped.arguments?.[0];
    if (firstArg && ts.isStringLiteralLike(firstArg)) {
      const target = resolve(pkgRoot, firstArg.text.trim());
      return relative(pkgRoot, target).replace(/\\/g, '/') || '.';
    }
    return null;
  }

  if (ts.isCallExpression(unwrapped)) {
    const calleeName = ts.isIdentifier(unwrapped.expression)
      ? unwrapped.expression.text
      : ts.isPropertyAccessExpression(unwrapped.expression)
        ? unwrapped.expression.name.text
        : '';

    if (calleeName === 'fileURLToPath' && unwrapped.arguments[0]) {
      return extractViteAliasTarget(unwrapped.arguments[0], pkgRoot);
    }

    if (calleeName === 'resolve' || calleeName === 'join') {
      const parts: string[] = [];
      for (const arg of unwrapped.arguments) {
        if (ts.isStringLiteralLike(arg)) {
          parts.push(arg.text);
        }
      }
      if (parts.length > 0) {
        return relative(pkgRoot, resolve(pkgRoot, ...parts)).replace(/\\/g, '/') || '.';
      }
    }
  }

  return null;
}

function addViteAliasEntry(
  paths: Record<string, string[]>,
  aliasKey: string,
  relTarget: string
): void {
  const cleanKey = aliasKey.replace(/\/+$/, '');
  const cleanTarget = relTarget.replace(/\/+$/, '') || '.';
  if (!cleanKey) return;

  const wildcardPattern = `${cleanKey}/*`;
  const wildcardTarget = cleanTarget === '.' ? './*' : `${cleanTarget}/*`;
  if (!paths[wildcardPattern]) paths[wildcardPattern] = [];
  if (!paths[wildcardPattern].includes(wildcardTarget)) {
    paths[wildcardPattern].push(wildcardTarget);
  }

  if (!aliasKey.endsWith('/')) {
    if (!paths[cleanKey]) paths[cleanKey] = [];
    if (!paths[cleanKey].includes(cleanTarget)) {
      paths[cleanKey].push(cleanTarget);
    }
  }
}

function readViteConfigAliases(pkgRoot: string): {
  source?: PathAliasSource;
  rawText?: string;
} {
  const candidates = ['vite.config.ts', 'vite.config.js', 'vite.config.mts', 'vite.config.mjs'];
  let configPath: string | null = null;
  for (const name of candidates) {
    const full = join(pkgRoot, name);
    if (existsSync(full)) {
      configPath = full;
      break;
    }
  }
  if (!configPath) return {};

  let rawText = '';
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch {
    return {};
  }

  const sf = parseTypeScript(configPath, rawText, ts.ScriptKind.TS);
  const paths: Record<string, string[]> = {};

  const collectAliasValue = (expr: ts.Expression) => {
    const targetExpr = ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) ? expr.expression : expr;
    if (ts.isObjectLiteralExpression(targetExpr)) {
      for (const prop of targetExpr.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = ts.isStringLiteralLike(prop.name) || ts.isIdentifier(prop.name) ? prop.name.text : null;
        if (!key) continue;
        const relTarget = extractViteAliasTarget(prop.initializer, pkgRoot);
        if (relTarget) {
          addViteAliasEntry(paths, key, relTarget);
        }
      }
      return;
    }
    if (ts.isArrayLiteralExpression(targetExpr)) {
      for (const elem of targetExpr.elements) {
        if (!ts.isObjectLiteralExpression(elem)) continue;
        let findKey: string | null = null;
        let replacementExpr: ts.Expression | null = null;
        for (const prop of elem.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : null;
          if (propName === 'find' && ts.isStringLiteralLike(prop.initializer)) {
            findKey = prop.initializer.text;
          } else if (propName === 'replacement') {
            replacementExpr = prop.initializer;
          }
        }
        if (findKey && replacementExpr) {
          const relTarget = extractViteAliasTarget(replacementExpr, pkgRoot);
          if (relTarget) {
            addViteAliasEntry(paths, findKey, relTarget);
          }
        }
      }
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node)) {
      const propName = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : null;
      if (propName === 'alias') {
        collectAliasValue(node.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return {
    rawText,
    ...(Object.keys(paths).length > 0 ? { source: { baseUrl: pkgRoot, paths } } : {}),
  };
}

function extractTsconfigAliases(
  pkgRoot: string,
  tsconfigPath: string | null,
  framework: FrontendFrameworkId | 'unknown'
): {
  aliasBaseUrl?: string;
  pathAliases?: Record<string, string[]>;
  pathAliasSources?: PathAliasSource[];
  extraManifestTexts: string[];
} {
  const candidateFiles: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (p: string | null) => {
    if (!p) return;
    const canon = canonicalizePath(p);
    if (!seen.has(canon) && existsSync(canon)) {
      seen.add(canon);
      candidateFiles.push(canon);
    }
  };

  addCandidate(tsconfigPath);

  const sources: PathAliasSource[] = [];
  const extraManifestTexts: string[] = [];
  let primaryBaseUrl: string | undefined;

  for (let i = 0; i < candidateFiles.length; i++) {
    const file = candidateFiles[i]!;
    const res = readSingleTsconfigAliases(file);
    if (i > 0 && res.rawText) {
      extraManifestTexts.push(res.rawText);
    }
    if (!primaryBaseUrl && res.baseUrl) {
      primaryBaseUrl = res.baseUrl;
    }
    if (res.source) {
      sources.push(res.source);
    }
    // Follow project references (e.g. Nuxt 4 tsconfig.json -> ./.nuxt/tsconfig.app.json)
    for (const refPath of res.references) {
      addCandidate(refPath);
    }
  }

  // Fallback: inspect Nuxt generated tsconfig files even if root tsconfig.json omits references/extends
  if (framework === 'nuxt' || existsSync(join(pkgRoot, '.nuxt'))) {
    for (const nuxtCfg of [
      join(pkgRoot, '.nuxt', 'tsconfig.app.json'),
      join(pkgRoot, '.nuxt', 'tsconfig.json'),
    ]) {
      const canon = canonicalizePath(nuxtCfg);
      if (seen.has(canon) || !existsSync(canon)) continue;
      seen.add(canon);
      const res = readSingleTsconfigAliases(canon);
      if (res.rawText) extraManifestTexts.push(res.rawText);
      if (!primaryBaseUrl && res.baseUrl) primaryBaseUrl = res.baseUrl;
      if (res.source) sources.push(res.source);
    }
  }

  const viteAlias = readViteConfigAliases(pkgRoot);
  if (viteAlias.rawText) {
    extraManifestTexts.push(viteAlias.rawText);
  }
  if (viteAlias.source) {
    sources.push(viteAlias.source);
  }

  if (sources.length === 0) {
    return {
      ...(primaryBaseUrl ? { aliasBaseUrl: primaryBaseUrl } : {}),
      extraManifestTexts,
    };
  }

  return {
    aliasBaseUrl: sources[0]!.baseUrl || primaryBaseUrl || pkgRoot,
    pathAliases: sources[0]!.paths,
    pathAliasSources: sources,
    extraManifestTexts,
  };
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
    extractTsconfigAliases(canonicalPkgRoot, tsconfigPath, framework);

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
      deps.astro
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
  const absAllowed = rawAllowed ? canonicalizePath(rawAllowed) : undefined;
  const isWithinAllowed = (dir: string): boolean => {
    if (!absAllowed) return true;
    const rel = relative(absAllowed, dir);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel));
  };

  let current = dirname(absRequested);
  while (current && current !== dirname(current)) {
    if (isBroadOrHomeDirectory(current)) break;
    if (!isWithinAllowed(canonicalizePath(current))) break;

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
