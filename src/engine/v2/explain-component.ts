import { canonicalizePath } from '../path-resolver';
import { createQueryEnvelope, type QueryEnvelope } from './contracts';
import { queryDecisions, type DecisionRecord } from './decisions';
import { inspectFile } from './file-inspection-service';
import { queryGraph } from './graph-query-service';
import { findTestsForFiles, type TestReferenceItem } from './test-mapping';
import { mapWorkspace } from './workspace-map-service';

export interface ExplainComponentOptions {
  workspaceRoot: string;
  path: string;
  resolveTypes?: boolean;
  expectedRevision?: string;
}

export interface ExplainComponentData {
  verdict: 'clean' | 'affected';
  filePath: string;
  packageKey: string;
  framework: string;
  renderBoundary: string;
  boundaryDirective: string | null;
  contract: {
    props: Array<{ name: string; type: string; required: boolean }>;
    emits: string[];
    models: Array<{ name: string; type?: string; required: boolean }>;
    slots: string[];
    renderedComponents: string[];
  };
  usage: {
    directDependents: number;
    ancestors: Array<{ filePath: string; componentName: string; isPage: boolean }>;
    children: Array<{ filePath: string; componentName: string }>;
    routes: Array<{ path: string; filePath: string }>;
    stateDependencies: Array<{ symbolName: string; filePath: string; line: number; isWriteAccess?: boolean }>;
  };
  tests: TestReferenceItem[];
  decisions: DecisionRecord[];
  risk: {
    level: 'low' | 'medium' | 'high';
    factors: string[];
  };
}

/**
 * Composite Component Explainer:
 * Combines component contract (props/emits/slots), upstream usage/routes,
 * state dependencies, test coverage, and architectural decisions in one call.
 */
export async function explainComponent(
  options: ExplainComponentOptions
): Promise<QueryEnvelope<ExplainComponentData>> {
  const absRoot = canonicalizePath(options.workspaceRoot);

  const inspectEnv = await inspectFile({
    workspaceRoot: absRoot,
    path: options.path,
    sections: ['contract', 'boundaries'],
    resolveTypes: options.resolveTypes ?? true,
    expectedRevision: options.expectedRevision,
  });

  const targetFile = inspectEnv.data.filePath;

  const [impactEnv, treeEnv, stateEnv, routesEnv, tests] = await Promise.all([
    queryGraph({
      workspaceRoot: absRoot,
      query: 'impact',
      target: { file: targetFile },
      limit: 50,
    }).catch(() => null),
    queryGraph({
      workspaceRoot: absRoot,
      query: 'componentTree',
      target: { file: targetFile },
      direction: 'both',
      limit: 30,
    }).catch(() => null),
    queryGraph({
      workspaceRoot: absRoot,
      query: 'stateFlow',
      target: { file: targetFile },
      limit: 30,
    }).catch(() => null),
    mapWorkspace({
      workspaceRoot: absRoot,
      view: 'routes',
      limit: 200,
    }).catch(() => null),
    findTestsForFiles(absRoot, [targetFile]).catch(() => [] as TestReferenceItem[]),
  ]);

  const impactItems = impactEnv?.data.items ?? [];
  const totalDirectDependents = impactEnv?.pagination?.total ?? impactItems.length;
  const ancestors = (treeEnv?.data.tree?.ancestors ?? []).map((a) => ({
    filePath: a.filePath,
    componentName: a.componentName,
    isPage: a.isPage,
  }));
  const children = (treeEnv?.data.tree?.children ?? []).map((c) => ({
    filePath: c.filePath,
    componentName: c.componentName,
  }));

  const relatedFiles = new Set<string>([targetFile]);
  for (const item of impactItems) relatedFiles.add(item.filePath);
  for (const anc of ancestors) relatedFiles.add(anc.filePath);

  const affectedRoutes = (routesEnv?.data.routes ?? [])
    .filter((r) => relatedFiles.has(r.filePath) || relatedFiles.has(r.relPath))
    .map((r) => ({ path: r.urlPath, filePath: r.filePath }));

  const stateDependencies = (stateEnv?.data.items ?? []).map((s) => ({
    symbolName: s.targetName ?? s.ownerName ?? s.snippet,
    filePath: s.filePath,
    line: s.line,
    ...(s.isWriteAccess !== undefined ? { isWriteAccess: s.isWriteAccess } : {}),
  }));

  const decisions =
    inspectEnv.data.decisions ??
    queryDecisions({ workspaceRoot: absRoot, file: targetFile, limit: 10 }).data.decisions;

  const factors: string[] = [];
  if (totalDirectDependents > 0) factors.push(`${totalDirectDependents} dependent impact site(s)`);
  if (affectedRoutes.length > 0) factors.push(`${affectedRoutes.length} route(s) reachable`);
  if (tests.length === 0) factors.push('no direct component tests found');
  if (inspectEnv.omissions.length > 0) factors.push(`${inspectEnv.omissions.length} omission(s)`);

  const riskLevel: 'low' | 'medium' | 'high' =
    totalDirectDependents >= 8 || affectedRoutes.length >= 3 || inspectEnv.omissions.length >= 2
      ? 'high'
      : totalDirectDependents > 0 || affectedRoutes.length > 0 || tests.length === 0
        ? 'medium'
        : 'low';

  return createQueryEnvelope({
    scope: targetFile,
    verification: inspectEnv.verification,
    workspaceRevision: inspectEnv.workspaceRevision,
    data: {
      verdict: impactItems.length > 0 || affectedRoutes.length > 0 ? 'affected' : 'clean',
      filePath: targetFile,
      packageKey: inspectEnv.data.packageKey,
      framework: inspectEnv.data.framework,
      renderBoundary: inspectEnv.data.renderBoundary,
      boundaryDirective: inspectEnv.data.boundaryDirective,
      contract: {
        props: (inspectEnv.data.contract?.props ?? []).map((p) => ({
          name: p.name,
          type: p.type,
          required: p.required,
        })),
        emits: inspectEnv.data.contract?.emits ?? [],
        models: (inspectEnv.data.contract?.models ?? []).map((m) => ({
          name: m.name,
          ...(m.type ? { type: m.type } : {}),
          required: m.required,
        })),
        slots: inspectEnv.data.contract?.slots ?? [],
        renderedComponents: inspectEnv.data.contract?.renderedComponents ?? [],
      },
      usage: {
        directDependents: totalDirectDependents,
        ancestors,
        children,
        routes: affectedRoutes,
        stateDependencies,
      },
      tests,
      decisions,
      risk: {
        level: riskLevel,
        factors,
      },
    },
    omissions: inspectEnv.omissions,
    diagnostics: inspectEnv.diagnostics,
  });
}
