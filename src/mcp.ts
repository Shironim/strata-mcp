#!/usr/bin/env bun
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  RootsListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { TOOLS, findTool } from './tools';
import { resolveEffectiveToolMaxBytes } from './tools/v2';
import {
  getStrataPrompt,
  listStrataPrompts,
  listStrataResources,
  listStrataResourceTemplates,
  readStrataResource,
} from './resources-and-prompts';
import { AnalysisSupervisor } from './analysis-supervisor';
import { STRATA_INSTRUCTIONS } from './instructions';
import { STRATA_VERSION } from './version';
import { StrataTelemetry, runWithTelemetryStage } from './engine/telemetry';
import { defaultSyncCoordinator, resolveMonorepoScope } from './engine/v2';
import { enforceResponseLimit } from './engine/context-budget';
import {
  canonicalizePath,
  findMonorepoRoot,
  findProjectRoot,
  isBroadOrHomeDirectory,
  runWithRequestProjectRoot,
} from './engine/path-resolver';
import { parseSourceRef } from './engine/v2/source-ref';
import { WorkspaceRootRequiredError } from './engine/v2';
import { formatToolError } from './tools/v2/formatter';

export { TOOLS, findTool } from './tools';

export {
  parseSafePositiveInt,
  parseStringList,
  parseAliasMapInput,
  normalizeAuditTarget,
  VALID_AUDIT_TARGETS,
} from './engine/path-resolver';

export function extractItemsFound(
  _toolName: string,
  _args: Record<string, unknown>,
  response: any
): number | undefined {
  if (response?.isError) return 0;
  const data = response?.structuredContent?.data;
  if (!data || typeof data !== 'object') return undefined;
  if (Array.isArray(data.items)) return data.items.length;
  if (Array.isArray(data.matches)) return data.matches.length;
  if (Array.isArray(data.packages)) return data.packages.length;
  if (Array.isArray(data.routes)) return data.routes.length;
  if (Array.isArray(data.files)) return data.files.length;
  if (Array.isArray(data.outline)) return data.outline.length;
  if (typeof data.content === 'string') return 1;
  return undefined;
}

