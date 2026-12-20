import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSlice } from '../../src/engine/v2/source-slice-service';
import { formatWorkspaceMapText } from '../../src/tools/v2/formatters/workspace-map';
import { discoverWorkspacePackages } from '../../src/engine/workspace-packages';

describe('sensitive read_slice guard, empty-index health warning, and tooling-only package detection', () => {
  test('readSlice blocks .git/config and .env while allowing .env.example', async () => {
    const root = mkdtempSync(join(tmpdir(), 'strata-sec-'));
    try {
      mkdirSync(join(root, '.git'), { recursive: true });
      writeFileSync(join(root, '.git', 'config'), '[core]\n\tbare = false\n');
      writeFileSync(join(root, '.env'), 'API_KEY=secret\n');
      writeFileSync(join(root, '.env.example'), 'API_KEY=\n');

      await expect(
        readSlice({ workspaceRoot: root, path: '.git/config', lines: [1, 2], skipSync: true })
      ).rejects.toThrow(/sensitive/i);

      await expect(
        readSlice({ workspaceRoot: root, path: '.env', lines: [1, 1], skipSync: true })
      ).rejects.toThrow(/sensitive/i);

      const allowed = await readSlice({
        workspaceRoot: root,
        path: '.env.example',
        lines: [1, 1],
        skipSync: true,
      });
      expect(allowed.data.content).toContain('API_KEY=');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('formatWorkspaceMapText warns when health view has zero indexed files', () => {
    const out = formatWorkspaceMapText({
      scope: '/tmp/repo',
      verification: 'graph',
      data: {
        view: 'health',
        totals: { packages: 1, files: 0, symbols: 0, routes: 0 },
        health: {
          unusedComponents: [],
          orphanFiles: [],
          couplingHotspots: [],
          circularDependencies: [],
          extractionCandidates: [],
          duplicateCandidates: [],
          templateClones: [],
          untypedVueScripts: [],
          directStorageAccess: [],
        },
      } as any,
      omissions: [],
      diagnostics: [],
    } as any);
    expect(out).toContain('WARNING: No supported frontend files');
    expect(out).toContain('0 files analyzed');
  });

  test('discoverWorkspacePackages marks tooling-only Python repo as unknown instead of js', () => {
    const root = mkdtempSync(join(tmpdir(), 'strata-py-'));
    try {
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'saleor-tooling', devDependencies: { 'release-it': '^17.0.0' } })
      );
      writeFileSync(join(root, 'main.py'), 'print("hello")\n');

      const packages = discoverWorkspacePackages(root);
      expect(packages.length).toBe(1);
      expect(packages[0]?.framework).toBe('unknown');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
