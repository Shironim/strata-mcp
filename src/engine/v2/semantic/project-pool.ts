import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { getDefaultPluginRegistry } from '../../../contracts/plugin-registry';
import { type EnrichedComponentContract } from '../../../contracts/plugin-types';
import { assertSafeOffset, positionFromLineStarts } from '../../../utils/source-position';
import { canonicalizePath, isPathWithinPrefix } from '../../path-resolver';
import { isWorkspaceConfigFile } from '../../workspace-policy';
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
  checkedAt: number;
}

const MAX_PACKAGE_CACHE_ENTRIES = 24;
const PACKAGE_CACHE_STAT_TTL_MS = 0;

const DEFAULT_POOL_CONFIG: SemanticPoolConfig = {
  maxActiveProjects: 3,
  maxMemoryMb: 512,
  idleTtlMs: 10 * 60 * 1000,
};

const FRAMEWORK_CONFIG_FILENAMES = [
  'nuxt.config.ts',
  'nuxt.config.js',
  'nuxt.config.mjs',
  'next.config.ts',
  'next.config.js',
  'next.config.mjs',
  'astro.config.ts',
  'astro.config.js',
  'astro.config.mjs',
  'svelte.config.ts',
  'svelte.config.js',
  'svelte.config.mjs',
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mts',
  'vite.config.mjs',
] as const;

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
    ...FRAMEWORK_CONFIG_FILENAMES,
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
    for (const cfg of FRAMEWORK_CONFIG_FILENAMES) {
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
    const now = Date.now();
    const cached = this.packageCache.get(abs);
    if (cached) {
      if (now - cached.checkedAt < PACKAGE_CACHE_STAT_TTL_MS) {
        // Refresh LRU order
        this.packageCache.delete(abs);
        this.packageCache.set(abs, cached);
        return cached.packages;
      }
      const currentFp = computeManifestFingerprint(cached.trackedFiles);
      if (currentFp === cached.fingerprint) {
        cached.checkedAt = now;
        this.packageCache.delete(abs);
        this.packageCache.set(abs, cached);
        return cached.packages;
      }
      this.packageCache.delete(abs);
    }

    const packages = discoverWorkspacePackages(abs);
    const trackedFiles = collectManifestTrackedFiles(abs, packages);
    const fingerprint = computeManifestFingerprint(trackedFiles);
    while (this.packageCache.size >= MAX_PACKAGE_CACHE_ENTRIES) {
      const oldest = this.packageCache.keys().next().value;
      if (!oldest) break;
      this.packageCache.delete(oldest);
    }
    this.packageCache.set(abs, { packages, trackedFiles, fingerprint, checkedAt: now });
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

    // 2. LRU eviction when exceeding maxActiveProjects
    while (this.active.size > this.config.maxActiveProjects) {
      const oldestKey = this.active.keys().next().value;
      if (!oldestKey) break;
      const oldestProj = this.active.get(oldestKey);
      if (oldestProj) this.disposeProjectEntry(oldestKey, oldestProj);
    }

    // 3. Memory soft-cap: evict at most 1 LRU entry per cycle so Bun/V8 GC can reclaim
    // disposed LanguageService heaps without thrashing the pool down to 1 project.
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    if (rssMb > this.config.maxMemoryMb && this.active.size > 1) {
      const oldestKey = this.active.keys().next().value;
      const oldestProj = oldestKey ? this.active.get(oldestKey) : undefined;
      if (oldestKey && oldestProj) {
        this.disposeProjectEntry(oldestKey, oldestProj);
      }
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

    let entry = this.virtualRegistry.getForOriginal(absFile);
    const results: SemanticReference[] = [];
    const seen = new Set<string>();

    for (const pkgKey of keysToSearch) {
      const project = this.acquireProject(workspaceRoot, pkgKey);
      if (!project) continue;
      if (!entry) {
        entry = this.virtualRegistry.getForOriginal(absFile);
        if (!entry) continue;
      }
      const virtOffset = entry.doc.toVirtualOffset(originalOffset);
      if (virtOffset === null) return [];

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
   * Delegates TypeScript TypeChecker enrichment of component contracts (props, emits, slots)
   * to the owning `FrameworkPlugin.enrichContractWithTypes()` hook.
   */
  enrichComponentContract(workspaceRoot: string, filePath: string): EnrichedComponentContract | null {
    const absFile = canonicalizePath(filePath);
    const plugin = getDefaultPluginRegistry().resolveForFile(absFile);
    if (!plugin?.enrichContractWithTypes) return null;

    const project = this.acquireProject(workspaceRoot, absFile);
    if (!project) return null;

    const entry = this.virtualRegistry.getForOriginal(absFile);
    if (!entry) return null;

    const program = project.languageService.getProgram();
    if (!program) return null;
    const sf = program.getSourceFile(entry.doc.virtualPath);
    if (!sf) return null;

    const checker = program.getTypeChecker();
    const baseFacts = plugin.extractTier1Facts(entry.doc, entry.rawContent);
    return plugin.enrichContractWithTypes(entry.doc, checker, sf, baseFacts);
  }

  /**
   * Expands component props using TypeScript's TypeChecker via `FrameworkPlugin.enrichContractWithTypes()`.
   */
  expandComponentProps(workspaceRoot: string, filePath: string): SemanticPropInfo[] {
    const contract = this.enrichComponentContract(workspaceRoot, filePath);
    if (!contract) return [];
    return contract.props.map(({ name, type, required }) => ({ name, type, required }));
  }

  /**
   * Expands component emit event names using TypeScript's TypeChecker via `FrameworkPlugin.enrichContractWithTypes()`.
   */
  expandComponentEmits(workspaceRoot: string, filePath: string): string[] {
    const contract = this.enrichComponentContract(workspaceRoot, filePath);
    if (!contract) return [];
    return contract.emits.map((e) => e.name);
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

    if (isWorkspaceConfigFile(abs)) {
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
