import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import ts from 'typescript';
import { getDefaultPluginRegistry, matchesSupportedExtension } from '../../../contracts/plugin-registry';
import { canonicalizePath, isPathWithinPrefix } from '../../path-resolver';
import { isIgnoredDirName, loadWorkspaceIgnoreMatcher } from '../../workspace-policy';
import {
  resolvePackageAliasImport,
  resolveRelativeModuleFile,
  resolveWorkspacePackageImport,
  type WorkspacePackageInfo,
} from '../workspace-packages';
import {
  isVirtualTsxPath,
  stripVirtualTsxSuffix,
  type VirtualFileRegistry,
} from './virtual-registry';

const AMBIENT_MACROS_FILENAME = '__strata_framework_macros__.d.ts';
const AMBIENT_MACROS_CONTENT = `
declare function defineProps<T = Record<string, any>>(): T;
declare function defineProps<T extends Record<string, any>>(props: T): T;
declare function withDefaults<T, D extends Partial<T>>(props: T, defaults: D): T;
declare function defineEmits<T = (...args: any[]) => void>(): T;
declare function defineModel<T = any>(name?: string, options?: Record<string, any>): { value: T };
declare function defineSlots<T = Record<string, any>>(): T;
declare function defineExpose<T = Record<string, any>>(exposed?: T): void;
declare function definePageMeta(meta: Record<string, any>): void;
declare function defineNuxtConfig(config: Record<string, any>): Record<string, any>;
declare function $props<T = Record<string, any>>(): T;
declare function $state<T>(initial: T): T;
declare function $derived<T>(value: T): T;
declare function $effect(fn: () => void | (() => void)): void;
declare namespace JSX {
  interface IntrinsicElements {
    [elemName: string]: any;
  }
}
`;

const SFC_EXTENSIONS = new Set(['.vue', '.svelte', '.astro']);

export function collectPackageSourceFiles(packageRoot: string, maxFiles = 4000): string[] {
  const supported = getDefaultPluginRegistry().supportedExtensions();
  const out: string[] = [];
  const ignoreMatcher = loadWorkspaceIgnoreMatcher(packageRoot);
  const visitedDirs = new Set<string>();

  const walk = (dir: string) => {
    if (out.length >= maxFiles) return;
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      const isDotNuxt = entry === '.nuxt';
      // Allow .nuxt/*.d.ts for Nuxt auto-imports & global components, even when .nuxt is in IGNORED_DIRS or .gitignore.
      if (!isDotNuxt) {
        if (isIgnoredDirName(entry) || entry.startsWith('.')) continue;
      }

      const full = join(dir, entry);
      const relPosix = relative(packageRoot, full).replace(/\\/g, '/');
      if (relPosix && !relPosix.startsWith('.nuxt/') && relPosix !== '.nuxt') {
        if (ignoreMatcher.ignores(relPosix)) continue;
      }

      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!relPosix.startsWith('.nuxt/') && relPosix !== '.nuxt' && ignoreMatcher.ignores(`${relPosix}/`)) {
          continue;
        }
        walk(full);
      } else if (st.isFile()) {
        if (matchesSupportedExtension(entry, supported) || entry.endsWith('.d.ts')) {
          out.push(canonicalizePath(full));
        }
      }
    }
  };

  walk(packageRoot);
  return out;
}

function loadCompilerOptions(pkg: WorkspacePackageInfo): {
  options: ts.CompilerOptions;
  configRootFiles: string[];
} {
  const baseOverrides: ts.CompilerOptions = {
    noEmit: true,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    allowJs: true,
    allowNonTsExtensions: true,
    resolveJsonModule: true,
    jsx: ts.JsxEmit.Preserve,
  };

  if (pkg.tsconfigPath && existsSync(pkg.tsconfigPath)) {
    const readRes = ts.readConfigFile(pkg.tsconfigPath, ts.sys.readFile);
    if (!readRes.error && readRes.config) {
      const parsed = ts.parseJsonConfigFileContent(
        readRes.config,
        ts.sys,
        dirname(pkg.tsconfigPath),
        baseOverrides,
        pkg.tsconfigPath
      );
      return {
        options: {
          ...parsed.options,
          ...baseOverrides,
          // Keep user's moduleResolution if set, otherwise Bundler
          moduleResolution: parsed.options.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
          target: parsed.options.target ?? ts.ScriptTarget.ESNext,
          module: parsed.options.module ?? ts.ModuleKind.ESNext,
          strictNullChecks: parsed.options.strictNullChecks ?? parsed.options.strict ?? true,
        },
        configRootFiles: parsed.fileNames.map((f) => canonicalizePath(f)),
      };
    }
  }

  // Synthetic compilerOptions fallback for pure-JS / config-less legacy packages
  return {
    options: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      checkJs: false,
      strictNullChecks: true,
      ...baseOverrides,
    },
    configRootFiles: [],
  };
}