export function createMcpServer(): Server {
  const runner = new AnalysisSupervisor();
  const server = new Server(
    {
      name: 'strata',
      version: STRATA_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: STRATA_INSTRUCTIONS,
    }
  );

  let clientRoots: string[] = [];
  let rootsLoadedOnce = false;
  let rootsSyncInFlight: Promise<string[]> | undefined;
  let connectionRoot: string | undefined;

  const isPathInsideRoot = (candidatePath: string, rootDir: string): boolean => {
    const absPath = canonicalizePath(candidatePath);
    const absRoot = canonicalizePath(rootDir);
    return absPath === absRoot || absPath.startsWith(`${absRoot}/`) || absPath.startsWith(`${absRoot}\\`);
  };

  const extractTargetPathHint = (args: Record<string, unknown>): string | undefined => {
    if (typeof args.path === 'string' && args.path.trim()) return args.path.trim();
    const target = args.target;
    if (target && typeof target === 'object' && typeof (target as { file?: unknown }).file === 'string') {
      const f = ((target as { file: string }).file).trim();
      if (f) return f;
    }
    if (typeof args.source_ref === 'string' && args.source_ref.trim()) {
      try {
        return parseSourceRef(args.source_ref).filePath;
      } catch {
        // Ignore malformed source_ref here; service layer will validate and return structured error
      }
    }
    return undefined;
  };

  const parseFileRootUris = (roots: Array<{ uri: string }>): string[] => {
    const parsed: string[] = [];
    const seen = new Set<string>();
    for (const root of roots) {
      if (!root?.uri || !root.uri.startsWith('file:')) continue;
      try {
        const fsPath = canonicalizePath(fileURLToPath(root.uri));
        if (!existsSync(fsPath) || seen.has(fsPath)) continue;
        seen.add(fsPath);
        parsed.push(fsPath);
      } catch {
        // Ignore malformed or non-local file URIs
      }
    }
    return parsed;
  };

  const refreshClientRoots = (warmup = false): Promise<string[]> => {
    if (!server.getClientCapabilities()?.roots) {
      rootsLoadedOnce = true;
      clientRoots = [];
      return Promise.resolve([]);
    }
    if (rootsSyncInFlight) return rootsSyncInFlight;
    rootsSyncInFlight = server
      .listRoots(undefined, { timeout: 3000 })
      .then((res) => {
        clientRoots = parseFileRootUris(res.roots ?? []);
        rootsLoadedOnce = true;
        if (warmup && clientRoots[0] && !isBroadOrHomeDirectory(clientRoots[0])) {
          defaultSyncCoordinator.warmupInBackground(clientRoots[0]);
        }
        return clientRoots;
      })
      .catch(() => clientRoots)
      .finally(() => {
        rootsSyncInFlight = undefined;
      });
    return rootsSyncInFlight;
  };

  const ensureClientRoots = async (): Promise<string[]> => {
    if (rootsSyncInFlight) {
      return await rootsSyncInFlight;
    }
    if (rootsLoadedOnce || !server.getClientCapabilities()?.roots) {
      return clientRoots;
    }
    return await refreshClientRoots(false);
  };

  server.oninitialized = () => {
    if (server.getClientCapabilities()?.roots) {
      void refreshClientRoots(true);
    } else if (!isBroadOrHomeDirectory(process.cwd())) {
      defaultSyncCoordinator.warmupInBackground(process.cwd());
    }
  };
  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    rootsLoadedOnce = false;
    await refreshClientRoots(true);
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => listStrataResources());
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () =>
    listStrataResourceTemplates()
  );
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const roots = await ensureClientRoots();
    const rootHint = roots.length === 1 ? roots[0] : (roots.length === 0 ? connectionRoot : undefined);
    return await runWithRequestProjectRoot(rootHint, () =>
      readStrataResource(request.params.uri, rootHint, { allowGlobalFallback: false })
    );
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => listStrataPrompts());
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const roots = await ensureClientRoots();
    const rootHint = roots.length === 1 ? roots[0] : (roots.length === 0 ? connectionRoot : undefined);
    return await runWithRequestProjectRoot(rootHint, () =>
      getStrataPrompt(request.params.name, request.params.arguments, rootHint, { allowGlobalFallback: false })
    );
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(({ name, description, inputSchema, annotations, _meta }) => ({
      name,
      description,
      inputSchema,
      annotations,
      ...(_meta ? { _meta } : {}),
    })),
  }));

  const MAX_SESSION_ROOTS = 64;
  const sessionRoots = new Map<string, string>();
  const rememberSessionRoot = (sid: string, rootPath: string) => {
    if (sessionRoots.has(sid)) sessionRoots.delete(sid);
    sessionRoots.set(sid, rootPath);
    if (sessionRoots.size > MAX_SESSION_ROOTS) {
      const oldest = sessionRoots.keys().next().value;
      if (oldest !== undefined) sessionRoots.delete(oldest);
    }
  };

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<any> => {
    const name = request.params.name;
    const args =
      request.params.arguments && typeof request.params.arguments === 'object'
        ? (request.params.arguments as Record<string, unknown>)
        : {};
    const startTime = performance.now();
    const tool = findTool(name);

    const traceId =
      args.trace_id || args.traceId
        ? String(args.trace_id || args.traceId)
        : randomUUID().slice(0, 12);
    const sessionId =
      args.session_id || args.sessionId
        ? String(args.session_id || args.sessionId)
        : undefined;
    const roots = await ensureClientRoots();
    const explicitRoot =
      typeof args.root === 'string' && args.root.trim() ? args.root.trim() : undefined;
    const pathHint = extractTargetPathHint(args);

    let requestRootHint: string | undefined = explicitRoot;
    let ambiguousMultiRootError: WorkspaceRootRequiredError | undefined;

    if (!requestRootHint && pathHint && isAbsolute(pathHint)) {
      const absPathHint = canonicalizePath(pathHint);
      const matchingClientRoot = roots.find((r) => isPathInsideRoot(absPathHint, r));
      if (matchingClientRoot) {
        requestRootHint = matchingClientRoot;
      } else if (connectionRoot && isPathInsideRoot(absPathHint, connectionRoot)) {
        requestRootHint = connectionRoot;
      } else if (existsSync(absPathHint)) {
        const discovered = findMonorepoRoot(absPathHint) ?? findProjectRoot(absPathHint);
        if (discovered && !isBroadOrHomeDirectory(discovered)) {
          requestRootHint = discovered;
        }
      }
    }

    if (!requestRootHint && sessionId && sessionRoots.has(sessionId)) {
      requestRootHint = sessionRoots.get(sessionId);
    }

    if (!requestRootHint) {
      if (roots.length === 1) {
        requestRootHint = roots[0];
      } else if (roots.length > 1) {
        if (pathHint && !isAbsolute(pathHint)) {
          const matchingRoots = roots.filter((r) => existsSync(resolve(r, pathHint)));
          if (matchingRoots.length === 1) {
            requestRootHint = matchingRoots[0];
          }
        }
        if (!requestRootHint) {
          ambiguousMultiRootError = new WorkspaceRootRequiredError(
            `Multiple MCP workspace roots are active (${roots.join(', ')}) and no "root" argument was provided. Pass { root: "<active-workspace-root>" }.`
          );
        }
      } else {
        requestRootHint = connectionRoot;
      }
    }

    if (ambiguousMultiRootError) {
      const errorResp = formatToolError(ambiguousMultiRootError);
      return enforceResponseLimit(errorResp, resolveEffectiveToolMaxBytes(name, args));
    }

    if (!tool) {
      const errorMsg = `Unknown tool name: ${name}. Available tools: ${TOOLS.map((t) => t.name).join(', ')}.`;
      const fallbackRoot = explicitRoot ?? requestRootHint ?? process.cwd();
      const publicResponse = enforceResponseLimit(
        { isError: true, content: [{ type: 'text', text: errorMsg }] },
        args.max_bytes as number | undefined
      );
      StrataTelemetry.recordToolResponse(
        {
          event: 'tool_call_failed',
          tool: name,
          trace_id: traceId,
          session_id: sessionId,
          duration_ms: Math.round(performance.now() - startTime),
          input: args,
          status: 'error',
          error: { code: 'UNKNOWN_TOOL', message: errorMsg },
        },
        publicResponse,
        fallbackRoot
      );
      return publicResponse;
    }

    const hasUiResource = Boolean((tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri);
    const wantsStructured = Boolean(args.include_structured) || hasUiResource;
    const progressToken = (request.params as { _meta?: { progressToken?: string | number } } | undefined)
      ?._meta?.progressToken;
    const onProgress =
      progressToken !== undefined && typeof extra?.sendNotification === 'function'
        ? (progress: number, total?: number, message?: string) => {
            void extra
              .sendNotification({
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress,
                  ...(total !== undefined ? { total } : {}),
                  ...(message ? { message } : {}),
                },
              })
              .catch(() => {});
          }
        : undefined;

    return await runWithTelemetryStage(async () => {
      try {
        const response = await runWithRequestProjectRoot(requestRootHint, () =>
          runner.run(name, args, requestRootHint, extra?.signal, onProgress)
        );
        const durationMs = Math.round(performance.now() - startTime);

        if (!response?.isError) {
          const rawResolvedRoot = explicitRoot ?? response?.projectRoot;
          if (rawResolvedRoot) {
            const normalizedRoot = resolveMonorepoScope(rawResolvedRoot).workspaceRoot;
            if (sessionId) {
              rememberSessionRoot(sessionId, normalizedRoot);
            } else if (roots.length === 0 && (explicitRoot || !connectionRoot)) {
              const isSubdirOfCurrent =
                Boolean(connectionRoot) &&
                normalizedRoot !== connectionRoot &&
                (normalizedRoot.startsWith(`${connectionRoot}/`) ||
                  normalizedRoot.startsWith(`${connectionRoot}\\`));
              if (!isSubdirOfCurrent) {
                connectionRoot = normalizedRoot;
              }
            }
            if (existsSync(join(normalizedRoot, '.strata', 'graph.db'))) {
              defaultSyncCoordinator.startWatching(normalizedRoot);
            }
          }
        }

        const effectiveRoot =
          response?.projectRoot ?? explicitRoot ?? requestRootHint ?? process.cwd();
        const { projectRoot: _workerRoot, ...cleanResponse } = response;
        const itemsFound = extractItemsFound(name, args, cleanResponse);
        const isHandlerError = Boolean(cleanResponse?.isError);

        const transportResponse = (() => {
          if (
            !wantsStructured &&
            !isHandlerError &&
            cleanResponse.structuredContent &&
            Array.isArray(cleanResponse.content) &&
            cleanResponse.content.length > 0
          ) {
            const { structuredContent: _omitted, ...withoutStructured } = cleanResponse;
            return withoutStructured;
          }
          return cleanResponse;
        })();

        const finalResponse = enforceResponseLimit(
          transportResponse,
          resolveEffectiveToolMaxBytes(name, args)
        );
        const isFinalError = isHandlerError || Boolean(finalResponse?.isError);
        const errCode = (cleanResponse?.structuredContent?.error as { code?: string } | undefined)
          ?.code;
        const firstText = Array.isArray(finalResponse?.content)
          ? finalResponse.content.find((c: any) => typeof c.text === 'string')?.text
          : undefined;

        StrataTelemetry.recordToolResponse(
          {
            event: isFinalError ? 'tool_call_failed' : 'tool_call_completed',
            tool: name,
            trace_id: traceId,
            session_id: sessionId,
            duration_ms: durationMs,
            input: args,
            status: isFinalError ? 'error' : 'success',
            ...(itemsFound !== undefined ? { metrics: { items_found: itemsFound } } : {}),
            ...(isFinalError
              ? {
                  error: {
                    code: errCode ?? 'HANDLER_ERROR',
                    message: firstText ? firstText.trim().split('\n')[0].slice(0, 256) : 'Tool error',
                  },
                }
              : {}),
          },
          finalResponse,
          effectiveRoot
        );

        return finalResponse;
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const fallbackRoot = explicitRoot ?? requestRootHint ?? process.cwd();
        const errorResponse = enforceResponseLimit(
          { isError: true, content: [{ type: 'text', text: `[INTERNAL_ERROR] ${errorMsg}` }] },
          args.max_bytes as number | undefined
        );
        StrataTelemetry.recordToolResponse(
          {
            event: 'tool_call_failed',
            tool: name,
            trace_id: traceId,
            session_id: sessionId,
            duration_ms: Math.round(performance.now() - startTime),
            input: args,
            status: 'error',
            error: { code: 'INTERNAL_ERROR', message: errorMsg },
          },
          errorResponse,
          fallbackRoot
        );
        return errorResponse;
      }
    });
  });

  const originalClose = server.close.bind(server);
  server.close = async () => {
    await runner.close();
    await originalClose();
  };

  return server;
}

export async function startMcpServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  await server.connect(transport);
}

if (import.meta.main) {
  startMcpServer().catch((err) => {
    console.error('Failed to start strata-mcp server:', err);
    process.exit(1);
  });
}
