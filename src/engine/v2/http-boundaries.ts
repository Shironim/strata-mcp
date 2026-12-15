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
  if (literalMatch?.[1]) return literalMatch[1].toUpperCase();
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

  interface ParsedApiRoute {
    urlPath: string;
    normRoute: string;
    handlersJson: string | null;
    filePath: string;
    relPath: string;
    routeSegs: string[];
    hasCatchAll: boolean;
    hasOptionalCatchAll: boolean;
    staticCount: number;
  }

  const isOptionalCatchAllSeg = (seg: string): boolean =>
    seg.startsWith('[[...') && seg.endsWith(']]');
  const isRequiredCatchAllSeg = (seg: string): boolean =>
    seg.startsWith('[...') && seg.endsWith(']');
  const isDynamicParamSeg = (seg: string): boolean =>
    !isOptionalCatchAllSeg(seg) &&
    !isRequiredCatchAllSeg(seg) &&
    ((seg.startsWith('[') && seg.endsWith(']')) || (seg.startsWith(':') && seg.length > 1));

  const parsedRoutes: ParsedApiRoute[] = apiRoutes.map((r) => {
    const normRoute = r.url_path.replace(/\/+$/, '') || '/';
    const routeSegs = normRoute.split('/').filter(Boolean);
    let hasRequiredCatchAll = false;
    let hasOptionalCatchAll = false;
    let staticCount = 0;
    for (const seg of routeSegs) {
      if (isOptionalCatchAllSeg(seg)) hasOptionalCatchAll = true;
      else if (isRequiredCatchAllSeg(seg)) hasRequiredCatchAll = true;
      else if (!isDynamicParamSeg(seg)) staticCount++;
    }
    return {
      urlPath: r.url_path,
      normRoute,
      handlersJson: r.handlers_json,
      filePath: r.file_path,
      relPath: r.rel_path,
      routeSegs,
      hasCatchAll: hasRequiredCatchAll || hasOptionalCatchAll,
      hasOptionalCatchAll,
      staticCount,
    };
  });

  const parameterizedRoutes = [...parsedRoutes].sort((a, b) => {
    if (a.hasCatchAll !== b.hasCatchAll) return a.hasCatchAll ? 1 : -1;
    if (b.staticCount !== a.staticCount) return b.staticCount - a.staticCount;
    if (b.routeSegs.length !== a.routeSegs.length) return b.routeSegs.length - a.routeSegs.length;
    if (a.hasOptionalCatchAll !== b.hasOptionalCatchAll) return a.hasOptionalCatchAll ? 1 : -1;
    return a.normRoute.localeCompare(b.normRoute);
  });

  const matchRouteSegments = (routeSegs: readonly string[], urlSegs: readonly string[]): boolean => {
    const uLen = urlSegs.length;
    let prev = new Array<boolean>(uLen + 1).fill(false);
    prev[0] = true;

    for (let r = 0; r < routeSegs.length; r++) {
      const rs = routeSegs[r]!;
      const next = new Array<boolean>(uLen + 1).fill(false);
      let anyReachable = false;

      if (isOptionalCatchAllSeg(rs)) {
        let reachable = false;
        for (let u = 0; u <= uLen; u++) {
          if (prev[u]) reachable = true;
          if (reachable) {
            next[u] = true;
            anyReachable = true;
          }
        }
      } else if (isRequiredCatchAllSeg(rs)) {
        let reachable = false;
        for (let u = 0; u <= uLen; u++) {
          if (reachable) {
            next[u] = true;
            anyReachable = true;
          }
          if (prev[u]) reachable = true;
        }
      } else if (isDynamicParamSeg(rs)) {
        for (let u = 0; u < uLen; u++) {
          if (prev[u] && urlSegs[u]!.length > 0) {
            next[u + 1] = true;
            anyReachable = true;
          }
        }
      } else {
        for (let u = 0; u < uLen; u++) {
          if (prev[u] && urlSegs[u] === rs) {
            next[u + 1] = true;
            anyReachable = true;
          }
        }
      }

      if (!anyReachable) return false;
      prev = next;
    }

    return Boolean(prev[uLen]);
  };

  return (rawUrl: string, method: string): BoundaryBackendTargetHint | undefined => {
    const cleanUrl = rawUrl.split('?')[0]!.split('#')[0]!.replace(/\/+$/, '') || '/';
    if (!cleanUrl.startsWith('/')) return undefined;
    const upperMethod = method.toUpperCase();

    const matchesMethod = (handlersJson: string | null): boolean => {
      if (upperMethod === 'DYNAMIC') return true;
      if (!handlersJson) return true;
      const handlers = safeJsonParse<string[]>(handlersJson, []);
      return handlers.length === 0 || handlers.includes('ALL') || handlers.includes(upperMethod);
    };

    // 1. Exact path match
    for (const r of parsedRoutes) {
      if (r.normRoute === cleanUrl && matchesMethod(r.handlersJson)) {
        return {
          endpoint: r.urlPath,
          method: upperMethod,
          filePath: r.filePath,
          relPath: r.relPath,
        };
      }
    }

    // 2. Parameterized Nitro/Next API route match ordered by specificity
    const urlSegs = cleanUrl.split('/').filter(Boolean);
    for (const r of parameterizedRoutes) {
      if (!matchesMethod(r.handlersJson)) continue;
      const routeSegs = r.routeSegs;
      if (!r.hasCatchAll && routeSegs.length !== urlSegs.length) continue;

      if (matchRouteSegments(routeSegs, urlSegs)) {
        return {
          endpoint: r.urlPath,
          method: upperMethod,
          filePath: r.filePath,
          relPath: r.relPath,
        };
      }
    }
    return undefined;
  };
}

