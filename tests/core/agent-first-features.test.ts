import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultWarmDbPool, syncWorkspaceV3 } from '../../src/engine/v2';
import { createQueryEnvelope } from '../../src/engine/v2/contracts';
import { fitEnvelopeResponseToBudget } from '../../src/tools/v2/formatters/budget';
import { V2_TOOLS } from '../../src/tools/v2/handlers';

const tempDirs: string[] = [];

function createFixtureProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-agent-first-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'src', 'components'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'agent-first-app' }), 'utf8');
  writeFileSync(
    join(dir, 'src', 'components', 'BaseButton.vue'),
    `<script setup lang="ts">
defineProps<{ label: string }>();
</script>
<template><button>{{ label }}</button></template>\n`,
    'utf8'
  );
  writeFileSync(
    join(dir, 'src', 'App.vue'),
    `<script setup lang="ts">
import BaseButton from './components/BaseButton.vue';
</script>
<template><BaseButton label="Save" /></template>\n`,
    'utf8'
  );
  return dir;
}

function getTool(name: string) {
  const tool = V2_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  return tool;
}

afterAll(() => {
  for (const dir of tempDirs) {
    defaultWarmDbPool.close(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Agent-First MCP Features', () => {
  test('all tools declare outputSchema and attach verdict + nextSteps when include_structured=true', async () => {
    const dir = createFixtureProject();
    const mapTool = getTool('map_workspace');
    const structuredTools = V2_TOOLS.filter((t) =>
      ['map_workspace', 'plan_task', 'get_change_impact', 'remember_decision', 'query_decisions'].includes(t.name)
    );
    for (const tool of structuredTools) {
      expect(tool.outputSchema).toBeDefined();
    }
    const res = await mapTool.handler({ workspace_path: dir, view: 'overview', include_structured: true });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent?.verdict).toBe('clean');
    expect(Array.isArray(res.structuredContent?.nextSteps)).toBe(true);
    expect((res.structuredContent?.nextSteps as unknown[]).length).toBeGreaterThan(0);
  });

  test('query_graph supports summary_only and include_fields / exclude_fields', async () => {
    const dir = createFixtureProject();
    await syncWorkspaceV3(dir, { force: true });

    const qg = getTool('query_graph');
    const summaryRes = await qg.handler({
      workspace_path: dir,
      query: 'component_tree',
      direction: 'up',
      target: { file_path: 'src/components/BaseButton.vue' },
      summary_only: true,
      include_structured: true,
    });
    expect(summaryRes.isError).toBeFalsy();
    expect(summaryRes.content[0]?.text).toContain('SUMMARY:');
    expect((summaryRes.structuredContent?.data as { tree?: { children?: unknown[] } }).tree?.children).toEqual([]);

    const fieldsRes = await qg.handler({
      workspace_path: dir,
      query: 'impact',
      target: { file_path: 'src/components/BaseButton.vue' },
      include_fields: ['filePath', 'line'],
      include_structured: true,
    });
    expect(fieldsRes.isError).toBeFalsy();
    const items = (fieldsRes.structuredContent?.data as { items: Array<Record<string, unknown>> }).items;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['filePath', 'line']);
    }
  });

  test('remember_decision and query_decisions persist across force resync and support as_of & invalidation', async () => {
    const dir = createFixtureProject();
    await syncWorkspaceV3(dir, { force: true });

    const rememberTool = getTool('remember_decision');
    const queryTool = getTool('query_decisions');

    const r1 = await rememberTool.handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      decision: 'Keep label prop required',
      reason: 'Accessibility requirement across all forms',
      tags: ['a11y', 'api'],
      include_structured: true,
    });
    expect(r1.isError).toBeFalsy();
    const t1 = ((r1.structuredContent?.data as { stored: { createdAt: string } }).stored).createdAt;

    await new Promise((r) => setTimeout(r, 15));

    const r2 = await rememberTool.handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      decision: 'Allow optional aria-label fallback',
      reason: 'Icon-only buttons need aria-label instead of visible label',
      tags: ['a11y'],
      invalidate_previous: true,
      include_structured: true,
    });
    expect(r2.isError).toBeFalsy();

    // Force resync should preserve decisions table
    await syncWorkspaceV3(dir, { force: true });

    const active = await queryTool.handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      include_structured: true,
    });
    const activeList = (active.structuredContent?.data as { decisions: Array<{ decision: string }> }).decisions;
    expect(activeList.map((d) => d.decision)).toEqual(['Allow optional aria-label fallback']);

    const historical = await queryTool.handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      as_of: t1,
      include_structured: true,
    });
    const histList = (historical.structuredContent?.data as { decisions: Array<{ decision: string }> }).decisions;
    expect(histList.map((d) => d.decision)).toEqual(['Keep label prop required']);
  });

  test('plan_task routes intents and get_change_impact composes risk, affected sites, and decisions', async () => {
    const dir = createFixtureProject();
    await syncWorkspaceV3(dir, { force: true });

    await getTool('remember_decision').handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      decision: 'Shared primitive across checkout',
      reason: 'Avoid breaking prop changes without migration',
    });

    const planRes = await getTool('plan_task').handler({
      workspace_path: dir,
      intent: 'refactor BaseButton label prop',
      target: { file_path: 'src/components/BaseButton.vue' },
      include_structured: true,
    });
    expect(planRes.isError).toBeFalsy();
    const recTools = (planRes.structuredContent?.data as { recommended_tools: Array<{ tool: string }> })
      .recommended_tools;
    expect(recTools[0]?.tool).toBe('get_change_impact');

    const impactRes = await getTool('get_change_impact').handler({
      workspace_path: dir,
      target: { file_path: 'src/components/BaseButton.vue' },
      include_structured: true,
    });
    expect(impactRes.isError).toBeFalsy();
    const impactData = impactRes.structuredContent?.data as {
      verdict: string;
      risk: { level: string; score: number };
      affected: { totalSites: number };
      decisions: Array<{ decision: string }>;
    };
    expect(impactData.verdict).toBe('affected');
    expect(impactData.affected.totalSites).toBeGreaterThan(0);
    expect(impactData.decisions.length).toBe(1);
    expect(impactData.decisions[0]?.decision).toBe('Shared primitive across checkout');
  });

  test('auto-attaches decisions to inspect_file and query_graph(impact)', async () => {
    const dir = createFixtureProject();
    await syncWorkspaceV3(dir, { force: true });

    await getTool('remember_decision').handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      decision: 'Use semantic variant tokens',
      reason: 'Required for theme consistency',
      tags: ['design-system'],
    });

    const inspectRes = await getTool('inspect_file').handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      include_structured: true,
    });
    expect(inspectRes.isError).toBeFalsy();
    expect(inspectRes.content[0]?.text).toContain('Use semantic variant tokens');
    const inspectDecisions = (inspectRes.structuredContent?.data as {
      decisions?: Array<{ decision: string }>;
    }).decisions;
    expect(inspectDecisions?.map((d) => d.decision)).toContain('Use semantic variant tokens');

    const impactGraphRes = await getTool('query_graph').handler({
      workspace_path: dir,
      query: 'impact',
      target: { file_path: 'src/components/BaseButton.vue' },
      include_structured: true,
    });
    expect(impactGraphRes.isError).toBeFalsy();
    expect(impactGraphRes.content[0]?.text).toContain('Use semantic variant tokens');
    const graphDecisions = (impactGraphRes.structuredContent?.data as {
      decisions?: Array<{ decision: string }>;
    }).decisions;
    expect(graphDecisions?.map((d) => d.decision)).toContain('Use semantic variant tokens');
  });

  test('maps tests to components, surfaces affected tests in get_change_impact, and supports explain_component and get_wake_up', async () => {
    const dir = createFixtureProject();
    mkdirSync(join(dir, 'tests'), { recursive: true });
    writeFileSync(
      join(dir, 'tests', 'BaseButton.test.ts'),
      [
        "import { mount } from '@vue/test-utils';",
        "import BaseButton from '../src/components/BaseButton.vue';",
        "test('renders BaseButton', () => {",
        '  const wrapper = mount(BaseButton);',
        '  expect(wrapper.text()).toBeTruthy();',
        '});',
      ].join('\n'),
      'utf8'
    );

    await syncWorkspaceV3(dir, { force: true });
    await getTool('remember_decision').handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      decision: 'Keep BaseButton accessible',
      reason: 'WCAG AA contrast requirement',
    });

    const covRes = await getTool('get_untested_components').handler({
      workspace_path: dir,
      include_covered: true,
      include_structured: true,
    });
    expect(covRes.isError).toBeFalsy();
    const covData = covRes.structuredContent?.data as {
      summary: { totalComponents: number; coveredCount: number; untestedCount: number };
      items: Array<{ relPath: string; status: string }>;
    };
    expect(covData.summary.coveredCount).toBe(1);
    expect(covData.summary.untestedCount).toBeGreaterThanOrEqual(1);
    expect(covData.items.find((i) => i.relPath === 'src/components/BaseButton.vue')?.status).toBe('covered');

    const impactRes = await getTool('get_change_impact').handler({
      workspace_path: dir,
      target: { file_path: 'src/components/BaseButton.vue' },
      include_structured: true,
    });
    const impactTests = (impactRes.structuredContent?.data as {
      affected: { tests: Array<{ testRelPath: string; status: string }> };
    }).affected.tests;
    expect(impactTests.some((t) => t.testRelPath === 'tests/BaseButton.test.ts' && t.status === 'covered')).toBe(
      true
    );

    const explainRes = await getTool('explain_component').handler({
      workspace_path: dir,
      file_path: 'src/components/BaseButton.vue',
      include_structured: true,
    });
    expect(explainRes.isError).toBeFalsy();
    expect(explainRes.content[0]?.text).toContain('PROPS:');
    expect(explainRes.content[0]?.text).toContain('label');
    expect(explainRes.content[0]?.text).toContain('DEPENDENTS:');
    const explainData = explainRes.structuredContent?.data as {
      contract: { props: Array<{ name: string }> };
      usage: { directDependents: number };
      tests: Array<{ testRelPath: string }>;
      decisions: Array<{ decision: string }>;
    };
    expect(explainData.contract.props.some((p) => p.name === 'label')).toBe(true);
    expect(explainData.usage.directDependents).toBeGreaterThan(0);
    expect(explainData.tests.some((t) => t.testRelPath === 'tests/BaseButton.test.ts')).toBe(true);
    expect(explainData.decisions.some((d) => d.decision === 'Keep BaseButton accessible')).toBe(true);

    const wakeRes = await getTool('get_wake_up').handler({
      workspace_path: dir,
      include_structured: true,
    });
    expect(wakeRes.isError).toBeFalsy();
    const wakeData = wakeRes.structuredContent?.data as {
      frameworks: string[];
      activeDecisions: Array<{ decision: string }>;
    };
    expect(wakeData.frameworks.length).toBeGreaterThan(0);
    expect(wakeData.activeDecisions.some((d) => d.decision === 'Keep BaseButton accessible')).toBe(true);
  });

  test('resolves Nuxt 4 ~/ -> app/ alias and mountSuspended/h() rendering in get_untested_components', async () => {
    const dir = createFixtureProject();
    mkdirSync(join(dir, 'app', 'components'), { recursive: true });
    mkdirSync(join(dir, 'test', 'nuxt'), { recursive: true });
    writeFileSync(
      join(dir, 'app', 'components', 'DocsEditor.vue'),
      '<script setup lang="ts">\ndefineProps<{ title: string }>();\n</script>\n<template><div>{{ title }}</div></template>\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'test', 'nuxt', 'docs-editor.spec.ts'),
      [
        "import { h } from 'vue';",
        "import { mountSuspended } from '@nuxt/test-utils/runtime';",
        "import DocsEditor from '~/components/DocsEditor.vue';",
        "test('renders DocsEditor via mountSuspended + h()', async () => {",
        "  const wrapper = await mountSuspended({ render: () => h(DocsEditor, { title: 'Hi' }) });",
        "  expect(wrapper.text()).toContain('Hi');",
        '});',
      ].join('\n'),
      'utf8'
    );

    await syncWorkspaceV3(dir, { force: true });
    const covRes = await getTool('get_untested_components').handler({
      workspace_path: dir,
      file_path: 'app/components/DocsEditor.vue',
      include_covered: true,
      include_structured: true,
    });
    expect(covRes.isError).toBeFalsy();
    const covData = covRes.structuredContent?.data as {
      items: Array<{ relPath: string; status: string; tests: Array<{ testRelPath: string; status: string }> }>;
    };
    const item = covData.items.find((i) => i.relPath === 'app/components/DocsEditor.vue');
    expect(item?.status).toBe('covered');
    expect(item?.tests[0]?.testRelPath).toBe('test/nuxt/docs-editor.spec.ts');
  });

  test('omits undefined fields in query_graph include_fields text output and reports aggregate search_code telemetry', async () => {
    const dir = createFixtureProject();
    await syncWorkspaceV3(dir, { force: true });

    const graphRes = await getTool('query_graph').handler({
      workspace_path: dir,
      query: 'impact',
      target: { file_path: 'src/components/BaseButton.vue' },
      include_fields: ['relPath', 'line', 'snippet'],
    });
    expect(graphRes.isError).toBeFalsy();
    const graphText = graphRes.content[0]?.text ?? '';
    expect(graphText).toContain('RESULTS (');
    expect(graphText).not.toContain('undefined');

    const searchRes = await getTool('search_code').handler({
      workspace_path: dir,
      kind: 'component_usage',
      query: 'BaseButton',
      aggregate_only: true,
    });
    expect(searchRes.isError).toBeFalsy();
    expect(searchRes.telemetry?.itemsFound).toBeGreaterThan(0);
  });

  test('excludes Next.js API route.tsx and /api/ handlers from get_untested_components and routes Indonesian audit intent in plan_task', async () => {
    const dir = createFixtureProject();
    mkdirSync(join(dir, 'app', 'api', 'auth', 'saml'), { recursive: true });
    mkdirSync(join(dir, 'app', 'api', 'stripe', 'webhook'), { recursive: true });
    mkdirSync(join(dir, 'app', 'dashboard'), { recursive: true });
    writeFileSync(
      join(dir, 'app', 'api', 'auth', 'saml', 'route.tsx'),
      'export async function POST() { return new Response("ok"); }\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'app', 'api', 'stripe', 'webhook', 'invoice-payment-failed.tsx'),
      'export function InvoiceEmail() { return <div>Failed</div>; }\n',
      'utf8'
    );
    writeFileSync(
      join(dir, 'app', 'dashboard', 'page.tsx'),
      'export default function DashboardPage() { return <main>Dashboard</main>; }\n',
      'utf8'
    );

    await syncWorkspaceV3(dir, { force: true });
    const covRes = await getTool('get_untested_components').handler({
      workspace_path: dir,
      include_structured: true,
    });
    expect(covRes.isError).toBeFalsy();
    const covItems = (covRes.structuredContent?.data as {
      items: Array<{ relPath: string }>;
    }).items;
    const relPaths = covItems.map((i) => i.relPath);
    expect(relPaths).toContain('app/dashboard/page.tsx');
    expect(relPaths).not.toContain('app/api/auth/saml/route.tsx');
    expect(relPaths).not.toContain('app/api/stripe/webhook/invoice-payment-failed.tsx');

    const planRes = await getTool('plan_task').handler({
      workspace_path: dir,
      intent: 'audit komponen yang paling berisiko jika prop-nya diubah dan cek coverage test-nya',
      include_structured: true,
    });
    expect(planRes.isError).toBeFalsy();
    const planData = planRes.structuredContent?.data as {
      intentCategory: string;
      recommended_tools: Array<{ tool: string; args: Record<string, unknown> }>;
    };
    expect(planData.intentCategory).toBe('change_impact_and_refactor');
    expect(planData.recommended_tools[0]?.tool).toBe('map_workspace');
    expect(planData.recommended_tools.some((s) => s.tool === 'get_untested_components')).toBe(true);
  });

  test('trims large omissions and get_change_impact affected lists to fit max_bytes instead of failing', () => {
    const bigOmissions = Array.from({ length: 30 }, (_, idx) => ({
      code: 'DYNAMIC_SPREAD' as const,
      reason: `Dynamic prop spread at caller ${idx}`,
      filePath: `/repo/apps/web/components/Caller${idx}.tsx`,
      line: idx + 10,
      snippet: `<Button {...props} data-idx="${idx}" className="very-long-class-name-for-budget-testing-${idx}" />`,
    }));
    const bigComponents = Array.from({ length: 80 }, (_, idx) => ({
      filePath: `/repo/apps/web/components/Component${idx}.tsx`,
      line: idx + 1,
      symbolName: 'Button',
      reason: `Rendered with prop loading in Component${idx} (${'x'.repeat(120)})`,
    }));

    const env = createQueryEnvelope({
      scope: '/repo/packages/ui/src/button.tsx',
      verification: 'graph',
      data: {
        verdict: 'affected',
        risk: { level: 'high', score: 0.7, factors: ['many dependents'] },
        affected: {
          totalSites: 100,
          components: bigComponents,
          routes: [],
          stateConsumers: [],
          tests: [],
        },
        decisions: [],
      },
      omissions: bigOmissions,
    });

    const fitted = fitEnvelopeResponseToBudget(
      env,
      'text',
      (e) =>
        `CHANGE IMPACT: ${e.data.affected.components.length} components, ${e.omissions.length} omissions`,
      { maxBytes: 16384, includeStructured: true }
    );
    expect(fitted.isError).toBeFalsy();
    const fittedData = fitted.structuredContent?.data as {
      affected: { components: unknown[] };
    };
    expect(fittedData.affected.components.length).toBeLessThan(80);
  });

  test('classifies kebab-case Vue components mounted via PascalCase (@vue/test-utils) as covered and surfaces decisions in query_graph summary_only', async () => {
    const dir = createFixtureProject();
    writeFileSync(
      join(dir, 'src', 'components', 'v-button.vue'),
      `<template><button>{{ kind }}</button></template>\n<script setup lang="ts">\ndefineProps<{ kind?: string }>();\n</script>\n`
    );
    writeFileSync(
      join(dir, 'src', 'components', 'v-button.test.ts'),
      `import { shallowMount } from '@vue/test-utils';\nimport VButton from './v-button.vue';\ntest('renders', () => { const w = shallowMount(VButton); expect(w.exists()).toBe(true); });\n`
    );
    await syncWorkspaceV3(dir, { force: true });

    const covRes = await getTool('get_untested_components').handler({
      workspace_path: dir,
      file_path: 'src/components/v-button.vue',
      include_covered: true,
      include_structured: true,
    });
    expect(covRes.isError).toBeFalsy();
    const covData = covRes.structuredContent?.data as {
      items: Array<{ relPath: string; status: string }>;
    };
    expect(covData.items.find((i) => i.relPath === 'src/components/v-button.vue')?.status).toBe(
      'covered'
    );

    await getTool('remember_decision').handler({
      workspace_path: dir,
      file_path: 'src/components/v-button.vue',
      decision: 'Keep kind prop backwards-compatible',
      reason: 'Used across 50+ views',
      tags: ['contract'],
    });

    const summaryGraph = await getTool('query_graph').handler({
      workspace_path: dir,
      query: 'impact',
      target: { file_path: 'src/components/v-button.vue' },
      summary_only: true,
    });
    expect(summaryGraph.isError).toBeFalsy();
    const summaryText = summaryGraph.content[0]?.text ?? '';
    expect(summaryText).toContain('SUMMARY: query=impact');
    expect(summaryText).toContain('DECISIONS (1):');
    expect(summaryText).toContain('Keep kind prop backwards-compatible');
  });

  test('reports uncapped pagination.total in explain_component directDependents when >50 impact sites exist', async () => {
    const dir = createFixtureProject();
    writeFileSync(
      join(dir, 'src', 'components', 'v-button.vue'),
      `<template><button><slot /></button></template>\n<script setup lang="ts">\ndefineProps<{ kind?: string }>();\n</script>\n`
    );
    for (let i = 0; i < 55; i += 1) {
      writeFileSync(
        join(dir, 'src', 'components', `Consumer${i}.vue`),
        `<template><VButton kind="primary" /></template>\n<script setup lang="ts">\nimport VButton from './v-button.vue';\n</script>\n`
      );
    }
    await syncWorkspaceV3(dir, { force: true });

    const expRes = await getTool('explain_component').handler({
      workspace_path: dir,
      file_path: 'src/components/v-button.vue',
      resolve_types: false,
      include_structured: true,
    });
    expect(expRes.isError).toBeFalsy();
    const expData = expRes.structuredContent?.data as {
      usage: { directDependents: number };
      risk: { factors: string[] };
    };
    expect(expData.usage.directDependents).toBeGreaterThanOrEqual(55);
    expect(expData.risk.factors.some((f) => f.includes(`${expData.usage.directDependents} dependent impact site(s)`))).toBe(true);
  });

  test('supports direction="incoming" in call_hierarchy for arrow-function composables and rejects invalid direction', async () => {
    const dir = createFixtureProject();
    mkdirSync(join(dir, 'src', 'composables'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'composables', 'useCurrentUser.ts'),
      `export const useCurrentUser = () => ({ id: 'u1' });\n`
    );
    writeFileSync(
      join(dir, 'src', 'components', 'HeaderBar.vue'),
      `<template><div>{{ user.id }}</div></template>\n<script setup lang="ts">\nimport { useCurrentUser } from '../composables/useCurrentUser';\nconst user = useCurrentUser();\n</script>\n`
    );
    await syncWorkspaceV3(dir, { force: true });

    const incomingRes = await getTool('query_graph').handler({
      workspace_path: dir,
      query: 'call_hierarchy',
      target: { file_path: 'src/composables/useCurrentUser.ts', symbol: 'useCurrentUser' },
      direction: 'incoming',
      include_structured: true,
    });
    expect(incomingRes.isError).toBeFalsy();
    const items = (incomingRes.structuredContent?.data as { items: Array<{ relPath: string }> }).items;
    expect(items.some((item) => item.relPath === 'src/components/HeaderBar.vue')).toBe(true);

    const badRes = await getTool('query_graph').handler({
      workspace_path: dir,
      query: 'call_hierarchy',
      target: { file_path: 'src/composables/useCurrentUser.ts', symbol: 'useCurrentUser' },
      direction: 'sideways',
    });
    expect(badRes.isError).toBe(true);
    expect(badRes.content[0]?.text ?? '').toContain('VALIDATION_ERROR');
  });

  test('does not report unrequested categories as resolved during filtered health snapshot diff and auto-paginates get_untested_components', async () => {
    const dir = createFixtureProject();
    for (let i = 0; i < 45; i += 1) {
      writeFileSync(
        join(dir, 'src', 'components', `ExtraWidget${i}.vue`),
        `<template><div>${i}</div></template>\n`
      );
    }
    await syncWorkspaceV3(dir, { force: true });

    const saveRes = await getTool('map_workspace').handler({
      workspace_path: dir,
      view: 'health',
      snapshot: 'save',
      snapshot_label: 'filtered-test',
    });
    expect(saveRes.isError).toBeFalsy();

    const diffRes = await getTool('map_workspace').handler({
      workspace_path: dir,
      view: 'health',
      snapshot: 'diff',
      snapshot_label: 'filtered-test',
      categories: ['couplingHotspots'],
      include_structured: true,
    });
    expect(diffRes.isError).toBeFalsy();
    const diff = (
      diffRes.structuredContent?.data as {
        health: {
          diff: {
            unusedComponents: { before: number; after: number; resolved: string[] };
          };
        };
      }
    ).health.diff;
    expect(diff.unusedComponents.after).toBe(diff.unusedComponents.before);
    expect(diff.unusedComponents.resolved).toEqual([]);

    const untestedRes = await getTool('get_untested_components').handler({
      workspace_path: dir,
      include_covered: true,
      limit: 50,
    });
    expect(untestedRes.isError).toBeFalsy();
    expect(untestedRes.content[0]?.text ?? '').toContain('TEST COVERAGE:');
  });

  test('auto-trims untypedVueScripts/directStorageAccess in health view and usage lists in explain_component to fit default max_bytes', () => {
    const untypedVueScripts = Array.from({ length: 245 }, (_, i) => ({
      relPath: `resources/js/Components/Deep/Nested/Folder/ComponentItem${i}.vue`,
      packageKey: 'root',
      lineCount: 120 + i,
      scriptLines: 40,
      reason: 'Missing lang="ts" on <script setup>',
    }));
    const directStorageAccess = Array.from({ length: 30 }, (_, i) => ({
      relPath: `resources/js/Composables/useStorage${i}.js`,
      packageKey: 'root',
      line: 10 + i,
      api: 'localStorage.getItem',
    }));
    const healthEnv = createQueryEnvelope({
      scope: { packageKey: 'root' },
      verification: 'graph',
      workspaceRevision: 'rev:1:test',
      data: {
        view: 'health',
        health: {
          unusedComponents: [],
          unusedExports: [],
          orphanFiles: [],
          couplingHotspots: [],
          circularDependencies: [],
          stateCouplingHotspots: [],
          extractionCandidates: [],
          duplicateCandidates: [],
          templateClones: [],
          untypedVueScripts,
          directStorageAccess,
        },
      },
      omissions: [],
      diagnostics: [],
    });
    const healthRes = fitEnvelopeResponseToBudget(
      healthEnv,
      'text',
      (e) => `HEALTH: untyped=${(e.data.health as { untypedVueScripts: unknown[] }).untypedVueScripts.length}`,
      { maxBytes: 32768, includeStructured: true }
    );
    expect(Buffer.byteLength(JSON.stringify(healthRes), 'utf8')).toBeLessThanOrEqual(32768);
    const healthDiags = (healthRes.structuredContent?.diagnostics as Array<{ code: string }>) ?? [];
    expect(healthDiags.some((d) => d.code === 'BUDGET_AUTO_PAGINATED')).toBe(true);

    const ancestors = Array.from({ length: 60 }, (_, i) => ({
      filePath: `resources/js/Pages/FeatureGroup${i}/VeryLongComponentPageName${i}.vue`,
      componentName: `VeryLongComponentPageName${i}`,
      isPage: true,
    }));
    const routes = Array.from({ length: 60 }, (_, i) => ({
      path: `/admin/feature-group-${i}/very-long-route-segment-${i}/edit`,
      filePath: `resources/js/Pages/FeatureGroup${i}/VeryLongComponentPageName${i}.vue`,
    }));
    const explainEnv = createQueryEnvelope({
      scope: { packageKey: 'root' },
      verification: 'semantic',
      workspaceRevision: 'rev:1:test',
      data: {
        verdict: 'affected',
        filePath: 'resources/js/Layouts/AuthenticatedLayout.vue',
        packageKey: 'root',
        framework: 'vue',
        renderBoundary: 'client',
        boundaryDirective: null,
        contract: { props: [], emits: [], models: [], slots: [], renderedComponents: [] },
        usage: {
          directDependents: 60,
          ancestors,
          children: [],
          routes,
          stateDependencies: [],
        },
        tests: [],
        decisions: [],
        risk: { level: 'high', factors: ['60 dependent impact site(s)'] },
      },
      omissions: [],
      diagnostics: [],
    });
    const explainRes = fitEnvelopeResponseToBudget(
      explainEnv,
      'text',
      (e) => `EXPLAIN: dependents=${(e.data.usage as { directDependents: number }).directDependents}`,
      { maxBytes: 16384, includeStructured: true }
    );
    expect(Buffer.byteLength(JSON.stringify(explainRes), 'utf8')).toBeLessThanOrEqual(16384);
    const trimmedUsage = (explainRes.structuredContent?.data as { usage: { directDependents: number; ancestors: unknown[]; routes: unknown[] } }).usage;
    expect(trimmedUsage.directDependents).toBe(60);
    expect(trimmedUsage.ancestors.length).toBeLessThan(60);
    const explainDiags = (explainRes.structuredContent?.diagnostics as Array<{ code: string }>) ?? [];
    expect(explainDiags.some((d) => d.code === 'BUDGET_AUTO_PAGINATED')).toBe(true);
  });
});
