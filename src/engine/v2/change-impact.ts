import { createQueryEnvelope, type QueryEnvelope } from './contracts';
import { queryDecisions, type DecisionRecord } from './decisions';
import { queryGraph } from './graph-query-service';
import { findTestsForFiles, type TestReferenceItem } from './test-mapping';
import { mapWorkspace } from './workspace-map-service';
import { canonicalizePath } from '../path-resolver';

export interface ChangeImpactOptions {
  workspaceRoot: string;
  target: {
    symbolId?: string;
    file?: string;
    symbol?: string;
    member?: string;
  };
  maxDepth?: number;
  expectedRevision?: string;
}

export interface ChangeImpactData {
  verdict: 'clean' | 'affected' | 'blocked';
  risk: {
    level: 'low' | 'medium' | 'high';
    score: number;
    factors: string[];
  };
  affected: {
    totalSites: number;
    components: Array<{ filePath: string; line: number; symbolName?: string; reason?: string }>;
    routes: Array<{ path: string; filePath: string }>;
    stateConsumers: Array<{ filePath: string; line: number; symbolName?: string }>;
    tests: TestReferenceItem[];
  };
  decisions: DecisionRecord[];
}

export async function getChangeImpact(
  options: ChangeImpactOptions
): Promise<QueryEnvelope<ChangeImpactData>> {
  const absRoot = canonicalizePath(options.workspaceRoot);

  const [impactEnv, treeEnv, stateEnv, routesEnv] = await Promise.all([
    queryGraph({
      workspaceRoot: absRoot,
      query: 'impact',
      target: options.target,
      scope: options.maxDepth ? { maxDepth: options.maxDepth } : undefined,
      limit: 100,
      expectedRevision: options.expectedRevision,
    }),
    queryGraph({
      workspaceRoot: absRoot,
      query: 'componentTree',
      target: options.target,
      direction: 'up',
      limit: 50,
    }).catch(() => null),
    queryGraph({
      workspaceRoot: absRoot,
      query: 'stateFlow',
      target: options.target,
      limit: 50,
    }).catch(() => null),
    mapWorkspace({
      workspaceRoot: absRoot,
      view: 'routes',
      limit: 200,
    }).catch(() => null),
  ]);

  const impactItems = impactEnv.data.items ?? [];
  const treeItems = treeEnv?.data.items ?? [];
  const stateItems = stateEnv?.data.items ?? [];

  const affectedFiles = new Set<string>();
  if (options.target.file) affectedFiles.add(options.target.file);
  for (const item of impactItems) {
    if (item.filePath) affectedFiles.add(item.filePath);
  }
  for (const item of treeItems) {
    if (item.filePath) affectedFiles.add(item.filePath);
  }

  const allRoutes = routesEnv?.data.routes ?? [];
  const affectedRoutes = allRoutes
    .filter((r) => affectedFiles.has(r.filePath) || affectedFiles.has(r.relPath))
    .map((r) => ({ path: r.urlPath, filePath: r.filePath }));

  const components = impactItems.map((item) => ({
    filePath: item.filePath,
    line: item.line,
    ...(item.ownerName ? { symbolName: item.ownerName } : item.targetName ? { symbolName: item.targetName } : {}),
    ...(item.snippet ? { reason: item.snippet } : {}),
  }));

  const stateConsumers = stateItems.map((item) => ({
    filePath: item.filePath,
    line: item.line,
    ...(item.ownerName ? { symbolName: item.ownerName } : item.targetName ? { symbolName: item.targetName } : {}),
  }));

  const [decisionsEnv, affectedTests] = await Promise.all([
    Promise.resolve(
      queryDecisions({
        workspaceRoot: absRoot,
        symbolId: options.target.symbolId,
        file: options.target.file,
        symbol: options.target.symbol,
        limit: 20,
      })
    ),
    findTestsForFiles(absRoot, affectedFiles).catch(() => [] as TestReferenceItem[]),
  ]);

  const factors: string[] = [];
  let rawScore = 0;
  if (impactItems.length > 0) {
    rawScore += Math.min(0.45, impactItems.length * 0.05);
    factors.push(`${impactItems.length} direct/transitive impact site(s)`);
  }
  if (affectedRoutes.length > 0) {
    rawScore += Math.min(0.25, affectedRoutes.length * 0.08);
    factors.push(`${affectedRoutes.length} route entrypoint(s) affected`);
  }
  if (impactEnv.omissions.length > 0) {
    rawScore += Math.min(0.25, impactEnv.omissions.length * 0.1);
    factors.push(`${impactEnv.omissions.length} dynamic omission(s) require manual review`);
  }
  if (stateConsumers.length > 0) {
    rawScore += Math.min(0.15, stateConsumers.length * 0.04);
    factors.push(`${stateConsumers.length} state flow dependency site(s)`);
  }

  const score = Math.min(1, Number(rawScore.toFixed(2)));
  const level: 'low' | 'medium' | 'high' =
    score >= 0.6 || impactEnv.omissions.length >= 2
      ? 'high'
      : score >= 0.25 || impactItems.length > 0
        ? 'medium'
        : 'low';

  const verdict: 'clean' | 'affected' | 'blocked' =
    impactItems.length > 0 || impactEnv.omissions.length > 0 || affectedRoutes.length > 0
      ? 'affected'
      : 'clean';

  return createQueryEnvelope({
    scope: impactEnv.scope,
    verification: impactEnv.verification,
    workspaceRevision: impactEnv.workspaceRevision,
    data: {
      verdict,
      risk: { level, score, factors },
      affected: {
        totalSites: impactItems.length,
        components,
        routes: affectedRoutes,
        stateConsumers,
        tests: affectedTests,
      },
      decisions: decisionsEnv.data.decisions,
    },
    omissions: impactEnv.omissions,
    diagnostics: impactEnv.diagnostics,
  });
}