export type MatchedApiRouteHint = NonNullable<ReturnType<ReturnType<typeof createApiRouteMatcher>>>;

export interface CallerResolvedEndpoint {
  url: string;
  hint: MatchedApiRouteHint | undefined;
}

/**
 * Resolves 1-hop caller literal `endpointOptions` (`apiEndpoint`, `endpoint`, `url`, `path`,
 * `baseUrl`, `apiBase`) for generic composable `$fetch` wrappers (e.g. `:apiBase:apiEndpoint`).
 */
export function createCallerEndpointResolver(
  db: Database,
  matchApiRoute: (url: string, method: string) => MatchedApiRouteHint | undefined
): (
  rawUrl: string,
  method: string,
  sourceFileId: number,
  relPath: string
) => CallerResolvedEndpoint[] {
  const callerOptionsByFileId = new Map<number, Array<Record<string, string>>>();
  const callerOptionsByName = new Map<string, Array<Record<string, string>>>();
  const callerRows = db
    .query(
      `SELECT target_file_id, target_name, payload_json
       FROM symbol_edges
       WHERE edge_kind = 'calls' AND payload_json LIKE '%endpointOptions%'`
    )
    .all() as Array<{
    target_file_id: number | null;
    target_name: string | null;
    payload_json: string | null;
  }>;

  for (const cr of callerRows) {
    if (!cr.payload_json) continue;
    try {
      const parsed = JSON.parse(cr.payload_json) as { endpointOptions?: Record<string, string> };
      const opts = parsed.endpointOptions;
      if (!opts || typeof opts !== 'object') continue;
      if (cr.target_file_id !== null) {
        const list = callerOptionsByFileId.get(cr.target_file_id) ?? [];
        list.push(opts);
        callerOptionsByFileId.set(cr.target_file_id, list);
      }
      if (cr.target_name) {
        const list = callerOptionsByName.get(cr.target_name) ?? [];
        list.push(opts);
        callerOptionsByName.set(cr.target_name, list);
      }
    } catch {
      // Ignore malformed payload_json
    }
  }

  return (rawUrl: string, method: string, sourceFileId: number, relPath: string): CallerResolvedEndpoint[] => {
    if (!/:(?:apiEndpoint|endpoint|url|path)\b/.test(rawUrl)) return [];
    const baseName = relPath.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '';
    const candidates = [
      ...(callerOptionsByFileId.get(sourceFileId) ?? []),
      ...(baseName ? (callerOptionsByName.get(baseName) ?? []) : []),
    ];
    if (candidates.length === 0) return [];
    const results: CallerResolvedEndpoint[] = [];
    const seenResolved = new Set<string>();
    for (const opts of candidates) {
      let substituted = rawUrl;
      for (const [k, v] of Object.entries(opts)) {
        const escapedKey = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        substituted = substituted.replace(new RegExp(`:${escapedKey}\\b`, 'g'), () => v);
      }
      substituted = substituted.replace(/^:(?:apiBase|baseUrl)(?=\/)/, '');
      if (!substituted.startsWith('/') || seenResolved.has(substituted)) continue;
      seenResolved.add(substituted);
      results.push({ url: substituted, hint: matchApiRoute(substituted, method) });
    }
    return results;
  };
}

export interface WrapperHttpFlowCandidate {
  packageKey: string;
  sourceFileId: number;
  filePath: string;
  relPath: string;
  contentHash: string;
  sourceSymbol: string | null;
  client: string;
  method: string;
  url: string;
  lineNumber: number;
  startOffset: number;
  endOffset: number;
  backendTargetHint: MatchedApiRouteHint | undefined;
}

/**
 * Resolves 1-hop and bounded 2-hop HTTP wrapper calls where a caller invokes a local, imported,
 * or auto-imported function with a positional string/template URL argument (e.g.
 * `apiRequest('/api/sales', { method: 'POST' })`) and the callee's file (or a 1-hop callee of it)
 * contains an `outbound_http` call (e.g. `$fetch` or `fetch`).
 */
