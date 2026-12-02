#!/usr/bin/env bun
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildExplorerHtml } from './build-explorer';
import { createMockConsolidatePlugin } from './vue-compile-plugin';
import { analysisBuildDefines } from '../src/analysis-source-fingerprint';

const targets = [
  { target: 'bun-linux-x64', outfile: 'dist/strata-linux-x64' },
  { target: 'bun-linux-arm64', outfile: 'dist/strata-linux-arm64' },
  { target: 'bun-darwin-x64', outfile: 'dist/strata-darwin-x64' },
  { target: 'bun-darwin-arm64', outfile: 'dist/strata-darwin-arm64' },
  { target: 'bun-windows-x64', outfile: 'dist/strata-windows-x64.exe' },
] as const;

const requestedTarget = process.argv[2];
const targetsToBuild = requestedTarget
  ? targets.filter(t => t.target === requestedTarget || t.target === `bun-${requestedTarget}`)
  : targets;

if (targetsToBuild.length === 0) {
  console.error(`Unknown target: ${requestedTarget}`);
  process.exit(1);
}

mkdirSync('dist', { recursive: true });

const mockConsolidatePlugin = createMockConsolidatePlugin();

const root = resolve(import.meta.dir, '..');
const define = {
  ...analysisBuildDefines(root),
  STRATA_EMBEDDED_EXPLORER_HTML: JSON.stringify(await buildExplorerHtml(root)),
};
for (const { target, outfile } of targetsToBuild) {
  console.log(`Compiling ${target} -> ${outfile}...`);
  const result = await Bun.build({
    entrypoints: [resolve(root, 'bin/strata.ts')],
    target: 'bun',
    compile: {
      target: target as any,
      outfile,
    },
    plugins: [mockConsolidatePlugin],
    define,
  });

  if (!result.success) {
    console.error(`Failed to compile ${target}:`, result.logs);
    process.exit(1);
  }
}
console.log('Compilation completed successfully.');

