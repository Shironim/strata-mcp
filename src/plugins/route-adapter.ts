import { scanRoutes } from '../engine/routes';
import type { RouteFramework } from '../contracts/types';
import type { RouteEntry } from './types';

const ROUTE_TYPE_MAP: Record<string, RouteEntry['routeType']> = {
  page: 'page',
  api: 'api',
  layout: 'layout',
  error: 'error',
  loading: 'loading',
};

export async function scanRoutesAsEntries(
  packageRoot: string,
  frameworkHint?: RouteFramework
): Promise<RouteEntry[]> {
  const manifest = await scanRoutes({ targetPath: packageRoot, frameworkHint });
  return manifest.routes.map((route) => ({
    urlPath: route.path,
    filePath: route.filePath,
    routeType: ROUTE_TYPE_MAP[route.type] ?? 'page',
    params: route.params.map((p) => p.name),
    ...(route.handlers ? { handlers: route.handlers } : {}),
    ...(route.layouts ? { layoutChain: route.layouts } : {}),
  }));
}