export function resolveWrapperHttpFlows(
  db: Database,
  matchApiRoute: (url: string, method: string) => MatchedApiRouteHint | undefined,
  options?: {
    packageKey?: string;
    prefix?: string | null;
    excludeMatcher?: (relPath: string) => boolean;
  }
): WrapperHttpFlowCandidate[] {
  // 1. Identify all files that directly contain an outbound_http call and record their primary client
  const httpFileClient = new Map<number, string>();
  const httpRows = db
    .query(
      `SELECT source_file_id, payload_json
       FROM symbol_edges
       WHERE edge_kind = 'outbound_http'`
    )
    .all() as Array<{ source_file_id: number; payload_json: string | null }>;

  if (httpRows.length === 0) return [];
  for (const row of httpRows) {
    if (httpFileClient.has(row.source_file_id)) continue;
    let client = 'fetch';
    if (row.payload_json) {
      const parsed = safeJsonParse<OutboundHttpPayload>(row.payload_json, {});
      if (parsed.client) client = parsed.client;
    }
    httpFileClient.set(row.source_file_id, client);
  }

  // 2. Build 1-hop file-level `calls` adjacency for bounded 2-hop wrapper resolution
  const callsTargetsByFile = new Map<number, Set<number>>();
  const allCallLinks = db
    .query(
      `SELECT DISTINCT source_file_id, target_file_id
       FROM symbol_edges
       WHERE edge_kind = 'calls'
         AND target_file_id IS NOT NULL
         AND target_file_id != source_file_id`
    )
    .all() as Array<{ source_file_id: number; target_file_id: number }>;

  for (const link of allCallLinks) {
    let set = callsTargetsByFile.get(link.source_file_id);
    if (!set) {
      set = new Set<number>();
      callsTargetsByFile.set(link.source_file_id, set);
    }
    set.add(link.target_file_id);
  }

  const resolveUnderlyingClient = (targetFileId: number): string | null => {
    const direct = httpFileClient.get(targetFileId);
    if (direct) return direct;
    // Bounded 2-hop: targetFileId calls another file that contains outbound_http
    const nextTargets = callsTargetsByFile.get(targetFileId);
    if (nextTargets) {
      for (const hop2 of nextTargets) {
        const hop2Client = httpFileClient.get(hop2);
        if (hop2Client) return hop2Client;
      }
    }
    return null;
  };

  // 3. Query caller `calls` edges carrying `positionalUrl`
  const packageKey = options?.packageKey ?? null;
  const prefix = options?.prefix ?? null;
  const callerRows = db
    .query(
      `SELECT
         p.package_key,
         e.source_file_id,
         e.target_file_id,
         f.path AS file_path,
         f.rel_path,
         f.content_hash,
         s.name AS source_symbol,
         e.target_name,
         e.line_number,
         e.start_offset,
         e.end_offset,
         e.payload_json
       FROM symbol_edges e
       JOIN files f ON f.id = e.source_file_id
       JOIN packages p ON p.id = f.package_id
       LEFT JOIN symbols s ON s.id = e.source_symbol_id
       WHERE e.edge_kind = 'calls'
         AND e.target_file_id IS NOT NULL
         AND e.payload_json LIKE '%positionalUrl%'
         AND (? IS NULL OR p.package_key = ?)
         AND (? IS NULL OR f.rel_path LIKE ? || '%' ESCAPE '!')
       ORDER BY p.package_key ASC, f.rel_path ASC, e.line_number ASC, e.start_offset ASC`
    )
    .all(packageKey, packageKey, prefix, prefix) as Array<{
    package_key: string;
    source_file_id: number;
    target_file_id: number;
    file_path: string;
    rel_path: string;
    content_hash: string;
    source_symbol: string | null;
    target_name: string | null;
    line_number: number;
    start_offset: number;
    end_offset: number;
    payload_json: string | null;
  }>;

  const results: WrapperHttpFlowCandidate[] = [];
  for (const r of callerRows) {
    if (options?.excludeMatcher && options.excludeMatcher(r.rel_path)) continue;
    if (!r.payload_json) continue;
    const underlyingClient = resolveUnderlyingClient(r.target_file_id);
    if (!underlyingClient) continue;

    const parsed = safeJsonParse<{
      positionalUrl?: string;
      positionalMethod?: string;
      isDynamicMethod?: boolean;
    }>(r.payload_json, {});
    if (!parsed.positionalUrl) continue;

    const url = normalizeHttpUrl(parsed.positionalUrl);
    const method = parsed.positionalMethod
      ? parsed.positionalMethod.toUpperCase()
      : parsed.isDynamicMethod
        ? 'DYNAMIC'
        : 'GET';
    const calleeName = r.target_name ?? 'wrapper';
    results.push({
      packageKey: r.package_key,
      sourceFileId: r.source_file_id,
      filePath: r.file_path,
      relPath: r.rel_path,
      contentHash: r.content_hash,
      sourceSymbol: r.source_symbol,
      client: `${calleeName} -> ${underlyingClient}`,
      method,
      url,
      lineNumber: r.line_number,
      startOffset: r.start_offset,
      endOffset: r.end_offset,
      backendTargetHint: matchApiRoute(url, method),
    });
  }

  return results;
}
