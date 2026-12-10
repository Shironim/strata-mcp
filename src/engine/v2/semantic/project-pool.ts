import { existsSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import ts from 'typescript';
import { assertSafeOffset, positionFromLineStarts } from '../../../utils/source-position';
import { canonicalizePath, isPathWithinPrefix } from '../../path-resolver';
import {
  discoverWorkspacePackages,
  matchOwningPackage,
  type WorkspacePackageInfo,
} from '../workspace-packages';
import { createStrataLanguageServiceHost } from './language-host';
import { stripVirtualTsxSuffix, VirtualFileRegistry } from './virtual-registry';

export interface SemanticPoolConfig {
  maxActiveProjects: number;
  maxMemoryMb: number;
  idleTtlMs: number;
}

export interface SemanticLocation {
  filePath: string;
  startOffset: number;
  endOffset: number;
  line: number;
  column: number;
  kind?: string;
}

export interface SemanticReference extends SemanticLocation {
  isDefinition: boolean;
  isWriteAccess: boolean;
}

export interface SemanticPropInfo {
  name: string;
  type: string;
  required: boolean;
}

interface ActiveProject {
  key: string;
  pkg: WorkspacePackageInfo;
  languageService: ts.LanguageService;
  ambientMacrosPath: string;
  syncScriptFile: (filePath: string) => boolean;
  refreshScriptFiles: () => void;
  lastUsedAt: number;
}

interface CachedPackagesEntry {
  packages: WorkspacePackageInfo[];
  trackedFiles: string[];
  fingerprint: string;
}

const DEFAULT_POOL_CONFIG: SemanticPoolConfig = {
  maxActiveProjects: 3,
  maxMemoryMb: 512,
  idleTtlMs: 10 * 60 * 1000,
};

function isManifestOrConfigFile(filePath: string): boolean {
  const name = basename(filePath);
  return (
    name === 'package.json' ||
    name === 'pnpm-workspace.yaml' ||
    /^tsconfig(\..+)?\.json$/.test(name) ||
    /^jsconfig(\..+)?\.json$/.test(name) ||
    /^nuxt\.config\./.test(name) ||
    /^vite\.config\./.test(name)
  );
}

function collectManifestTrackedFiles(absRoot: string, pkgs: readonly WorkspacePackageInfo[]): string[] {
  const tracked = new Set<string>();
  const add = (p: string | null | undefined) => {
    if (p) tracked.add(canonicalizePath(p));
  };

  for (const name of [
    'package.json',
    'pnpm-workspace.yaml',
    'tsconfig.json',
    'jsconfig.json',
    'nuxt.config.ts',
    'nuxt.config.js',
    'nuxt.config.mjs',
    'vite.config.ts',
    'vite.config.js',
    'vite.config.mts',
    'vite.config.mjs',
    'apps',
    'packages',
  ]) {
    add(join(absRoot, name));
  }

  for (const pkg of pkgs) {
    add(join(pkg.rootPath, 'package.json'));
    add(pkg.tsconfigPath);
    add(join(pkg.rootPath, 'tsconfig.json'));
    add(join(pkg.rootPath, 'jsconfig.json'));
    add(join(pkg.rootPath, '.nuxt', 'tsconfig.app.json'));
    add(join(pkg.rootPath, '.nuxt', 'tsconfig.json'));
    for (const cfg of [
      'nuxt.config.ts',
      'nuxt.config.js',
      'nuxt.config.mjs',
      'vite.config.ts',
      'vite.config.js',
      'vite.config.mts',
      'vite.config.mjs',
    ]) {
      add(join(pkg.rootPath, cfg));
    }
  }

  return [...tracked].sort();
}

function computeManifestFingerprint(trackedFiles: readonly string[]): string {
  const parts: string[] = [];
  for (const file of trackedFiles) {
    try {
      const st = statSync(file);
      parts.push(`${file}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${file}:missing`);
    }
  }
  return parts.join('\n');
}

/**
 * Scoped TypeScript Semantic Engine Pool:
 * Lazily creates and caches ts.LanguageService instances per package/tsconfig
 * with LRU eviction, Virtual TSX projection, and bidirectional source remapping.
 */
export class SemanticProjectPool {
  private readonly config: SemanticPoolConfig;
  private readonly active = new Map<string, ActiveProject>();
  private readonly virtualRegistry = new VirtualFileRegistry();
  private readonly packageCache = new Map<string, CachedPackagesEntry>();

  constructor(config: Partial<SemanticPoolConfig> = {}) {
    this.config = { ...DEFAULT_POOL_CONFIG, ...config };
  }

  getActiveProjectCount(): number {
    return this.active.size;
  }

  getActiveProjectKeys(): string[] {
    return [...this.active.keys()];
  }

  private getPackages(workspaceRoot: string): WorkspacePackageInfo[] {
    const abs = canonicalizePath(workspaceRoot);
    const cached = this.packageCache.get(abs);
    if (cached) {
      const currentFp = computeManifestFingerprint(cached.trackedFiles);
      if (currentFp === cached.fingerprint) {
        return cached.packages;
      }
      this.packageCache.delete(abs);
    }

    const packages = discoverWorkspacePackages(abs);
    const trackedFiles = collectManifestTrackedFiles(abs, packages);
    const fingerprint = computeManifestFingerprint(trackedFiles);
    this.packageCache.set(abs, { packages, trackedFiles, fingerprint });
    return packages;
  }

  private disposeProjectEntry(key: string, proj: ActiveProject): void {
    proj.languageService.dispose();
    this.active.delete(key);
    const rootInUse = [...this.active.values()].some((p) => p.pkg.rootPath === proj.pkg.rootPath);
    if (!rootInUse) {
      this.virtualRegistry.evictPrefix(proj.pkg.rootPath);
    }
  }

  private evictIfNeeded(now = Date.now()): void {
    // 1. Idle TTL eviction
    for (const [key, proj] of [...this.active.entries()]) {
      if (now - proj.lastUsedAt >= this.config.idleTtlMs) {
        this.disposeProjectEntry(key, proj);
      }
    }

    // 2. LRU eviction when exceeding maxActiveProjects or memory soft-cap
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    const overMem = rssMb > this.config.maxMemoryMb;
    while (
      this.active.size > this.config.maxActiveProjects ||
      (overMem && this.active.size > 1)
    ) {
      const oldestKey = this.active.keys().next().value;
      if (!oldestKey) break;
      const oldestProj = this.active.get(oldestKey);
      if (oldestProj) this.disposeProjectEntry(oldestKey, oldestProj);
      if (this.active.size <= 1) break;
    }
  }

  acquireProject(workspaceRoot: string, packageKeyOrFilePath: string): ActiveProject | null {
    const absRoot = canonicalizePath(workspaceRoot);
    const allPackages = this.getPackages(absRoot);
    const pkg =
      allPackages.find((p) => p.packageKey === packageKeyOrFilePath) ??
      matchOwningPackage(packageKeyOrFilePath, allPackages);
    if (!pkg) return null;

    const projectKey = `${absRoot}\0${pkg.tsconfigPath ?? pkg.rootPath}`;
    const existing = this.active.get(projectKey);
    if (existing) {
      if (
        existing.pkg.manifestHash !== pkg.manifestHash ||
        existing.pkg.packageKey !== pkg.packageKey ||
        existing.pkg.tsconfigPath !== pkg.tsconfigPath
      ) {
        this.disposeProjectEntry(projectKey, existing);
      } else {
        existing.lastUsedAt = Date.now();
        // Refresh LRU insertion order
        this.active.delete(projectKey);
        this.active.set(projectKey, existing);
        if (packageKeyOrFilePath !== pkg.packageKey) {
          const absFile = canonicalizePath(packageKeyOrFilePath);
          if (existsSync(absFile)) {
            try {
              if (statSync(absFile).isFile()) {
                existing.syncScriptFile(absFile);
              }
            } catch {
              // ignore stat error
            }
          }
        }
        return existing;
      }
    }

    // Run TTL/RSS eviction before creating a new LanguageService, then enforce maxActiveProjects
    this.evictIfNeeded();
    while (this.active.size >= this.config.maxActiveProjects) {
      const oldestKey = this.active.keys().next().value;
      if (!oldestKey) break;
      const oldestProj = this.active.get(oldestKey);
      if (oldestProj) this.disposeProjectEntry(oldestKey, oldestProj);
    }

    const { host, ambientMacrosPath, syncScriptFile, refreshScriptFiles } =
      createStrataLanguageServiceHost({
        pkg,
        allPackages,
        virtualRegistry: this.virtualRegistry,
      });
    if (packageKeyOrFilePath !== pkg.packageKey) {
      const absFile = canonicalizePath(packageKeyOrFilePath);
      if (existsSync(absFile)) {
        try {
          if (statSync(absFile).isFile()) {
            syncScriptFile(absFile);
          }
        } catch {
          // ignore stat error
        }
      }
    }
    const languageService = ts.createLanguageService(host, ts.createDocumentRegistry());

    const created: ActiveProject = {
      key: projectKey,
      pkg,
      languageService,
      ambientMacrosPath,
      syncScriptFile,
      refreshScriptFiles,
      lastUsedAt: Date.now(),
    };
    this.active.set(projectKey, created);
    return created;
  }

  private mapVirtualLocation(
    fileName: string,
    textSpan: ts.TextSpan,
    ambientMacrosPath: string
  ): SemanticLocation | null {
    if (fileName === ambientMacrosPath) return null;
    const entry = this.virtualRegistry.getForVirtual(fileName);
    if (!entry) return null;

    const mapped = entry.doc.toOriginalSpan(textSpan.start, textSpan.start + textSpan.length);
    if (!mapped) return null;

    assertSafeOffset(entry.rawContent, mapped.start);
    const pos = positionFromLineStarts(entry.getLineStarts(), mapped.start);
    return {
      filePath: entry.doc.originalPath,
      startOffset: mapped.start,
      endOffset: mapped.end,
      line: pos.line,
      column: pos.column,
      kind: mapped.kind,
    };
  }

  /**
   * Go to Definition at an original character offset inside any supported frontend file.
   */
  getDefinitionsAtOffset(
    workspaceRoot: string,
    filePath: string,
    originalOffset: number
  ): SemanticLocation[] {
    const absFile = canonicalizePath(filePath);
    const project = this.acquireProject(workspaceRoot, absFile);
    if (!project) return [];

    const entry = this.virtualRegistry.getForOriginal(absFile);
    if (!entry) return [];

    const virtOffset = entry.doc.toVirtualOffset(originalOffset);
    if (virtOffset === null) return [];

    const defs =
      project.languageService.getDefinitionAtPosition(entry.doc.virtualPath, virtOffset) ?? [];

    const results: SemanticLocation[] = [];
    const seen = new Set<string>();
    for (const d of defs) {
      let loc = this.mapVirtualLocation(d.fileName, d.textSpan, project.ambientMacrosPath);
      if (!loc && d.fileName !== project.ambientMacrosPath) {
        // Virtual SFC files synthesize `export default {}` for `<script setup>` components;
        // map definitions landing on synthetic SFC export boilerplate back to the SFC file itself.
        const entry = this.virtualRegistry.getForVirtual(d.fileName);
        if (entry && !entry.doc.isIdentity) {
          loc = {
            filePath: entry.doc.originalPath,
            startOffset: 0,
            endOffset: 0,
            line: 1,
            column: 1,
            kind: 'script',
          };
        }
      }
      if (!loc) continue;
      const key = `${loc.filePath}:${loc.startOffset}:${loc.endOffset}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(loc);
    }
    return results;
  }

  /**
   * Find All References at an original character offset, scoped to one package or a list of candidate packages.
   */
  findReferencesAtOffset(
    workspaceRoot: string,
    filePath: string,
    originalOffset: number,
    candidatePackageKeys?: string[]
  ): SemanticReference[] {
    const absFile = canonicalizePath(filePath);
    const allPackages = this.getPackages(workspaceRoot);
    const ownerPkg = matchOwningPackage(absFile, allPackages);
    const keysToSearch = candidatePackageKeys?.length
      ? candidatePackageKeys
      : ownerPkg
        ? [ownerPkg.packageKey]
        : [];

    const entry = this.virtualRegistry.getForOriginal(absFile);
    if (!entry) return [];

    const virtOffset = entry.doc.toVirtualOffset(originalOffset);
    if (virtOffset === null) return [];

    const results: SemanticReference[] = [];
    const seen = new Set<string>();

    for (const pkgKey of keysToSearch) {
      const project = this.acquireProject(workspaceRoot, pkgKey);
      if (!project) continue;

      const refSymbols =
        project.languageService.findReferences(entry.doc.virtualPath, virtOffset) ?? [];
      for (const refSym of refSymbols) {
        for (const ref of refSym.references) {
          const loc = this.mapVirtualLocation(ref.fileName, ref.textSpan, project.ambientMacrosPath);
          if (!loc) continue;
          const key = `${loc.filePath}:${loc.startOffset}:${loc.endOffset}`;
          if (seen.has(key)) continue;
          seen.add(key);
          results.push({
            ...loc,
            isDefinition: Boolean(ref.isDefinition),
            isWriteAccess: Boolean(ref.isWriteAccess),
          });
        }
      }
    }

    return results;
  }

  /**
   * Expands component props using TypeScript's TypeChecker:
   * - Vue: `defineProps<T>()` / `withDefaults(defineProps<T>(), ...)`
   * - React: exported PascalCase function component's first parameter type
   * - Svelte: `$props<T>()` or destructured `$props()` type annotation
   */
  expandComponentProps(workspaceRoot: string, filePath: string): SemanticPropInfo[] {
    const absFile = canonicalizePath(filePath);
    const project = this.acquireProject(workspaceRoot, absFile);
    if (!project) return [];

    const entry = this.virtualRegistry.getForOriginal(absFile);
    if (!entry) return [];

    const program = project.languageService.getProgram();
    if (!program) return [];
    const sf = program.getSourceFile(entry.doc.virtualPath);
    if (!sf) return [];

    const checker = program.getTypeChecker();
    const ext = extname(absFile).toLowerCase();

    const formatReadableType = (type: ts.Type): string => {
      if (type.isUnion() && type.types.length <= 12) {
        const allLiteralOrPrimitive = type.types.every(
          (t) =>
            (t.flags &
              (ts.TypeFlags.StringLiteral |
                ts.TypeFlags.NumberLiteral |
                ts.TypeFlags.BooleanLiteral |
                ts.TypeFlags.Undefined |
                ts.TypeFlags.Null)) !==
            0
        );
        if (allLiteralOrPrimitive) {
          return type.types
            .map((t) => checker.typeToString(t, sf, ts.TypeFormatFlags.NoTruncation))
            .join(' | ');
        }
      }
      return checker
        .typeToString(type, sf, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope)
        .replace(/import\([^)]+\)\./g, '');
    };

    const extractPropsFromType = (type: ts.Type): SemanticPropInfo[] => {
      if (type.isUnion()) {
        const nonNullishMembers = type.types.filter(
          (t) => (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Never)) === 0
        );
        const hasNullish = nonNullishMembers.length < type.types.length;
        if (nonNullishMembers.length >= 2) {
          const merged = new Map<
            string,
            { types: Set<string>; seenCount: number; requiredInAll: boolean }
          >();
          for (const member of nonNullishMembers) {
            const seenInMember = new Set<string>();
            for (const sym of checker.getPropertiesOfType(member)) {
              const name = sym.getName();
              if (seenInMember.has(name)) continue;
              seenInMember.add(name);
              const propType = checker.getTypeOfSymbolAtLocation(sym, sf);
              const isOptional = (sym.flags & ts.SymbolFlags.Optional) !== 0;
              const typeStr = formatReadableType(propType);
              let entry = merged.get(name);
              if (!entry) {
                entry = { types: new Set<string>(), seenCount: 0, requiredInAll: true };
                merged.set(name, entry);
              }
              entry.types.add(typeStr);
              entry.seenCount += 1;
              if (isOptional) entry.requiredInAll = false;
            }
          }
          if (merged.size > 0) {
            const dedupeTopLevelUnion = (typeStrings: Set<string>): string => {
              const parts: string[] = [];
              const seen = new Set<string>();
              for (const raw of typeStrings) {
                let depth = 0;
                let start = 0;
                const pushPart = (seg: string) => {
                  const trimmed = seg.trim();
                  if (trimmed && !seen.has(trimmed)) {
                    seen.add(trimmed);
                    parts.push(trimmed);
                  }
                };
                for (let i = 0; i < raw.length; i++) {
                  const ch = raw[i];
                  if (ch === '(' || ch === '<' || ch === '{' || ch === '[') depth++;
                  else if (ch === ')' || ch === '>' || ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
                  else if (ch === '|' && depth === 0) {
                    pushPart(raw.slice(start, i));
                    start = i + 1;
                  }
                }
                pushPart(raw.slice(start));
              }
              return parts.join(' | ');
            };

            const props: SemanticPropInfo[] = [];
            for (const [name, entry] of merged) {
              props.push({
                name,
                type: dedupeTopLevelUnion(entry.types),
                required:
                  !hasNullish &&
                  entry.seenCount === nonNullishMembers.length &&
                  entry.requiredInAll,
              });
            }
            return props;
          }
        }
      }

      const props: SemanticPropInfo[] = [];
      for (const sym of checker.getPropertiesOfType(type)) {
        const propType = checker.getTypeOfSymbolAtLocation(sym, sf);
        const isOptional = (sym.flags & ts.SymbolFlags.Optional) !== 0;
        props.push({
          name: sym.getName(),
          type: formatReadableType(propType),
          required: !isOptional,
        });
      }
      return props;
    };

    const mapVueRuntimeType = (expr: ts.Expression): string => {
      if (
        (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) &&
        ts.isTypeReferenceNode(expr.type) &&
        ts.isIdentifier(expr.type.typeName) &&
        expr.type.typeName.text === 'PropType' &&
        expr.type.typeArguments?.length
      ) {
        return formatReadableType(checker.getTypeFromTypeNode(expr.type.typeArguments[0]!));
      }

      let cur: ts.Expression = expr;
      while (
        ts.isAsExpression(cur) ||
        ts.isSatisfiesExpression(cur) ||
        ts.isParenthesizedExpression(cur)
      ) {
        cur = cur.expression;
      }

      if (cur.kind === ts.SyntaxKind.NullKeyword) return 'any';
      if (ts.isIdentifier(cur)) {
        switch (cur.text) {
          case 'String':
            return 'string';
          case 'Number':
            return 'number';
          case 'Boolean':
            return 'boolean';
          case 'Array':
            return 'unknown[]';
          case 'Object':
            return 'Record<string, unknown>';
          case 'Function':
            return '(...args: any[]) => any';
          case 'Date':
            return 'Date';
          case 'Symbol':
            return 'symbol';
          default:
            return cur.text;
        }
      }
      if (ts.isArrayLiteralExpression(cur)) {
        const mapped = Array.from(
          new Set(cur.elements.map((el) => mapVueRuntimeType(el)).filter(Boolean))
        );
        return mapped.length > 0 ? mapped.join(' | ') : 'unknown';
      }
      return formatReadableType(checker.getTypeAtLocation(cur));
    };

    const extractVueRuntimeProps = (arg: ts.Expression): SemanticPropInfo[] => {
      const unwrapped = ts.isParenthesizedExpression(arg) ? arg.expression : arg;
      if (ts.isArrayLiteralExpression(unwrapped)) {
        const list: SemanticPropInfo[] = [];
        for (const el of unwrapped.elements) {
          if (ts.isStringLiteralLike(el) && el.text.trim()) {
            list.push({ name: el.text, type: 'any', required: false });
          }
        }
        return list;
      }
      if (!ts.isObjectLiteralExpression(unwrapped)) return [];

      const props: SemanticPropInfo[] = [];
      for (const prop of unwrapped.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName =
          ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)
            ? prop.name.text
            : null;
        if (!propName) continue;

        let init = prop.initializer;
        while (ts.isParenthesizedExpression(init)) {
          init = init.expression;
        }

        if (ts.isObjectLiteralExpression(init)) {
          let propType = 'any';
          let required = false;
          let hasExplicitType = false;
          let defaultLiteralType: string | null = null;

          for (const opt of init.properties) {
            if (!ts.isPropertyAssignment(opt)) continue;
            const optName =
              ts.isIdentifier(opt.name) || ts.isStringLiteralLike(opt.name)
                ? opt.name.text
                : null;
            if (!optName) continue;

            if (optName === 'type') {
              propType = mapVueRuntimeType(opt.initializer);
              hasExplicitType = true;
            } else if (optName === 'required') {
              required = opt.initializer.kind === ts.SyntaxKind.TrueKeyword;
            } else if (optName === 'default') {
              if (ts.isStringLiteralLike(opt.initializer)) defaultLiteralType = 'string';
              else if (ts.isNumericLiteral(opt.initializer)) defaultLiteralType = 'number';
              else if (
                opt.initializer.kind === ts.SyntaxKind.TrueKeyword ||
                opt.initializer.kind === ts.SyntaxKind.FalseKeyword
              ) {
                defaultLiteralType = 'boolean';
              }
            }
          }

          if (!hasExplicitType && defaultLiteralType) {
            propType = defaultLiteralType;
          }
          props.push({ name: propName, type: propType, required });
        } else {
          props.push({
            name: propName,
            type: mapVueRuntimeType(init),
            required: false,
          });
        }
      }
      return props;
    };

    let propsType: ts.Type | undefined;
    let runtimeVueProps: SemanticPropInfo[] | null = null;

    if (ext === '.vue') {
      const visit = (node: ts.Node) => {
        if (propsType || runtimeVueProps) return;
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          if (node.expression.text === 'defineProps') {
            const firstTypeArg = node.typeArguments?.[0];
            if (firstTypeArg) {
              propsType = checker.getTypeFromTypeNode(firstTypeArg);
              return;
            }
            if (node.arguments.length > 0) {
              const parsed = extractVueRuntimeProps(node.arguments[0]!);
              if (parsed.length > 0) {
                runtimeVueProps = parsed;
                return;
              }
            }
            propsType = checker.getTypeAtLocation(node);
            return;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    } else if (ext === '.tsx' || ext === '.jsx') {
      const resolveReactWrapperPropsType = (expr: ts.Expression): ts.Type | undefined => {
        if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
          if (expr.parameters.length > 0) {
            const firstParam = expr.parameters[0]!;
            return firstParam.type
              ? checker.getTypeFromTypeNode(firstParam.type)
              : checker.getTypeAtLocation(firstParam);
          }
          return undefined;
        }
        if (ts.isCallExpression(expr)) {
          const calleeName = ts.isIdentifier(expr.expression)
            ? expr.expression.text
            : ts.isPropertyAccessExpression(expr.expression)
              ? expr.expression.name.text
              : '';
          if (calleeName === 'forwardRef') {
            if (expr.typeArguments && expr.typeArguments.length >= 2) {
              return checker.getTypeFromTypeNode(expr.typeArguments[1]!);
            }
            if (expr.arguments.length > 0) {
              return resolveReactWrapperPropsType(expr.arguments[0]!);
            }
          } else if (calleeName === 'memo') {
            if (expr.typeArguments && expr.typeArguments.length >= 1) {
              return checker.getTypeFromTypeNode(expr.typeArguments[0]!);
            }
            if (expr.arguments.length > 0) {
              return resolveReactWrapperPropsType(expr.arguments[0]!);
            }
          }
        }
        return undefined;
      };

      for (const stmt of sf.statements) {
        if (propsType) break;
        if (
          ts.isFunctionDeclaration(stmt) &&
          stmt.name &&
          /^[A-Z]/.test(stmt.name.text) &&
          stmt.parameters.length > 0
        ) {
          const firstParam = stmt.parameters[0]!;
          propsType = firstParam.type
            ? checker.getTypeFromTypeNode(firstParam.type)
            : checker.getTypeAtLocation(firstParam);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (
              ts.isIdentifier(decl.name) &&
              /^[A-Z]/.test(decl.name.text) &&
              decl.initializer
            ) {
              propsType = resolveReactWrapperPropsType(decl.initializer);
              if (propsType) break;
            }
          }
        } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
          propsType = resolveReactWrapperPropsType(stmt.expression);
        }
      }
    } else if (ext === '.svelte') {
      const visit = (node: ts.Node) => {
        if (propsType) return;
        if (
          ts.isVariableDeclaration(node) &&
          node.initializer &&
          ts.isCallExpression(node.initializer) &&
          ts.isIdentifier(node.initializer.expression) &&
          node.initializer.expression.text === '$props'
        ) {
          if (node.type) {
            propsType = checker.getTypeFromTypeNode(node.type);
            return;
          }
          const firstTypeArg = node.initializer.typeArguments?.[0];
          if (firstTypeArg) {
            propsType = checker.getTypeFromTypeNode(firstTypeArg);
            return;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    if (runtimeVueProps) return runtimeVueProps;
    if (!propsType) return [];
    return extractPropsFromType(propsType);
  }

  /**
   * Expands Vue `defineEmits<T>()` event names using TypeScript's TypeChecker,
   * supporting imported interfaces and type aliases.
   */
  expandComponentEmits(workspaceRoot: string, filePath: string): string[] {
    const absFile = canonicalizePath(filePath);
    if (extname(absFile).toLowerCase() !== '.vue') return [];

    const project = this.acquireProject(workspaceRoot, absFile);
    if (!project) return [];
    const entry = this.virtualRegistry.getForOriginal(absFile);
    if (!entry) return [];
    const program = project.languageService.getProgram();
    if (!program) return [];
    const sf = program.getSourceFile(entry.doc.virtualPath);
    if (!sf) return [];

    const checker = program.getTypeChecker();
    const emits = new Set<string>();

    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'defineEmits' &&
        node.typeArguments?.length
      ) {
        const emitsType = checker.getTypeFromTypeNode(node.typeArguments[0]!);
        for (const prop of checker.getPropertiesOfType(emitsType)) {
          emits.add(prop.getName());
        }
        for (const sig of emitsType.getCallSignatures()) {
          const firstParam = sig.getParameters()[0];
          if (firstParam) {
            const paramType = checker.getTypeOfSymbolAtLocation(firstParam, sf);
            if (paramType.isStringLiteral()) {
              emits.add(paramType.value);
            } else if (paramType.isUnion()) {
              for (const t of paramType.types) {
                if (t.isStringLiteral()) emits.add(t.value);
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return [...emits];
  }

  /**
   * Returns the TypeScript type string at an original character offset.
   */
  getTypeAtOffset(workspaceRoot: string, filePath: string, originalOffset: number): string | null {
    const absFile = canonicalizePath(filePath);
    const project = this.acquireProject(workspaceRoot, absFile);
    if (!project) return null;

    const entry = this.virtualRegistry.getForOriginal(absFile);
    if (!entry) return null;

    const virtOffset = entry.doc.toVirtualOffset(originalOffset);
    if (virtOffset === null) return null;

    const quickInfo = project.languageService.getQuickInfoAtPosition(entry.doc.virtualPath, virtOffset);
    if (!quickInfo?.displayParts?.length) return null;
    return ts.displayPartsToString(quickInfo.displayParts);
  }

  invalidateFile(filePath: string): void {
    const abs = canonicalizePath(stripVirtualTsxSuffix(filePath));
    this.virtualRegistry.invalidate(abs);

    if (isManifestOrConfigFile(abs)) {
      const dir = dirname(abs);
      for (const cachedRoot of [...this.packageCache.keys()]) {
        if (isPathWithinPrefix(abs, cachedRoot) || isPathWithinPrefix(cachedRoot, dir)) {
          this.invalidateWorkspace(cachedRoot);
        }
      }
      for (const [key, proj] of [...this.active.entries()]) {
        const wsRoot = key.split('\0')[0]!;
        if (
          isPathWithinPrefix(abs, wsRoot) ||
          isPathWithinPrefix(abs, proj.pkg.rootPath) ||
          isPathWithinPrefix(proj.pkg.rootPath, dir)
        ) {
          this.disposeProjectEntry(key, proj);
        }
      }
      return;
    }

    for (const proj of this.active.values()) {
      if (isPathWithinPrefix(abs, proj.pkg.rootPath)) {
        proj.syncScriptFile(abs);
      }
    }
  }

  invalidateWorkspace(workspaceRoot: string): void {
    const abs = canonicalizePath(workspaceRoot);
    this.packageCache.delete(abs);
    for (const [key, proj] of [...this.active.entries()]) {
      const wsRoot = key.split('\0')[0]!;
      if (wsRoot === abs || isPathWithinPrefix(proj.pkg.rootPath, abs)) {
        this.disposeProjectEntry(key, proj);
      }
    }
    this.virtualRegistry.evictPrefix(abs);
  }

  disposeAll(): void {
    for (const proj of this.active.values()) {
      proj.languageService.dispose();
    }
    this.active.clear();
    this.virtualRegistry.clear();
    this.packageCache.clear();
  }
}

export const defaultSemanticPool = new SemanticProjectPool();
