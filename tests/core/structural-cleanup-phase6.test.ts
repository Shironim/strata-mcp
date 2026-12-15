import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultPluginRegistry } from '../../src/plugins';
import { clearSfcIrCache, getSfcIrCacheStats } from '../../src/plugins/sfc-ir-cache';
import { hashSourceContent } from '../../src/plugins/virtual-doc';
import { extractApiHandlers, loadRouterConfigAst, type RouteScanDiagnostic } from '../../src/engine/routing/shared';
import { queryGraph } from '../../src/engine/v2/graph-query-service';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearSfcIrCache();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Post-Fase 5 Structural Cleanup (4 items)', () => {
  test('SFC parse-once IR cache reuses parsed descriptor across projectAndExtract, locateBlock, and extractTemplateOutline', () => {
    clearSfcIrCache();
    const vuePlugin = defaultPluginRegistry.getById('vue')!;
    const vueSrc = `<script setup lang="ts">\nconst msg = 'hi'\n</script>\n<template>\n  <div v-if="msg">{{ msg }}</div>\n</template>\n<style scoped>\n.x { color: red; }\n</style>\n`;
    const vuePath = '/virtual/App.vue';
    const hash = hashSourceContent(vueSrc);

    const extracted = vuePlugin.projectAndExtract!(vuePath, vueSrc, hash);
    const tplSpan = vuePlugin.locateBlock!(vueSrc, vuePath, 'template');
    const outline = vuePlugin.extractTemplateOutline!(vueSrc, vuePath);

    expect(extracted.facts.framework).toBe('vue');
    expect(tplSpan).not.toBeNull();
    expect(outline?.blockMetrics.templateLines).toBeGreaterThan(0);
    expect(getSfcIrCacheStats()).toEqual({ size: 1, hits: 2, misses: 1 });

    clearSfcIrCache();
    const astroPlugin = defaultPluginRegistry.getById('astro')!;
    const astroSrc = `---\nconst title = 'Hello';\n---\n<main><h1>{title}</h1></main>\n`;
    const astroPath = '/virtual/Page.astro';
    astroPlugin.projectAndExtract!(astroPath, astroSrc, hashSourceContent(astroSrc));
    astroPlugin.locateBlock!(astroSrc, astroPath, 'template');
    astroPlugin.extractTemplateOutline!(astroSrc, astroPath);
    expect(getSfcIrCacheStats()).toEqual({ size: 1, hits: 2, misses: 1 });

    clearSfcIrCache();
    const sveltePlugin = defaultPluginRegistry.getById('svelte')!;
    const svelteSrc = `<script>\nexport let name = 'world';\n</script>\n{#if name}\n  <p>{name}</p>\n{/if}\n`;
    const sveltePath = '/virtual/Widget.svelte';
    sveltePlugin.projectAndExtract!(sveltePath, svelteSrc, hashSourceContent(svelteSrc));
    sveltePlugin.extractTemplateOutline!(svelteSrc, sveltePath);
    expect(getSfcIrCacheStats()).toEqual({ size: 1, hits: 1, misses: 1 });
  });

  test('FrameworkPlugin resolveSpecialModule and scanPackageRoutes work for Nuxt packages', async () => {
    const root = createTempDir('strata-plugin-hooks-');
    mkdirSync(join(root, '.nuxt'), { recursive: true });
    mkdirSync(join(root, 'app', 'components'), { recursive: true });
    mkdirSync(join(root, 'app', 'composables'), { recursive: true });
    mkdirSync(join(root, 'app', 'pages'), { recursive: true });

    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'nuxt-app', dependencies: { nuxt: '^3.15.0' } }));
    writeFileSync(join(root, 'nuxt.config.ts'), 'export default defineNuxtConfig({});\n');
    writeFileSync(join(root, 'app', 'components', 'HeroCard.vue'), '<template><div>Hero</div></template>\n');
    writeFileSync(join(root, 'app', 'composables', 'useAuth.ts'), 'export const useAuth = () => ({ ok: true });\n');
    writeFileSync(join(root, 'app', 'pages', 'index.vue'), '<template><HeroCard /></template>\n');
    writeFileSync(
      join(root, '.nuxt', 'components.d.ts'),
      `export const HeroCard: typeof import("../app/components/HeroCard.vue")['default']\n`
    );
    writeFileSync(
      join(root, '.nuxt', 'imports.d.ts'),
      `const useAuth: typeof import("../app/composables/useAuth")['useAuth']\n`
    );

    const vuePlugin = defaultPluginRegistry.getById('vue')!;
    const caller = join(root, 'app', 'pages', 'index.vue');
    expect(vuePlugin.resolveSpecialModule!('#components', caller, root)).toBe(join(root, '.nuxt', 'components.d.ts'));
    expect(vuePlugin.resolveSpecialModule!('#imports', caller, root)).toBe(join(root, '.nuxt', 'imports.d.ts'));
    expect(vuePlugin.resolveSpecialModule!('#components:HeroCard', caller, root)).toBe(
      join(root, 'app', 'components', 'HeroCard.vue').replace(/\\/g, '/')
    );
    expect(vuePlugin.resolveSpecialModule!('#imports:useAuth', caller, root)).toBe(
      join(root, 'app', 'composables', 'useAuth').replace(/\\/g, '/')
    );

    const routes = await vuePlugin.scanPackageRoutes!(root, [join(root, 'nuxt.config.ts')]);
    expect(routes.some((r) => r.urlPath === '/' && r.routeType === 'page')).toBe(true);
  });

  test('component-tree Recursive CTE handles both-direction traversal and cyclic graphs safely', async () => {
    const root = createTempDir('strata-cte-tree-');
    mkdirSync(join(root, 'src', 'components'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'vue-cte', dependencies: { vue: '^3.5.0' } }));
    writeFileSync(
      join(root, 'src', 'components', 'AppShell.vue'),
      '<script setup lang="ts">\nimport LayoutBox from "./LayoutBox.vue";\n</script>\n<template><LayoutBox /></template>\n'
    );
    writeFileSync(
      join(root, 'src', 'components', 'LayoutBox.vue'),
      '<script setup lang="ts">\nimport LeafButton from "./LeafButton.vue";\n</script>\n<template><LeafButton /></template>\n'
    );
    writeFileSync(
      join(root, 'src', 'components', 'LeafButton.vue'),
      '<template><button>Click</button></template>\n'
    );
    writeFileSync(
      join(root, 'src', 'components', 'CycleA.vue'),
      '<script setup lang="ts">\nimport CycleB from "./CycleB.vue";\n</script>\n<template><CycleB /></template>\n'
    );
    writeFileSync(
      join(root, 'src', 'components', 'CycleB.vue'),
      '<script setup lang="ts">\nimport CycleA from "./CycleA.vue";\n</script>\n<template><CycleA /></template>\n'
    );

    const bothRes = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      target: { file: 'src/components/LayoutBox.vue' },
      direction: 'both',
      scope: { maxDepth: 4 },
    });
    expect(bothRes.data.query).toBe('componentTree');
    if (bothRes.data.query === 'componentTree') {
      expect(bothRes.data.tree.componentName).toBe('LayoutBox');
      expect(bothRes.data.tree.ancestors?.map((a) => a.componentName)).toEqual(['AppShell']);
      expect(bothRes.data.tree.children.map((c) => c.componentName)).toEqual(['LeafButton']);
    }

    const cycleRes = await queryGraph({
      workspaceRoot: root,
      query: 'componentTree',
      target: { file: 'src/components/CycleA.vue' },
      direction: 'down',
      scope: { maxDepth: 6 },
    });
    if (cycleRes.data.query === 'componentTree') {
      expect(cycleRes.data.tree.componentName).toBe('CycleA');
      expect(cycleRes.data.tree.children.map((c) => c.componentName)).toEqual(['CycleB']);
      // CycleB must not re-enter CycleA because CycleA is already on path_keys
      expect(cycleRes.data.tree.children[0]?.children ?? []).toEqual([]);
    }
  });

  test('routing helpers surface file read failures into diagnostics instead of swallowing silently', async () => {
    const diagnostics: RouteScanDiagnostic[] = [];
    const handlers = await extractApiHandlers('/non-existent-strata-path/route.ts', diagnostics);
    expect(handlers).toEqual([]);
    expect(diagnostics.some((d) => d.code === 'ROUTE_HANDLER_READ_FAILED')).toBe(true);

    const ast = await loadRouterConfigAst('/non-existent-strata-path/router.ts', undefined, diagnostics);
    expect(ast).toBeNull();
    expect(diagnostics.some((d) => d.code === 'ROUTER_CONFIG_READ_FAILED')).toBe(true);
  });
});
