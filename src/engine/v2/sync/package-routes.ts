import { getDefaultPluginRegistry } from '../../../contracts/plugin-registry';
import type { FrontendFrameworkId } from '../../../contracts/plugin-types';
import type { RouteFramework, RouteInfo, RouteManifestResult } from '../../../types';
import { computeRouteSummaries, extractRouteParams, scanRoutes } from '../../routes';
import { resolveProjectOwnership } from '../../project-ownership';
import type { WorkspacePackageInfo } from '../workspace-packages';

const ROUTER_TO_PLUGIN: Record<string, FrontendFrameworkId> = {
  nuxt: 'vue',
  'vue-router': 'vue',
  sveltekit: 'svelte',
  astro: 'astro',
  'next-app': 'react',
  'next-pages': 'react',
  'react-router': 'react',
};

const ROUTER_TO_ROUTE_FRAMEWORK: Record<string, RouteFramework> = {
  nuxt: 'nuxt',
  'vue-router': 'vue-router',
  sveltekit: 'sveltekit',
  astro: 'astro',
  'next-app': 'next-app',
  'next-pages': 'next-pages',
  'react-router': 'react-router',
  inertia: 'inertia',
};

/**
 * Scans routes for a single workspace package, preferring the owning `FrameworkPlugin.scanPackageRoutes`
 * hook and falling back to `scanRoutes` for non-plugin routers (e.g. Inertia).
 */
export async function scanPackageRouteManifest(
  pkg: WorkspacePackageInfo,
  files: string[] = []
): Promise<RouteManifestResult> {
  const pluginId = pkg.router ? ROUTER_TO_PLUGIN[pkg.router] : undefined;
  const plugin = pluginId ? getDefaultPluginRegistry().getById(pluginId) : undefined;

  if (plugin?.scanPackageRoutes) {
    const entries = await plugin.scanPackageRoutes(pkg.rootPath, files);
    const framework: RouteFramework =
      (pkg.router ? ROUTER_TO_ROUTE_FRAMEWORK[pkg.router] : undefined) ?? 'unknown';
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
