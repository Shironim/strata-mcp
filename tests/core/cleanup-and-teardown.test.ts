import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ValidationError } from '../../src/engine/v2/errors';
import { readSlice } from '../../src/engine/v2/source-slice-service';
import { loadWorkspaceIgnoreMatcher } from '../../src/engine/v2/sync-coordinator';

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

describe('strata-mcp P2 cleanup regressions', () => {
  test('readSlice throws ValidationError instead of EISDIR when given a directory path', async () => {
    const dir = createTempDir('strata-p2-dir-');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/app.ts'), 'export const ok = 1;\n');

    await expect(readSlice({ workspaceRoot: dir, path: 'src', lines: [1, 5] })).rejects.toBeInstanceOf(ValidationError);
    await expect(readSlice({ workspaceRoot: dir, path: 'src', block: 'script' })).rejects.toBeInstanceOf(ValidationError);
  });

  test('loadWorkspaceIgnoreMatcher respects .gitignore and .strataignore rules', () => {
    const dir = createTempDir('strata-p2-ignore-');
    writeFileSync(join(dir, '.gitignore'), 'generated/\n*.gen.ts\n');
    writeFileSync(join(dir, '.strataignore'), 'storybook-static/\n');

    const matcher = loadWorkspaceIgnoreMatcher(dir);
    expect(matcher.ignores('generated/schema.ts')).toBe(true);
    expect(matcher.ignores('src/api.gen.ts')).toBe(true);
    expect(matcher.ignores('storybook-static/index.html')).toBe(true);
    expect(matcher.ignores('src/components/Button.vue')).toBe(false);
  });
});
