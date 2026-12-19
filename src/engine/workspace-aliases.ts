import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { canonicalizePath } from './path-resolver';
import { parseTypeScript } from './source-parser';
import type { FrontendFrameworkId } from '../contracts/plugin-types';

export interface PathAliasSource {
  baseUrl: string;
  paths: Record<string, string[]>;
}

export function findPackageTsconfig(pkgRoot: string): string | null {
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

export function extractTsconfigAliases(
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
