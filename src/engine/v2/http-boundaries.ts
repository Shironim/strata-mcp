import type { Database } from 'bun:sqlite';
import { safeJsonParse } from './service-context';

export interface OutboundHttpPayload {
  client?: string;
  url?: string;
  method?: string;
  isDynamicMethod?: boolean;
}

export interface BoundaryBackendTargetHint {
  endpoint: string;
  method: string;
  filePath: string;
  relPath: string;
}

export function extractHttpMethodFromCall(
  rawContent: string,
  startOffset: number,
  endOffset: number,
  payloadMethod?: string
): string {
  if (payloadMethod && typeof payloadMethod === 'string') {
    return payloadMethod.toUpperCase();
  }
  const snippet = rawContent.slice(startOffset, endOffset);
  const literalMatch = /\bmethod\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)['"`]/i.exec(snippet);
  if (literalMatch) return literalMatch[1].toUpperCase();
  if (/\bmethod\s*:/i.test(snippet)) return 'DYNAMIC';
  return 'GET';
}

export function normalizeHttpUrl(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/^['"`]|['"`]$/g, '')
    .replace(/\$\{([^}]+)\}/g, (_, expr: string) => {
      let inner = expr.trim();
      for (let i = 0; i < 4; i++) {
        const callMatch = /^[A-Za-z_$][A-Za-z0-9_$.]*\(\s*([^,()]+(?:\([^()]*\))?)\s*\)$/.exec(inner);
        if (!callMatch) break;
        inner = callMatch[1]!.trim();
      }
      const leaf = inner.split('.').pop() ?? 'param';
      const cleaned = leaf.replace(/[^a-zA-Z0-9_]/g, '');
      return `:${cleaned || 'param'}`;
    });
}

/**
 * Builds an O(1)-query cached API route matcher for resolving outbound HTTP calls
 * against indexed Nitro/Next/SvelteKit/Astro API routes in the workspace.
 */
export function createApiRouteMatcher(
  db: Database
): (rawUrl: string, method: string) => BoundaryBackendTargetHint | undefined {
  const apiRoutes = db
    .query(
      `SELECT r.url_path, r.handlers_json, f.path AS file_path, f.rel_path
       FROM routes r
       JOIN files f ON f.id = r.file_id
       WHERE r.route_type = 'api'`
    )
    .all() as Array<{
    url_path: string;
    handlers_json: string | null;
    file_path: string;
    rel_path: string;
  }>;

  if (apiRoutes.length === 0) {
    return () => undefined;
  }

  return (rawUrl: string, method: string): BoundaryBackendTargetHint | undefined => {
    const cleanUrl = rawUrl.split('?')[0]!.replace(/\/+$/, '') || '/';
    if (!cleanUrl.startsWith('/')) return undefined;
    const upperMethod = method.toUpperCase();

    const matchesMethod = (handlersJson: string | null): boolean => {
      if (upperMethod === 'DYNAMIC') return true;
      if (!handlersJson) return true;
      const handlers = safeJsonParse<string[]>(handlersJson, []);
      return handlers.length === 0 || handlers.includes('ALL') || handlers.includes(upperMethod);
    };

    // 1. Exact path match
    for (const r of apiRoutes) {
      const normRoute = r.url_path.replace(/\/+$/, '') || '/';
      if (normRoute === cleanUrl && matchesMethod(r.handlers_json)) {
        return {
          endpoint: r.url_path,
          method: upperMethod,
          filePath: r.file_path,
          relPath: r.rel_path,
        };
      }
    }

    // 2. Parameterized Nitro/Next API route match (e.g. /api/users/[id] or /api/docs/[...slug])
    const urlSegs = cleanUrl.split('/').filter(Boolean);
    for (const r of apiRoutes) {
      if (!matchesMethod(r.handlers_json)) continue;
      const routeSegs = r.url_path.split('/').filter(Boolean);
      const hasCatchAll = routeSegs.some((s) => s.startsWith('[...'));
      if (!hasCatchAll && routeSegs.length !== urlSegs.length) continue;
      let matched = true;
      for (let i = 0; i < routeSegs.length; i++) {
        const rs = routeSegs[i]!;
        if (rs.startsWith('[...')) break;
        if (rs.startsWith('[')) continue;
        if (rs !== urlSegs[i]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return {
          endpoint: r.url_path,
          method: upperMethod,
          filePath: r.file_path,
          relPath: r.rel_path,
        };
      }
    }
    return undefined;
  };
}
