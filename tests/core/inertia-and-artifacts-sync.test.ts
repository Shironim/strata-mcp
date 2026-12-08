import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  clearLastKnownProjectRoot,
  canonicalizePath,
} from '../../src/engine/path-resolver';
import {
  defaultSemanticPool,
  defaultWarmDbPool,
  inspectFile,
  mapWorkspace,
  queryGraph,
} from '../../src/engine/v2';
import { scanRoutes } from '../../src/engine/routes';
import { parseArgs } from '../../src/cli/arguments';
import { handleStrataInit } from '../../src/cli/commands/init';
import {
  STRATA_CLAUDE_COMMAND,
  STRATA_FRONTEND_RULE,
  STRATA_OPENCODE_PLUGIN,
  STRATA_POST_WRITE_HOOK,
  STRATA_TS_RULE,
  STRATA_TS_SKILL,
  USE_STRATA_CLAUDE_COMMAND,
  USE_STRATA_SKILL_TEMPLATE,
  USE_STRATA_TS_SKILL_TEMPLATE,
} from '../../src/cli/templates';
import { STRATA_INSTRUCTIONS } from '../../src/instructions';
import { WORKFLOW_PLAYBOOKS } from '../../src/workflow-playbooks';

const tempDirs: string[] = [];

function createTempWorkspace(prefix: string): string {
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

afterEach(async () => {
  clearLastKnownProjectRoot();
  await defaultSemanticPool.disposeAll();
  defaultWarmDbPool.closeAll();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Agent artifacts & instruction v2 sync', () => {
  test('templates, instructions, and playbooks use v2 snake_case tool arguments and preserve valid frontmatter', () => {
    const allTexts = [
      STRATA_INSTRUCTIONS,
      STRATA_FRONTEND_RULE,
      STRATA_CLAUDE_COMMAND,
      USE_STRATA_SKILL_TEMPLATE,
      USE_STRATA_CLAUDE_COMMAND,
      STRATA_TS_RULE,
      STRATA_TS_SKILL,
      USE_STRATA_TS_SKILL_TEMPLATE,
      ...WORKFLOW_PLAYBOOKS.flatMap((p) => [
        p.description,
        p.intro({ target: 'src/App.vue', workspaceRoot: '/repo' }),
        ...p.steps({ target: 'src/App.vue', workspaceRoot: '/repo' }),
      ]),
    ];

    const forbiddenCamelCaseParams = [
      'pathPrefix',
      'sortBy',
      'excludeGlob',
      'excludeGenerated',
      'maxDepth',
      'symbolId:',
      '"symbolId"',
      'resolveTypes',
      'expectedRevision',
      'internalOnly',
      'groupBy',
    ];

    for (const text of allTexts) {
      for (const bad of forbiddenCamelCaseParams) {
        expect(text).not.toContain(bad);
      }
    }

    // YAML frontmatter must remain on line 1 for SKILL.md and Claude commands
    for (const md of [
      USE_STRATA_SKILL_TEMPLATE,
      USE_STRATA_CLAUDE_COMMAND,
      USE_STRATA_TS_SKILL_TEMPLATE,
      STRATA_CLAUDE_COMMAND,
    ]) {
      expect(md.startsWith('---\n')).toBe(true);
      expect(md).toContain('<!-- managed-marker: strata-');
    }

    expect(STRATA_INSTRUCTIONS).toContain('template_outline');
    expect(STRATA_INSTRUCTIONS).toContain('exclude_generated: true');
    expect(STRATA_INSTRUCTIONS).toContain('ancestors');
    expect(STRATA_INSTRUCTIONS).toContain('Inertia');
    expect(STRATA_OPENCODE_PLUGIN).toContain('vite\\.config\\.');
    expect(STRATA_POST_WRITE_HOOK).toContain('package.json');
  });

  test('strata init auto-upgrades legacy managed artifacts without --force while preserving custom user files', async () => {
    const root = createTempWorkspace('strata-upgrade-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'demo-vue', dependencies: { vue: '^3.4.0' } })
    );

    // 1) Legacy v1 Strata-managed rule & skill without managed-marker
    writeFile(
      root,
      '.agents/rules/strata-frontend.md',
      '# RULE: Strata-MCP Frontend Structural Intelligence Engine\nAlways use `map_workspace` with `view: "routes"` first.\n'
    );
    writeFile(
      root,
      '.agents/skills/use-strata/SKILL.md',
      '---\nname: use-strata\n---\n# use-strata — Static and Semantic Code Analysis\nLegacy v1 body.\n'
    );
    // Custom non-Strata user file at another rule path
    writeFile(
      root,
      '.agents/rules/custom-user.md',
      '# Team Style Rules\nCustom rules untouched.\n'
    );

    await handleStrataInit({ cwd: root, harness: 'antigravity', yes: true });

    const upgradedRule = readFileSync(join(root, '.agents/rules/strata-frontend.md'), 'utf8');
    const upgradedSkill = readFileSync(join(root, '.agents/skills/use-strata/SKILL.md'), 'utf8');
    const customRule = readFileSync(join(root, '.agents/rules/custom-user.md'), 'utf8');

    expect(upgradedRule).toContain('managed-marker: strata-rule-v2');
    expect(upgradedSkill).toContain('managed-marker: strata-skill-v2');
    expect(upgradedSkill.startsWith('---\n')).toBe(true);
    expect(customRule).toBe('# Team Style Rules\nCustom rules untouched.\n');

    // 2) Re-running init always overwrites managed artifact paths without requiring --force
    writeFile(
      root,
      '.agents/rules/strata-frontend.md',
      '# My Custom Workspace Rules\nDo not replace me automatically.\n'
    );
    await handleStrataInit({ cwd: root, harness: 'antigravity', yes: true });
    expect(readFileSync(join(root, '.agents/rules/strata-frontend.md'), 'utf8')).toContain(
      'managed-marker: strata-rule-v2'
    );
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(root, 'GEMINI.md'))).toBe(false);
    expect(existsSync(join(root, 'CLAUDE.md'))).toBe(false);
  });

  test('post-write hook triggers sync on vite.config.js changes', () => {
    const root = createTempWorkspace('strata-hook-vite-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'vite-hook-test', dependencies: { vue: '^3.4.0' } })
    );

    mkdirSync(join(root, '.strata'), { recursive: true });
    const hooksDir = join(root, '.claude', 'hooks');
    const hookScript = join(hooksDir, 'strata-post-write.sh');
    writeFile(root, '.claude/hooks/strata-post-write.sh', STRATA_POST_WRITE_HOOK);
    chmodSync(hookScript, 0o755);

    const payload = JSON.stringify({
      tool_input: { file_path: join(root, 'vite.config.js') },
    });

    const res = spawnSync('bash', [hookScript, '--claude'], {
      cwd: root,
      input: payload,
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    const hookLog = readFileSync(join(root, '.strata', 'hook.log'), 'utf8');
    expect(hookLog).toContain('harness=claude');
    expect(hookLog).toMatch(/event=(?:synced|coalesced|skipped_missing_binary)/);
    expect(hookLog).not.toContain('skipped_unsupported_payload');
  });

  test('CLI parses --no-exclude-generated cleanly and supports primary --categories flag', () => {
    const parsed = parseArgs(['graph', 'references', '--no-exclude-generated', '--file', 'src/App.vue']);
    expect(parsed.positional).toEqual(['graph', 'references']);
    expect(parsed.flags['exclude-generated']).toBe(false);
    expect(parsed.flags.file).toBe('src/App.vue');

    const root = createTempWorkspace('strata-cli-flags-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'cli-flags-app', dependencies: { vue: '^3.4.0' } })
    );
    writeFile(root, 'src/UnusedWidget.vue', '<template><div>Hi</div></template>\n');

    const cliPath = resolve(import.meta.dir, '../../src/cli.ts');
    const res = spawnSync(
      process.execPath,
      ['run', cliPath, 'map', root, '--view', 'health', '--categories', 'unusedComponents', '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(0);
    const envelope = JSON.parse(res.stdout);
    expect(envelope.data.view).toBe('health');
    expect(envelope.data.health.unusedComponents.length).toBeGreaterThanOrEqual(1);
    expect(envelope.data.health.couplingHotspots).toEqual([]);
  });
});

describe('Laravel + Vite + Inertia deep integration', () => {
  test('resolves Vite @/ aliases without tsconfig, expands runtime defineProps, tracks router.replace & usePage()/ $page.props', async () => {
    const root = createTempWorkspace('strata-laravel-inertia-');

    writeFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'laravel-inertia-app',
        dependencies: {
          vue: '^3.4.0',
          '@inertiajs/vue3': '^1.0.0',
        },
        devDependencies: {
          vite: '^5.0.0',
          'laravel-vite-plugin': '^1.0.0',
        },
      })
    );

    // Laravel + Vite config WITHOUT tsconfig.json or jsconfig.json
    writeFile(
      root,
      'vite.config.js',
      `import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./resources/js', import.meta.url)),
      '@ui': path.resolve(__dirname, 'resources/js/Components/Ui'),
    },
  },
});
`
    );

    writeFile(
      root,
      'resources/js/app.js',
      `import { createInertiaApp } from '@inertiajs/vue3';\nexport default createInertiaApp({});\n`
    );

    writeFile(
      root,
      'resources/js/Layouts/AuthenticatedLayout.vue',
      `<template><div class="layout"><slot /></div></template>\n`
    );

    writeFile(
      root,
      'resources/js/Components/SubmitButton.vue',
      `<script setup>
defineProps({
  label: { type: String, required: true },
  count: { type: Number, default: 0 },
  tags: [String, Number],
});
</script>
<template><button>{{ label }} ({{ count }})</button></template>
`
    );

    writeFile(
      root,
      'resources/js/Components/Ui/Badge.vue',
      `<script setup>
defineProps(['text']);
</script>
<template><span>{{ text }}</span></template>
`
    );

    writeFile(
      root,
      'resources/js/Pages/Orders/Index.vue',
      `<script setup>
import { router, useForm, usePage } from '@inertiajs/vue3';
import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout.vue';
import SubmitButton from '@/Components/SubmitButton.vue';
import Badge from '@ui/Badge.vue';

defineOptions({ layout: AuthenticatedLayout });

const page = usePage();
const form = useForm({ status: 'paid' });

function filterOrders() {
  router.replace('/orders', { preserveState: true });
}

function submitOrder() {
  form.post('/orders');
}
</script>
<template>
  <div>
    <span>{{ page.props.user?.name }}</span>
    <span>{{ $page.props.flash?.message }}</span>
    <Badge text="New" />
    <SubmitButton label="Save" :count="1" @click="submitOrder" />
    <button @click="filterOrders">Refresh</button>
  </div>
</template>
`
    );

    const routesRes = await mapWorkspace({ workspaceRoot: root, view: 'routes' });
    const ordersRoute = routesRes.data.routes?.find((r) => r.urlPath === '/orders');
    expect(ordersRoute).toBeDefined();
    expect(ordersRoute?.relPath).toBe('resources/js/Pages/Orders/Index.vue');
    expect(ordersRoute?.layouts?.[0]).toBe(canonicalizePath(join(root, 'resources/js/Layouts/AuthenticatedLayout.vue')));

    const flowsRes = await mapWorkspace({ workspaceRoot: root, view: 'flows' });
    const flowClientsAndUrls = (flowsRes.data.flows ?? []).map((f) => `${f.client} ${f.method} ${f.url}`);
    expect(flowClientsAndUrls).toContain('inertia:router GET /orders');
    expect(flowClientsAndUrls).toContain('inertia:useForm POST /orders');

    const btnInspect = await inspectFile({
      workspaceRoot: root,
      path: 'resources/js/Components/SubmitButton.vue',
    });
    const props = btnInspect.data.contract?.props ?? [];
    expect(props).toEqual([
      { name: 'label', type: 'string', required: true },
      { name: 'count', type: 'number', required: false },
      { name: 'tags', type: 'string | number', required: false },
    ]);

    const badgeInspect = await inspectFile({
      workspaceRoot: root,
      path: 'resources/js/Components/Ui/Badge.vue',
    });
    expect(badgeInspect.data.contract?.props).toEqual([
      { name: 'text', type: 'any', required: false },
    ]);

    const pageInspect = await inspectFile({
      workspaceRoot: root,
      path: 'resources/js/Pages/Orders/Index.vue',
      sections: ['contract', 'imports'],
    });
    const resolvedImports = (pageInspect.data.imports ?? []).map((i) => ({
      specifier: i.specifier,
      resolved: i.resolvedFilePath,
    }));
    expect(resolvedImports).toContainEqual({
      specifier: '@/Components/SubmitButton.vue',
      resolved: canonicalizePath(join(root, 'resources/js/Components/SubmitButton.vue')),
    });
    expect(resolvedImports).toContainEqual({
      specifier: '@ui/Badge.vue',
      resolved: canonicalizePath(join(root, 'resources/js/Components/Ui/Badge.vue')),
    });

    const stateFlow = await queryGraph({
      workspaceRoot: root,
      query: 'stateFlow',
      target: { symbol: 'inertia:$page.props' },
    });
    expect(stateFlow.data.items.length).toBeGreaterThanOrEqual(2);
    expect(stateFlow.data.items.every((item) => item.kind === 'reads_state' && !item.isWriteAccess)).toBe(true);
    expect(stateFlow.data.items.some((item) => item.relPath === 'resources/js/Pages/Orders/Index.vue')).toBe(true);
  });

  test('scans Svelte Inertia pages under resources/ts/Pages with persistent layout export', async () => {
    const root = createTempWorkspace('strata-inertia-svelte-ts-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'laravel-svelte-inertia',
        dependencies: {
          svelte: '^5.0.0',
          '@inertiajs/svelte': '^2.0.0',
        },
      })
    );
    writeFile(
      root,
      'resources/ts/Layouts/Shell.svelte',
      `<script>let { children } = $props();</script><div>{@render children()}</div>\n`
    );
    writeFile(
      root,
      'resources/ts/Pages/Billing/Show.svelte',
      `<script context="module">
  import Shell from '@/Layouts/Shell.svelte';
  export const layout = Shell;
</script>
<script lang="ts">
  import { page } from '@inertiajs/svelte';
</script>
<p>{$page.props.invoiceId}</p>
`
    );

    const routeScan = await scanRoutes({ targetPath: root });
    expect(routeScan.framework).toBe('inertia');
    const showRoute = routeScan.routes.find((r) => r.path === '/billing/[id]');
    expect(showRoute).toBeDefined();
    expect(showRoute?.layouts?.[0]).toBe(canonicalizePath(join(root, 'resources/ts/Layouts/Shell.svelte')));
  });
});
