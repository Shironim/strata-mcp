import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import ignore, { type Ignore } from 'ignore';

/**
 * Canonical set of directory names ignored during workspace indexing, watching,
 * and semantic project file collection.
 */
export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  // Version Control & IDEs
  '.git',
  '.svn',
  '.hg',
  '.idea',
  '.vscode',
  '.fleet',

  // Package Managers & Dependencies
  'node_modules',
  'vendor',
  '.bundle',
  'deps',

  // Frontend Virtual & Output
  'dist',
  'build',
  '.output',
  '.nuxt',
  '.next',
  '.astro',
  '.svelte-kit',
  'out',
  '.open-next',

  // Backend & Fullstack Hybrid Artifacts
  'storage',
  'public',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '_build',
  'bin',
  'pkg',

  // Cache, Bundlers & Test Tooling
  'coverage',
  '.nyc_output',
  '.bun',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'playwright-report',
  'test-results',
  '.playwright',
  'storybook-static',

  // AI Agent Harnesses & Indexer Caches
  '.agents',
  '.gemini',
  '.claude',
  '.codex',
  '.codex-evidence',
  '.codegraph',
  '.opencode',
  'opencode',
  '.strata',
  '.toolbench',
  '.vue-ast',

  // Documentation & Non-Code Folders
  'docs',
  'doc',
  'documentation',

  // Tooling, Scripts & Harness
  'scripts',

  // Test Suites, Fixtures & Mocks (Non-domain test code)
  'tests',
  'test',
  '__tests__',
  'spec',
  'specs',
  'e2e',
  'cypress',
  'fixtures',
  'mocks',

  // Logs & Runtime Artifacts
  'logs',
  'tmp',
  'temp',
  'artifacts',
  'benchmarks',
  'benchmark',
]);

export const INDEX_CONFIG_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'jsconfig.json',
  '.gitignore',
  '.strataignore',
  'nuxt.config.mjs',
  'next.config.mjs',
  'astro.config.mjs',
]);

const CRITICAL_CONFIG_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  '.gitignore',
  '.strataignore',
  'septum.yaml',
  '.septum.yaml',
  'go.mod',
  'cargo.toml',
  'composer.json',
]);

/**
 * Returns true if the directory name is in the canonical ignored-directory set.
 */
export function isIgnoredDirName(dirName: string): boolean {
  return IGNORED_DIRS.has(dirName) || IGNORED_DIRS.has(dirName.toLowerCase());
}

/**
 * Returns true if the file is a workspace/package configuration file affecting
 * manifests, path aliases, ignore rules, or framework setup.
 */
export function isWorkspaceConfigFile(fileName: string): boolean {
  const base = basename(fileName);
  if (INDEX_CONFIG_FILES.has(base)) return true;
  if (/^(tsconfig|jsconfig)(\..+)?\.json$/i.test(base)) return true;
  if (/^(nuxt|next|astro|svelte|vite)\.config\.(ts|js|mjs|cjs|mts)$/i.test(base)) return true;
  return false;
}

/**
 * Returns true if a workspace-relative path points to a critical manifest,
 * lockfile, ignore file, or framework/toolchain config that invalidates incremental caches.
 */
export function isCriticalConfigPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').toLowerCase();
  const base = basename(normalized);
  if (CRITICAL_CONFIG_FILES.has(base)) return true;
  if (/^tsconfig(?:\.[^/]+)?\.json$/.test(base)) return true;
  if (/^jsconfig(?:\.[^/]+)?\.json$/.test(base)) return true;
  if (/^(?:nuxt|vite|next|svelte|astro|strata|septum)\.config\.[^/]+$/.test(base)) return true;
  return false;
}

/**
 * Loads `.gitignore` and `.strataignore` patterns from a workspace or package root.
 */
export function loadWorkspaceIgnoreMatcher(absRoot: string): Ignore {
  const matcher = ignore();
  for (const file of ['.gitignore', '.strataignore']) {
    try {
      const content = readFileSync(join(absRoot, file), 'utf8');
      matcher.add(content.split('\n').filter((line) => line.trim() && !line.startsWith('#')));
    } catch {
      // Ignore missing or unreadable ignore files.
    }
  }
  return matcher;
}
