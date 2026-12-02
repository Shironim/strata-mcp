import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Slice 4: Library declarations and bundle-friendly bun build --compile', () => {
  test('dist/index.d.ts and bundled dist/index.js support external tsc + bun build --compile without --external flags', async () => {
    const repoRoot = resolve(import.meta.dir, '../..');
    const distIndexJs = join(repoRoot, 'dist/index.js');
    const distIndexDts = join(repoRoot, 'dist/index.d.ts');

    if (!existsSync(distIndexJs) || !existsSync(distIndexDts)) {
      const buildProc = Bun.spawnSync(['bun', 'run', 'build'], { cwd: repoRoot });
      expect(buildProc.exitCode).toBe(0);
    }

    expect(existsSync(distIndexJs)).toBe(true);
    expect(existsSync(distIndexDts)).toBe(true);

    // Ensure no optional consolidate.js template engines leak as unbundled dynamic requires
    const distJsText = readFileSync(distIndexJs, 'utf8');
    expect(distJsText).not.toContain('require("velocityjs")');
    expect(distJsText).not.toContain('require("twig")');

    // Verify package.json exports and types pointers
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      types?: string;
      exports?: Record<string, { types?: string; import?: string }>;
    };
    expect(pkg.types).toBe('dist/index.d.ts');
    expect(pkg.exports?.['.']?.types).toBe('./dist/index.d.ts');
    expect(pkg.exports?.['.']?.import).toBe('./dist/index.js');

    // Create an external consumer workspace linking @dimassetoid/strata-mcp
    const consumerDir = createTempDir('strata-consumer-');
    const nmScopeDir = join(consumerDir, 'node_modules', '@dimassetoid');
    mkdirSync(nmScopeDir, { recursive: true });
    symlinkSync(repoRoot, join(nmScopeDir, 'strata-mcp'), 'dir');

    const sampleProject = join(consumerDir, 'sample-project');
    mkdirSync(join(sampleProject, 'src'), { recursive: true });
    writeFileSync(join(sampleProject, 'package.json'), JSON.stringify({ name: 'sample', dependencies: { vue: '^3.5.0' } }));
    writeFileSync(join(sampleProject, 'src/index.ts'), 'export function hello() { return "world"; }\n');
    writeFileSync(
      join(sampleProject, 'src/Comp.vue'),
      '<template><div>{{ title }}</div></template>\n<script setup lang="ts">\ndefineProps<{ title: string }>();\n</script>\n'
    );

    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'consumer-app', type: 'module' })
    );
    writeFileSync(
      join(consumerDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['consumer.ts'],
      })
    );
    writeFileSync(
      join(consumerDir, 'consumer.ts'),
      `import {
  createStrataEngine,
  startMcpServer,
  STRATA_ENVELOPE_SCHEMA_VERSION,
  StaleRevisionError,
} from '@dimassetoid/strata-mcp';

const _keepFn: () => Promise<void> = startMcpServer;
void _keepFn;

async function main() {
  const root = ${JSON.stringify(sampleProject)};
  const engine = createStrataEngine({ root });
  try {
    const syncRes = await engine.sync();
    const mapRes = await engine.mapWorkspace({
      view: 'overview',
      expectedRevision: syncRes.workspaceRevision,
    });
    if (mapRes.schemaVersion !== STRATA_ENVELOPE_SCHEMA_VERSION) {
      throw new Error('Unexpected schemaVersion');
    }
    const inspected = await engine.inspectFile({ path: 'src/Comp.vue' });
    if ((inspected.data.contract?.props.length ?? 0) < 1) {
      throw new Error('Expected Vue SFC prop in compiled binary');
    }
    try {
      await engine.searchCode({ query: 'hello', expectedRevision: 'rev:0:deadbeef' });
    } catch (err) {
      if (!(err instanceof StaleRevisionError)) throw err;
    }
    console.log(JSON.stringify({ files: mapRes.data.totals?.files ?? 0, rev: syncRes.workspaceRevision }));
  } finally {
    engine.dispose();
  }
}

void main();
`
    );

    // 1. Consumer typecheck against published dist/index.d.ts must pass
    const tscBin = join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.exe' : 'tsc');
    const tscRes = Bun.spawnSync([tscBin, '-p', join(consumerDir, 'tsconfig.json')], {
      cwd: consumerDir,
    });
    if (tscRes.exitCode !== 0) {
      throw new Error(`Consumer tsc failed:\n${tscRes.stdout.toString()}\n${tscRes.stderr.toString()}`);
    }
    expect(tscRes.exitCode).toBe(0);

    // 2. Consumer `bun build --compile` must succeed WITHOUT any `--external` flags
    const outBinary = join(consumerDir, process.platform === 'win32' ? 'consumer.exe' : 'consumer');
    const compileRes = Bun.spawnSync(
      ['bun', 'build', '--compile', join(consumerDir, 'consumer.ts'), '--outfile', outBinary],
      { cwd: consumerDir }
    );
    if (compileRes.exitCode !== 0) {
      throw new Error(
        `Consumer bun build --compile failed:\n${compileRes.stdout.toString()}\n${compileRes.stderr.toString()}`
      );
    }
    expect(compileRes.exitCode).toBe(0);

    // 3. Execute the compiled standalone binary against the sample project
    const runRes = Bun.spawnSync([outBinary], { cwd: consumerDir });
    if (runRes.exitCode !== 0) {
      throw new Error(`Compiled consumer failed:\n${runRes.stdout.toString()}\n${runRes.stderr.toString()}`);
    }
    const parsed = JSON.parse(runRes.stdout.toString().trim()) as { files: number; rev?: string };
    expect(parsed.files).toBe(2);
    expect(parsed.rev).toBeTruthy();
  }, 30000);
});
