import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createStrataEngine,
  NotFoundError,
  StaleRevisionError,
  STRATA_ENVELOPE_SCHEMA_VERSION,
  ValidationError,
  WorkspaceRootRequiredError,
} from '../../src/engine/v2';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Slice 3: Programmatic createStrataEngine facade', () => {
  test('validates root boundaries explicitly', () => {
    expect(() => createStrataEngine({ root: '   ' })).toThrow(ValidationError);

    const missing = join(tmpdir(), `strata-missing-${Date.now()}`);
    expect(() => createStrataEngine({ root: missing })).toThrow(NotFoundError);

    const dir = createTempDir('strata-engine-invalid-');
    const filePath = writeFile(dir, 'file.txt', 'hello');
    expect(() => createStrataEngine({ root: filePath })).toThrow(ValidationError);

    expect(() => createStrataEngine({ root: homedir() })).toThrow(WorkspaceRootRequiredError);
  });

  test('runs isolated multi-workspace analysis, monorepo package scope, and idempotent dispose', async () => {
    const rootA = createTempDir('strata-engine-a-');
    const rootB = createTempDir('strata-engine-b-');

    writeFile(
      rootA,
      'package.json',
      JSON.stringify({ name: 'mono-a', private: true, workspaces: ['apps/*'] })
    );
    writeFile(
      rootA,
      'apps/web/package.json',
      JSON.stringify({ name: 'web-a', dependencies: { react: '^18.3.0' } })
    );
    writeFile(
      rootA,
      'apps/web/tsconfig.json',
      JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true, target: 'ES2022', moduleResolution: 'bundler' } })
    );
    writeFile(
      rootA,
      'apps/web/src/Button.tsx',
      `export function Button({ text }: { text: string }) {\n  return <button>{text}</button>;\n}\n`
    );
    writeFile(
      rootA,
      'apps/web/src/Page.tsx',
      `import { Button } from './Button';\nexport function Page() {\n  return <Button text="Go" />;\n}\n`
    );

    writeFile(rootB, 'package.json', JSON.stringify({ name: 'app-b' }));
    writeFile(rootB, 'src/util.ts', 'export function helperB() { return 42; }\n');

    const engineA = createStrataEngine({ root: join(rootA, 'apps/web'), watch: true });
    const engineB = createStrataEngine({ root: rootB, dbFilename: 'custom.db' });

    try {
      expect(engineA.impliedPackageKey).toBe('apps/web');
      expect(engineA.isDisposed()).toBe(false);

      const syncA = await engineA.sync();
      expect(syncA.workspaceRevision).toBeTruthy();
      expect(engineA.getRevision()).toBe(syncA.workspaceRevision);

      const mapA = await engineA.mapWorkspace({ view: 'overview' });
      expect(mapA.schemaVersion).toBe(STRATA_ENVELOPE_SCHEMA_VERSION);
      expect(mapA.data.packages?.map((p) => p.packageKey)).toEqual(['apps/web']);

      // Relative path resolves against requestedRoot (apps/web)
      const inspectedA = await engineA.inspectFile({ path: 'src/Page.tsx' });
      expect(inspectedA.data.contract?.renderedEdges?.length).toBe(1);
      expect(inspectedA.data.contract?.renderedEdges?.[0]?.targetName).toBe('Button');

      const graphA = await engineA.queryGraph({
        query: 'callHierarchy',
        direction: 'down',
        target: { file: 'src/Page.tsx', symbol: 'Page' },
        expectedRevision: syncA.workspaceRevision,
      });
      expect(graphA.data.items?.[0]?.targetName).toBe('Button');

      const sliceA = await engineA.readSlice({
        sourceRef: graphA.data.items![0]!.sourceRef,
        expectedRevision: syncA.workspaceRevision,
      });
      expect(sliceA.data.content).toContain('<Button');

      const searchB = await engineB.searchCode({ query: 'helperB', kind: 'symbol' });
      expect(searchB.data.matches.length).toBe(1);
      expect(searchB.data.matches[0]?.name).toBe('helperB');

      // Disposing engineA must be idempotent, reject post-dispose calls, and leave engineB operational
      engineA.dispose();
      engineA.dispose();
      expect(engineA.isDisposed()).toBe(true);
      expect(() => engineA.getRevision()).toThrow(ValidationError);
      await expect(engineA.mapWorkspace()).rejects.toBeInstanceOf(ValidationError);

      const mapB = await engineB.mapWorkspace({ view: 'files' });
      expect(mapB.data.files?.length).toBe(1);
      expect(engineB.getRevision()).toBeTruthy();

      // Expected revision mismatch inside engineB
      await expect(
        engineB.searchCode({ query: 'helperB', expectedRevision: 'rev:999:00000000' })
      ).rejects.toBeInstanceOf(StaleRevisionError);
    } finally {
      engineA.dispose();
      engineB.dispose();
    }
  });
});
