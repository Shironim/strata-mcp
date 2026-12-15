import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasHoistedNodeModule } from '../../src/engine/v2/semantic/language-host';
import { SemanticProjectPool } from '../../src/engine/v2/semantic/project-pool';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Langkah 2 semantic pool & plugin contract regressions', () => {
  test('hasHoistedNodeModule detects @vue/runtime-core hoisted at monorepo root', () => {
    const root = createTempDir('strata-hoist-');
    const pkgDir = join(root, 'apps', 'web');
    const hoistedDir = join(root, 'node_modules', '@vue', 'runtime-core');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(hoistedDir, { recursive: true });

    expect(hasHoistedNodeModule(pkgDir, '@vue/runtime-core')).toBe(true);
    expect(hasHoistedNodeModule(pkgDir, '@nonexistent/pkg')).toBe(false);
  });

  test('SemanticProjectPool does not thrash all active projects down to 1 when RSS exceeds maxMemoryMb', () => {
    const root = createTempDir('strata-pool-evict-');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }),
      'utf8'
    );
    for (const name of ['a', 'b', 'c']) {
      const pDir = join(root, 'packages', name);
      mkdirSync(join(pDir, 'src'), { recursive: true });
      writeFileSync(join(pDir, 'package.json'), JSON.stringify({ name: `pkg-${name}` }), 'utf8');
      writeFileSync(join(pDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }), 'utf8');
      writeFileSync(join(pDir, 'src', 'index.ts'), `export const ${name} = 1;\n`, 'utf8');
    }

    const pool = new SemanticProjectPool({
      maxActiveProjects: 4,
      maxMemoryMb: 1, // Guaranteed below current process RSS
      idleTtlMs: 60_000,
    });

    try {
      pool.acquireProject(root, 'packages/a');
      pool.acquireProject(root, 'packages/b');
      pool.acquireProject(root, 'packages/c');
      // With at most 1 LRU eviction per acquire cycle, acquiring 3 projects keeps 2 active (a was evicted, b & c remain),
      // rather than thrashing down to 1.
      expect(pool.getActiveProjectCount()).toBe(2);
    } finally {
      pool.disposeAll();
    }
  });
});
