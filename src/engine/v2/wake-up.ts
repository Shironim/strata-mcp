import { canonicalizePath } from '../path-resolver';
import { createQueryEnvelope, type QueryEnvelope } from './contracts';
import { queryDecisions } from './decisions';
import { mapWorkspace } from './workspace-map-service';

export interface WakeUpOptions {
  workspaceRoot: string;
  maxDecisions?: number;
  maxRoutes?: number;
}

export interface WakeUpData {
  verdict: 'clean' | 'affected';
  workspaceRoot: string;
  frameworks: string[];
  packages: Array<{ packageKey: string; framework: string; router: string; fileCount: number; routeCount: number }>;
  totals: {
    packages: number;
    files: number;
    symbols: number;
    routes: number;
  };
  topRoutes: Array<{ path: string; filePath: string }>;
  activeDecisions: Array<{ id: number; targetKey: string; decision: string; tags: string[] }>;
  warnings: string[];
}

/**
 * Compact ~300-token session orientation service:
 * Summarizes packages, frameworks, top routes, active architectural decisions, and warnings.
 */
export async function getWakeUp(options: WakeUpOptions): Promise<QueryEnvelope<WakeUpData>> {
  const absRoot = canonicalizePath(options.workspaceRoot);
  const maxDecisions = Math.max(1, Math.min(options.maxDecisions ?? 8, 25));
  const maxRoutes = Math.max(1, Math.min(options.maxRoutes ?? 10, 30));

  const [overviewEnv, routesEnv, decisionsEnv] = await Promise.all([
    mapWorkspace({ workspaceRoot: absRoot, view: 'overview' }),
    mapWorkspace({ workspaceRoot: absRoot, view: 'routes', limit: maxRoutes }).catch(() => null),
    Promise.resolve(queryDecisions({ workspaceRoot: absRoot, limit: maxDecisions })),
  ]);

  const packages = (overviewEnv.data.packages ?? []).map((p) => ({
    packageKey: p.packageKey,
    framework: p.framework,
    router: p.router,
    fileCount: p.fileCount,
    routeCount: p.routeCount,
  }));

  const frameworks = Array.from(new Set(packages.map((p) => p.framework).filter(Boolean)));
  const topRoutes = (routesEnv?.data.routes ?? []).slice(0, maxRoutes).map((r) => ({
    path: r.urlPath,
    filePath: r.relPath,
  }));
  const activeDecisions = decisionsEnv.data.decisions.map((d) => ({
    id: d.id,
    targetKey: d.targetKey,
    decision: d.decision,
    tags: d.tags,
  }));

  const warnings: string[] = [];
  if (overviewEnv.omissions.length > 0) {
    warnings.push(`${overviewEnv.omissions.length} workspace omission(s)`);
  }
  if (overviewEnv.diagnostics.length > 0) {
    warnings.push(`${overviewEnv.diagnostics.length} workspace diagnostic(s)`);
  }

  return createQueryEnvelope({
    scope: absRoot,
    verification: overviewEnv.verification,
    workspaceRevision: overviewEnv.workspaceRevision,
    data: {
      verdict: warnings.length > 0 ? 'affected' : 'clean',
      workspaceRoot: absRoot,
      frameworks,
      packages,
      totals: overviewEnv.data.totals ?? {
        packages: packages.length,
        files: packages.reduce((acc, p) => acc + p.fileCount, 0),
        symbols: 0,
        routes: topRoutes.length,
      },
      topRoutes,
      activeDecisions,
      warnings,
    },
    omissions: overviewEnv.omissions,
    diagnostics: overviewEnv.diagnostics,
  });
}
