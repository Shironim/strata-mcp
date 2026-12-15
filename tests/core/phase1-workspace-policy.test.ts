import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPathWithinPrefix } from '../../src/engine/path-resolver';
import { collectPackageSourceFiles } from '../../src/engine/v2/semantic/language-host';
import { SemanticProjectPool } from '../../src/engine/v2/semantic/project-pool';
import { VirtualFileRegistry } from '../../src/engine/v2/semantic/virtual-registry';
import { resolveMonorepoScope } from '../../src/engine/workspace-packages';

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 1: workspace policy & path safety', () => {
  it('VirtualFileRegistry.evictPrefix evicts exact package prefix without touching sibling prefix', () => {
    const root = makeTempDir('strata-evict-');
    const pkgDir = join(root, 'pkg');
    const siblingDir = join(root, 'pkg-2');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });

    const pkgFile = join(pkgDir, 'App.vue');
    const siblingFile = join(siblingDir, 'Other.vue');
    writeFileSync(pkgFile, '<template><div /></template>\n');
    writeFileSync(siblingFile, '<template><span /></template>\n');

    const registry = new VirtualFileRegistry();
    expect(registry.getForOriginal(pkgFile)).not.toBeNull();
    expect(registry.getForOriginal(siblingFile)).not.toBeNull();

    registry.evictPrefix(pkgDir);

    const byOriginal = (registry as unknown as { byOriginal: Map<string, unknown> }).byOriginal;
    expect(byOriginal.size).toBe(1);
    expect([...byOriginal.keys()][0]).toContain('pkg-2');

    // Cross-platform boundary check: sibling prefix with backslash or POSIX separator must not match
    expect(isPathWithinPrefix('C:\\repo\\pkg\\a.vue', 'C:\\repo\\pkg')).toBe(true);
    expect(isPathWithinPrefix('C:\\repo\\pkg-2\\a.vue', 'C:\\repo\\pkg')).toBe(false);
  });

  it('SemanticProjectPool.invalidateFile disposes active projects on next.config.ts and svelte.config.js changes', () => {
    for (const cfgName of ['next.config.ts', 'svelte.config.js']) {
      const root = makeTempDir('strata-pool-cfg-');
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'cfg-test' }));
      writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' } }));
      writeFileSync(join(root, cfgName), 'export default {};\n');
      const entryFile = join(root, 'src', 'index.ts');
      writeFileSync(entryFile, 'export const answer: number = 42;\n');

      const pool = new SemanticProjectPool();
      const typeStr = pool.getTypeAtOffset(root, entryFile, 'export const '.length);
      expect(typeStr).toBeTruthy();

      const activeMap = (pool as unknown as { active: Map<string, unknown> }).active;
      expect(activeMap.size).toBe(1);

      pool.invalidateFile(join(root, cfgName));
      expect(activeMap.size).toBe(0);
      pool.disposeAll();
    }
  });

  it('collectPackageSourceFiles respects IGNORED_DIRS and .gitignore while keeping .nuxt/*.d.ts', () => {
    const root = makeTempDir('strata-lang-host-');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    mkdirSync(join(root, 'generated'), { recursive: true });
    mkdirSync(join(root, '.nuxt'), { recursive: true });

    writeFileSync(join(root, '.gitignore'), 'generated/\n.nuxt/\n');
    writeFileSync(join(root, 'src', 'main.ts'), 'export const ok = true;\n');
    writeFileSync(join(root, 'tests', 'main.test.ts'), 'export const testOnly = true;\n');
    writeFileSync(join(root, 'generated', 'schema.ts'), 'export const gen = true;\n');
    writeFileSync(join(root, '.nuxt', 'imports.d.ts'), 'export {};\n');

    const files = collectPackageSourceFiles(root);
    const normalized = files.map((f) => f.replace(/\\/g, '/'));
    expect(normalized.some((f) => f.endsWith('/src/main.ts'))).toBe(true);
    expect(normalized.some((f) => f.endsWith('/.nuxt/imports.d.ts'))).toBe(true);
    expect(normalized.some((f) => f.endsWith('/tests/main.test.ts'))).toBe(false);
    expect(normalized.some((f) => f.endsWith('/generated/schema.ts'))).toBe(false);
  });

  it('resolveMonorepoScope refuses symlink escapes outside STRATA_ALLOWED_ROOT', () => {
    const base = makeTempDir('strata-symlink-scope-');
    const outside = join(base, 'outside');
    const allowed = join(base, 'allowed');
    mkdirSync(join(outside, 'apps', 'web'), { recursive: true });
    mkdirSync(allowed, { recursive: true });

    writeFileSync(join(outside, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n');
    writeFileSync(join(outside, 'apps', 'web', 'package.json'), JSON.stringify({ name: '@repo/web' }));

    const linkRoot = join(allowed, 'linked-mono');
    symlinkSync(outside, linkRoot, 'dir');

    const requestedPkg = join(linkRoot, 'apps', 'web');
    const scope = resolveMonorepoScope(requestedPkg, allowed);
    expect(scope.workspaceRoot).toBe(requestedPkg);
    expect(scope.impliedPackageKey).toBeUndefined();
  });
});
