import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncWorkspaceV3 } from '../../src/engine/v2/fast-sync';
import { defaultWarmDbPool } from '../../src/engine/v2/schema-v3';

const createdRoots: string[] = [];

function createGitRepoFixture() {
  const root = mkdtempSync(join(tmpdir(), 'strata-git-delta-'));
  createdRoots.push(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'delta-app', version: '1.0.0' }));
  writeFileSync(join(root, 'src', 'a.ts'), 'export function alpha() { return 1; }\n');
  writeFileSync(join(root, 'src', 'b.ts'), 'export function beta() { return 2; }\n');

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');

  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  git('add', '.');
  git('commit', '-q', '-m', 'init');

  return { root, git };
}

afterEach(() => {
  for (const r of createdRoots.splice(0)) {
    defaultWarmDbPool.close(r);
    rmSync(r, { recursive: true, force: true });
  }
});

describe('strata-mcp O(ΔF) git-delta sync', () => {
  it('uses git-delta for committed/unstaged/untracked changes and tracks reverts & deletions', async () => {
    const { root, git } = createGitRepoFixture();

    const first = await syncWorkspaceV3(root);
    expect(first.mode).toBe('full');

    // Clean working tree uses Level 0 git-fast-path
    const cleanStats = await syncWorkspaceV3(root);
    expect(cleanStats.mode).toBe('git-fast-path');

    // Edit a.ts, add untracked c.ts, delete b.ts
    writeFileSync(join(root, 'src', 'a.ts'), 'export function alphaV2() { return 10; }\n');
    writeFileSync(join(root, 'src', 'c.ts'), 'export function gamma() { return 3; }\n');
    unlinkSync(join(root, 'src', 'b.ts'));

    const delta1 = await syncWorkspaceV3(root);
    expect(delta1.mode).toBe('git-delta');
    expect(delta1.added).toBe(1);
    expect(delta1.modified).toBe(1);
    expect(delta1.deleted).toBe(1);

    const db = defaultWarmDbPool.get(root);
    const names1 = (db.query('SELECT name FROM symbols').all() as Array<{ name: string }>).map((r) => r.name);
    expect(names1).toContain('alphaV2');
    expect(names1).toContain('gamma');
    expect(names1).not.toContain('beta');

    // Revert unstaged edits to a.ts and restore b.ts cleanly back to HEAD -> must not stay stale!
    git('checkout', '--', 'src/a.ts', 'src/b.ts');
    unlinkSync(join(root, 'src', 'c.ts'));

    const delta2 = await syncWorkspaceV3(root);
    expect(delta2.mode).toBe('git-delta');
    const names2 = (db.query('SELECT name FROM symbols').all() as Array<{ name: string }>).map((r) => r.name);
    expect(names2).toContain('alpha');
    expect(names2).toContain('beta');
    expect(names2).not.toContain('alphaV2');
    expect(names2).not.toContain('gamma');

    // Next sync is completely clean -> hits git-fast-path
    const cleanAgain = await syncWorkspaceV3(root);
    expect(cleanAgain.mode).toBe('git-fast-path');
  });

  it('falls back to full/incremental scan when package.json changes', async () => {
    const { root } = createGitRepoFixture();
    await syncWorkspaceV3(root);

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'delta-app', version: '1.0.1', dependencies: { vue: '^3.5.0' } })
    );
    const res = await syncWorkspaceV3(root);
    expect(res.mode).not.toBe('git-delta');
  });
});
