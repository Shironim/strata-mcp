import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCircularDependencies } from '../../src/engine/v2/health/circular';
import { computeDirectStorageAccess } from '../../src/engine/v2/health/hygiene';
import { contains } from '../../src/engine/project-ownership';
import { astroPlugin } from '../../src/plugins/astro';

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

describe('Langkah 0 bug regressions', () => {
  test('circular.ts attributes target_package (not source_package) to cross-package cycle nodes', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE packages (id INTEGER PRIMARY KEY, package_key TEXT NOT NULL);
      CREATE TABLE files (id INTEGER PRIMARY KEY, package_id INTEGER NOT NULL, path TEXT NOT NULL, rel_path TEXT NOT NULL);
      CREATE TABLE symbol_edges (
        id INTEGER PRIMARY KEY,
        source_file_id INTEGER NOT NULL,
        target_file_id INTEGER,
        edge_kind TEXT NOT NULL,
        payload_json TEXT
      );
      INSERT INTO packages (id, package_key) VALUES (1, 'pkg-a'), (2, 'pkg-b');
      INSERT INTO files (id, package_id, path, rel_path) VALUES
        (10, 1, '/repo/z/index.ts', 'z/index.ts'),
        (20, 2, '/repo/a/index.ts', 'a/index.ts');
      INSERT INTO symbol_edges (id, source_file_id, target_file_id, edge_kind, payload_json) VALUES
        (1, 10, 20, 'imports', NULL),
        (2, 20, 10, 'imports', NULL);
    `);

    const cycles = computeCircularDependencies(db);
    expect(cycles.length).toBe(1);
    expect(cycles[0]!.cycle[0]).toBe('a/index.ts');
    expect(cycles[0]!.packageKey).toBe('pkg-b');
    db.close();
  });

  test('contains() rejects sibling directories sharing a path prefix', () => {
    expect(contains('/repo/app/pages', '/repo/app/pages')).toBe(true);
    expect(contains('/repo/app/pages', '/repo/app/pages/about')).toBe(true);
    expect(contains('/repo/app/pages', '/repo/app/pages-legacy/about')).toBe(false);
  });

  test('astroPlugin ignores components and slots inside HTML comments', () => {
    const src = [
      '---',
      "import RealComp from './RealComp.astro';",
      '---',
      '<main>',
      '  <!-- <CommentedOut /> <slot name="ignored" /> -->',
      '  <RealComp />',
      '  <slot name="header" />',
      '</main>',
    ].join('\n');

    const { facts } = astroPlugin.projectAndExtract('/repo/src/Page.astro', src, 'hash123');
    const tags = facts.componentUsages.map((c) => c.tagName);
    expect(tags).toEqual(['RealComp']);
    expect(facts.slots).toEqual(['header']);
  });

  test('hygiene.ts preserves URL strings with // and ignores multi-line block comments', () => {
    const dir = createTempDir('strata-hygiene-');
    const filePath = join(dir, 'client.ts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      filePath,
      [
        '/*',
        "  localStorage.getItem('inside_block_comment')",
        '*/',
        "const url = 'https://example.com'; const tok = localStorage.getItem('token');",
      ].join('\n'),
      'utf8'
    );

    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE packages (id INTEGER PRIMARY KEY, package_key TEXT NOT NULL);
      CREATE TABLE files (id INTEGER PRIMARY KEY, package_id INTEGER NOT NULL, path TEXT NOT NULL, rel_path TEXT NOT NULL);
      INSERT INTO packages (id, package_key) VALUES (1, 'app');
      INSERT INTO files (id, package_id, path, rel_path) VALUES (1, 1, '${filePath.replace(/'/g, "''")}', 'src/client.ts');
    `);

    const hits = computeDirectStorageAccess(db);
    expect(hits.length).toBe(1);
    expect(hits[0]!.line).toBe(4);
    expect(hits[0]!.storageKind).toBe('localStorage');
    db.close();
  });
});