export interface CreateLanguageHostParams {
  pkg: WorkspacePackageInfo;
  allPackages: readonly WorkspacePackageInfo[];
  virtualRegistry: VirtualFileRegistry;
}

export function hasHoistedNodeModule(startDir: string, moduleName: string): boolean {
  let cur = startDir;
  while (true) {
    if (existsSync(join(cur, 'node_modules', moduleName))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

export function createStrataLanguageServiceHost(params: CreateLanguageHostParams): {
  host: ts.LanguageServiceHost;
  compilerOptions: ts.CompilerOptions;
  ambientMacrosPath: string;
  syncScriptFile: (filePath: string) => boolean;
  refreshScriptFiles: () => void;
} {
  const { pkg, allPackages, virtualRegistry } = params;
  const { options: compilerOptions, configRootFiles } = loadCompilerOptions(pkg);
  const configRootFilesSet = new Set(configRootFiles);
  const ambientMacrosPath = join(pkg.rootPath, AMBIENT_MACROS_FILENAME);

  const hasVueRuntimeTypes =
    hasHoistedNodeModule(pkg.rootPath, '@vue/runtime-core') ||
    Boolean(
      ts.resolveModuleName(
        '@vue/runtime-core',
        join(pkg.rootPath, '__strata_probe__.ts'),
        compilerOptions,
        ts.sys
      ).resolvedModule
    );

  // Build initial root script file names, projecting SFCs to their virtualPath
  const rawFiles = new Set<string>(configRootFiles);
  for (const discovered of collectPackageSourceFiles(pkg.rootPath)) {
    rawFiles.add(discovered);
  }

  const rootScriptNames = new Set<string>();
  if (!hasVueRuntimeTypes) {
    rootScriptNames.add(ambientMacrosPath);
  }

  for (const file of rawFiles) {
    if (file.endsWith('.d.ts')) {
      rootScriptNames.add(file);
      continue;
    }
    const ext = extname(file).toLowerCase();
    if (SFC_EXTENSIONS.has(ext)) {
      const projected = virtualRegistry.getForOriginal(file);
      if (projected) rootScriptNames.add(projected.doc.virtualPath);
    } else {
      rootScriptNames.add(file);
    }
  }

  const supportedExts = getDefaultPluginRegistry().supportedExtensions();

  const syncScriptFile = (filePath: string): boolean => {
    const abs = canonicalizePath(stripVirtualTsxSuffix(filePath));
    const ext = extname(abs).toLowerCase();
    const isSfc = SFC_EXTENSIONS.has(ext);
    const virtualName = isSfc ? `${abs}.__strata__.tsx` : null;

    if (!existsSync(abs)) {
      let removed = rootScriptNames.delete(abs);
      if (virtualName && rootScriptNames.delete(virtualName)) {
        removed = true;
      }
      return removed;
    }

    if (
      !isPathWithinPrefix(abs, pkg.rootPath) &&
      !configRootFilesSet.has(abs) &&
      !rootScriptNames.has(abs) &&
      !(virtualName && rootScriptNames.has(virtualName))
    ) {
      return false;
    }

    if (abs.endsWith('.d.ts')) {
      const had = rootScriptNames.has(abs);
      rootScriptNames.add(abs);
      return !had;
    }

    if (isSfc) {
      const projected = virtualRegistry.getForOriginal(abs);
      if (!projected) return false;
      const had = rootScriptNames.has(projected.doc.virtualPath);
      rootScriptNames.add(projected.doc.virtualPath);
      return !had;
    }

    if (matchesSupportedExtension(abs, supportedExts)) {
      const had = rootScriptNames.has(abs);
      rootScriptNames.add(abs);
      return !had;
    }

    return false;
  };

  const refreshScriptFiles = (): void => {
    for (const name of [...rootScriptNames]) {
      if (name === ambientMacrosPath) continue;
      const orig = stripVirtualTsxSuffix(name);
      if (!existsSync(orig)) {
        rootScriptNames.delete(name);
      }
    }

    for (const file of configRootFiles) {
      if (!existsSync(file)) continue;
      if (file.endsWith('.d.ts') || !SFC_EXTENSIONS.has(extname(file).toLowerCase())) {
        rootScriptNames.add(file);
      }
    }

    for (const discovered of collectPackageSourceFiles(pkg.rootPath)) {
      if (discovered.endsWith('.d.ts')) {
        rootScriptNames.add(discovered);
      } else if (!SFC_EXTENSIONS.has(extname(discovered).toLowerCase())) {
        rootScriptNames.add(discovered);
      }
    }
  };

  const moduleResolutionHost: ts.ModuleResolutionHost = {
    fileExists: (fileName) => {
      if (fileName === ambientMacrosPath) return true;
      if (isVirtualTsxPath(fileName)) return existsSync(stripVirtualTsxSuffix(fileName));
      return ts.sys.fileExists(fileName);
    },
    readFile: (fileName) => {
      if (fileName === ambientMacrosPath) return AMBIENT_MACROS_CONTENT;
      if (isVirtualTsxPath(fileName)) {
        return virtualRegistry.getForVirtual(fileName)?.doc.virtualCode;
      }
      return ts.sys.readFile(fileName);
    },
    directoryExists: ts.sys.directoryExists,
    getCurrentDirectory: () => pkg.rootPath,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
  };

  const toResolvedModule = (targetFile: string): ts.ResolvedModuleFull => {
    const ext = extname(targetFile).toLowerCase();
    if (SFC_EXTENSIONS.has(ext)) {
      const projected = virtualRegistry.getForOriginal(targetFile);
      if (projected) {
        return {
          resolvedFileName: projected.doc.virtualPath,
          extension: ts.Extension.Tsx,
          isExternalLibraryImport: false,
        };
      }
    }
    const tsExt =
      ext === '.tsx'
        ? ts.Extension.Tsx
        : ext === '.jsx'
          ? ts.Extension.Jsx
          : ext === '.js' || ext === '.mjs' || ext === '.cjs'
            ? ts.Extension.Js
            : targetFile.endsWith('.d.ts')
              ? ts.Extension.Dts
              : ts.Extension.Ts;
    return {
      resolvedFileName: targetFile,
      extension: tsExt,
      isExternalLibraryImport: targetFile.includes('node_modules'),
    };
  };

  const resolveSingleModule = (specifier: string, containingFile: string): ts.ResolvedModuleFull | undefined => {
    const realContaining = virtualRegistry.resolveOriginalPath(containingFile);

    // 1. Direct relative resolution (handles .vue/.svelte/.astro & extensionless imports)
    if (specifier.startsWith('.')) {
      const rel = resolveRelativeModuleFile(realContaining, specifier);
      if (rel) return toResolvedModule(rel);
    }

    // 2. Monorepo workspace package resolution (directly to source files, even if dist/ is unbuilt)
    const wsTarget = resolveWorkspacePackageImport(specifier, allPackages);
    if (wsTarget) return toResolvedModule(wsTarget);

    // 3. Standard TypeScript module resolution (tsconfig paths, node_modules, etc.)
    const std = ts.resolveModuleName(specifier, realContaining, compilerOptions, moduleResolutionHost);
    if (std.resolvedModule) {
      const resolved = std.resolvedModule;
      const ext = extname(resolved.resolvedFileName).toLowerCase();
      if (SFC_EXTENSIONS.has(ext)) {
        return toResolvedModule(resolved.resolvedFileName);
      }
      return resolved;
    }

    // 4. SSOT alias fallback for tsconfig paths & @/ ~/ pointing to SFC or extensionless TS/JS files
    const aliasTarget = resolvePackageAliasImport(specifier, pkg);
    if (aliasTarget) return toResolvedModule(aliasTarget);

    return undefined;
  };

  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => compilerOptions,
    getCurrentDirectory: () => pkg.rootPath,
    getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
    getScriptFileNames: () => [...rootScriptNames],
    getScriptVersion: (fileName) => {
      if (fileName === ambientMacrosPath) return '1';
      if (isVirtualTsxPath(fileName)) {
        return virtualRegistry.getForVirtual(fileName)?.doc.sourceHash ?? '0';
      }
      try {
        const st = statSync(fileName);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return '0';
      }
    },
    getScriptSnapshot: (fileName) => {
      if (fileName === ambientMacrosPath) {
        return ts.ScriptSnapshot.fromString(AMBIENT_MACROS_CONTENT);
      }
      if (isVirtualTsxPath(fileName)) {
        const entry = virtualRegistry.getForVirtual(fileName);
        return entry ? ts.ScriptSnapshot.fromString(entry.doc.virtualCode) : undefined;
      }
      if (!existsSync(fileName)) return undefined;
      try {
        return ts.ScriptSnapshot.fromString(readFileSync(fileName, 'utf8'));
      } catch {
        return undefined;
      }
    },
    fileExists: moduleResolutionHost.fileExists,
    readFile: moduleResolutionHost.readFile,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
    resolveModuleNameLiterals: (moduleLiterals, containingFile) => {
      return moduleLiterals.map((lit) => ({
        resolvedModule: resolveSingleModule(lit.text, containingFile),
      }));
    },
  };

  return { host, compilerOptions, ambientMacrosPath, syncScriptFile, refreshScriptFiles };
}
