import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSlice } from '../../src/engine/v2/source-slice-service';
import { extractSfcTemplateAnalysis } from '../../src/engine/v2/template-outline';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-phase5-'));
  tempDirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'phase5-fixture' }), 'utf8');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 5: FrameworkPlugin Boundary Consolidation', () => {
  test('readSlice block extraction works via plugin registry for .vue, .svelte, and .astro', async () => {
    const dir = createTempDir();

    const vueSource = [
      '<script lang="ts">export const meta = 1;</script>',
      '<script setup lang="ts">',
      'const count = ref(0);',
      '</script>',
      '<template><div>{{ count }}</div></template>',
      '<style scoped>.box { color: red; }</style>',
    ].join('\n');
    writeFileSync(join(dir, 'Comp.vue'), vueSource, 'utf8');

    const svelteSource = [
      '<script module lang="ts">export const svelteMeta = 1;</script>',
      '<script lang="ts">let x = 1;</script>',
      '<main>{x}</main>',
      '<style>main { color: blue; }</style>',
    ].join('\n');
    writeFileSync(join(dir, 'Comp.svelte'), svelteSource, 'utf8');

    const astroSource = [
      '---',
      'const title = "Hello";',
      '---',
      '<h1>{title}</h1>',
    ].join('\n');
    writeFileSync(join(dir, 'Page.astro'), astroSource, 'utf8');

    const vueSetup = await readSlice({ workspaceRoot: dir, path: 'Comp.vue', block: 'scriptSetup', contextLines: 0 });
    expect(vueSetup.data.content).toContain('const count = ref(0);');

    const vueScript = await readSlice({ workspaceRoot: dir, path: 'Comp.vue', block: 'script', contextLines: 0 });
    expect(vueScript.data.content).toContain('export const meta = 1;');

    const vueTpl = await readSlice({ workspaceRoot: dir, path: 'Comp.vue', block: 'template', contextLines: 0 });
    expect(vueTpl.data.content).toContain('{{ count }}');

    const vueStyle = await readSlice({ workspaceRoot: dir, path: 'Comp.vue', block: 'style', contextLines: 0 });
    expect(vueStyle.data.content).toContain('.box');

    const svelteScript = await readSlice({ workspaceRoot: dir, path: 'Comp.svelte', block: 'script', contextLines: 0 });
    expect(svelteScript.data.content).toContain('export const svelteMeta = 1;');

    const svelteSetup = await readSlice({ workspaceRoot: dir, path: 'Comp.svelte', block: 'scriptSetup', contextLines: 0 });
    expect(svelteSetup.data.content).toContain('let x = 1;');

    const svelteTpl = await readSlice({ workspaceRoot: dir, path: 'Comp.svelte', block: 'template', contextLines: 0 });
    expect(svelteTpl.data.content).toContain('<main>{x}</main>');

    const svelteStyle = await readSlice({ workspaceRoot: dir, path: 'Comp.svelte', block: 'style', contextLines: 0 });
    expect(svelteStyle.data.content).toContain('color: blue');

    const astroScript = await readSlice({ workspaceRoot: dir, path: 'Page.astro', block: 'scriptSetup', contextLines: 0 });
    expect(astroScript.data.content).toContain('const title = "Hello";');

    const astroTpl = await readSlice({ workspaceRoot: dir, path: 'Page.astro', block: 'template', contextLines: 0 });
    expect(astroTpl.data.content).toContain('<h1>{title}</h1>');
  });

  test('extractSfcTemplateAnalysis delegates to plugins for Vue, TSX, Svelte, and Astro', () => {
    const vue = extractSfcTemplateAnalysis(
      '<script setup lang="ts">\nconst open = true;\n</script>\n<template>\n<Dialog :open="open">\n<span>hi</span>\n</Dialog>\n</template>',
      '/tmp/Dialog.vue'
    );
    expect(vue.blockMetrics.scriptSetupLines).toBe(3);
    expect(vue.blockMetrics.templateLines).toBe(5);
    expect(vue.templateOutline.some((item) => item.kind === 'overlay' && item.tag === 'Dialog')).toBe(true);

    const tsx = extractSfcTemplateAnalysis(
      'export function App() {\n  return <Dialog open={true}>\n    <span>hi</span>\n  </Dialog>;\n}',
      '/tmp/App.tsx'
    );
    expect(tsx.blockMetrics.templateLines).toBeGreaterThan(0);
    expect(tsx.templateOutline.some((item) => item.kind === 'overlay' && item.tag === 'Dialog')).toBe(true);

    const svelte = extractSfcTemplateAnalysis(
      '<script>\nlet open = true;\n</script>\n<Modal {open}>\n<span>hi</span>\n</Modal>',
      '/tmp/Modal.svelte'
    );
    expect(svelte.blockMetrics.scriptSetupLines).toBe(3);
    expect(svelte.templateOutline.some((item) => item.kind === 'overlay' && item.tag === 'Modal')).toBe(true);

    const astroBody = Array.from({ length: 26 }, (_, i) => `  <p>line ${i}</p>`).join('\n');
    const astro = extractSfcTemplateAnalysis(
      `---\nconst x = 1;\n---\n<section>\n${astroBody}\n</section>`,
      '/tmp/Card.astro'
    );
    expect(astro.blockMetrics.scriptSetupLines).toBe(1);
    expect(astro.templateOutline.some((item) => item.kind === 'section' && item.tag === 'section')).toBe(true);
  });

  test('source-slice-service and template-outline have zero direct SFC parser imports', () => {
    const sliceSrc = readFileSync(
      join(process.cwd(), 'src/engine/v2/source-slice-service.ts'),
      'utf8'
    );
    const outlineSrc = readFileSync(
      join(process.cwd(), 'src/engine/v2/template-outline.ts'),
      'utf8'
    );
    for (const forbidden of ['parseVueSource', 'parseAstro', 'parseSvelte']) {
      expect(sliceSrc).not.toContain(forbidden);
      expect(outlineSrc).not.toContain(forbidden);
    }
  });
});
