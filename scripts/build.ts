import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildExplorerHtml } from './build-explorer';
import { createMockConsolidatePlugin } from './vue-compile-plugin';
import { analysisBuildDefines } from '../src/analysis-source-fingerprint';

const { values } = parseArgs({ options: { outdir: { type: 'string', default: 'dist' } } });
const root = resolve(import.meta.dir, '..');
const outdir = resolve(values.outdir!);

const result = await Bun.build({
  entrypoints: [
    ...['cli', 'index'].map(name => resolve(root, 'src', name + '.ts')),
    resolve(root, 'src', 'engine', 'v2', 'parse-worker.ts'),
  ],
  outdir,
  target: 'bun',
  format: 'esm',
  external: ['@modelcontextprotocol/sdk'],
  plugins: [createMockConsolidatePlugin()],
  define: analysisBuildDefines(root),
});
if (!result.success) {
  console.error('Bun.build failed:', result.logs);
  process.exit(1);
}
for (const file of result.outputs) console.log(file.path);

const uiOutPath = resolve(outdir, 'ui', 'explorer.html');
mkdirSync(dirname(uiOutPath), { recursive: true });
writeFileSync(uiOutPath, await buildExplorerHtml(root), 'utf8');
console.log(uiOutPath);

// Emit TypeScript declarations into <outdir>/types and expose <outdir>/index.d.ts
const typesOutDir = resolve(outdir, 'types');
rmSync(typesOutDir, { recursive: true, force: true });
const tscEntry = resolve(root, 'node_modules', 'typescript', 'bin', 'tsc');
const tscProc = Bun.spawnSync(
  [process.execPath, tscEntry, '-p', resolve(root, 'tsconfig.build.json'), '--outDir', typesOutDir],
  { cwd: root, stdout: 'inherit', stderr: 'inherit' }
);
if (tscProc.exitCode !== 0) {
  console.error('TypeScript declaration emit failed.');
  process.exit(tscProc.exitCode || 1);
}

const indexDtsPath = resolve(outdir, 'index.d.ts');
writeFileSync(indexDtsPath, "export * from './types/src/index';\n", 'utf8');
console.log(indexDtsPath);
