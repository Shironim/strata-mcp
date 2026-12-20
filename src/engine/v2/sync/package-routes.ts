import { getDefaultPluginRegistry } from '../../../contracts/plugin-registry';
import type { RouteFramework, RouteInfo, RouteManifestResult } from '../../../contracts/types';
import { computeRouteSummaries, extractRouteParams, scanRoutes } from '../../routes';
import { resolveProjectOwnership } from '../../project-ownership';
import type { WorkspacePackageInfo } from '../workspace-packages';

const KNOWN_ROUTE_FRAMEWORKS = new Set<RouteFramework>([
  'nuxt',
  'vue-router',
  'sveltekit',
  'astro',
  'next-app',
  'next-pages',
  'react-router',
  'angular-router',
  'inertia',
]);

/**
 * Scans routes for a single workspace package, preferring the owning `FrameworkPlugin.scanPackageRoutes`
 * hook and falling back to `scanRoutes` for non-plugin routers (e.g. Inertia).
 */
export async function scanPackageRouteManifest(
  pkg: WorkspacePackageInfo,
  files: string[] = []
): Promise<RouteManifestResult> {
  const plugin = pkg.router ? getDefaultPluginRegistry().getByRouter(pkg.router) : undefined;

  if (plugin?.scanPackageRoutes) {
    const entries = await plugin.scanPackageRoutes(pkg.rootPath, files);
    const framework: RouteFramework =
      pkg.router && KNOWN_ROUTE_FRAMEWORKS.has(pkg.router as RouteFramework)
        ? (pkg.router as RouteFramework)
        : 'unknown';
    const routes: RouteInfo[] = entries.map((entry) => ({
      path: entry.urlPath,
      filePath: entry.filePath,
      type: entry.routeType,
      framework,
      params: extractRouteParams(entry.urlPath),
      ...(entry.handlers ? { handlers: entry.handlers } : {}),
      ...(entry.layoutChain ? { layouts: entry.layoutChain } : {}),
    }));
    const summaries = computeRouteSummaries(routes);
    return {
      projectContext: resolveProjectOwnership(pkg.rootPath),
      framework,
      baseDirectory: pkg.rootPath,
      totalRoutes: routes.length,
      summaries,
      routes,
      viewMode: routes.length > 40 ? 'summary' : 'full',
    };
  }

  return scanRoutes({ targetPath: pkg.rootPath });
}
