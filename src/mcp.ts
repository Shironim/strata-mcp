#!/usr/bin/env bun
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import './plugins';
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
import {
  getActiveEngineRuntime,
  resolveMonorepoScope,
  resolveRealOrExistingAncestor,
  runWithEngineRuntime,
  type EngineRuntimeContainer,
  type WorkspaceSyncCoordinator,
} from './engine/v2';
import { enforceResponseLimit } from './tools/context-budget';
import {
  canonicalizePath,
  findMonorepoRoot,
  findProjectRoot,
  isBroadOrHomeDirectory,
  isPathWithinPrefix,
  runWithRequestAllowedRoot,
  runWithRequestProjectRoot,
} from './engine/path-resolver';
import { parseSourceRef } from './engine/v2/source-ref';
import { WorkspaceRootRequiredError } from './engine/v2';
import { formatToolError } from './tools/v2/formatter';
import type { ToolTelemetryHint } from './tools/types';

export { TOOLS, findTool } from './tools';

export {
  parseSafePositiveInt,
  parseStringList,
  parseAliasMapInput,
  normalizeAuditTarget,
  VALID_AUDIT_TARGETS,
} from './engine/path-resolver';

export function extractItemsFound(
  response: any,
  telemetryHint?: ToolTelemetryHint
): number | undefined {
  if (response?.isError) return 0;
  return telemetryHint?.itemsFound ?? response?.telemetry?.itemsFound;
}

export function extractSourceBytes(
  response: any,
  telemetryHint?: ToolTelemetryHint
): number | undefined {
  if (response?.isError) return undefined;
  const hint = telemetryHint ?? (response?.telemetry as ToolTelemetryHint | undefined);
  return typeof hint?.sourceBytes === 'number' && hint.sourceBytes > 0
    ? hint.sourceBytes
    : undefined;
}

export interface StrataMcpSessionOptions {
  supervisor?: AnalysisSupervisor;
  runtime?: EngineRuntimeContainer;
  syncCoordinator?: WorkspaceSyncCoordinator;
  daemonSession?: boolean;
  sessionId?: string;
  clientCwd?: string;
  allowedRoot?: string;
}

const MAX_RESOURCE_JSON_BYTES = 64 * 1024;

export function createMcpServer(options: StrataMcpSessionOptions = {}): Server {
  const runtime = options.runtime ?? getActiveEngineRuntime();
  const runner = options.supervisor ?? new AnalysisSupervisor({ runtime });
  const syncCoordinator = options.syncCoordinator ?? runtime.syncCoordinator;
  const isDaemonSession = Boolean(options.daemonSession);
  const explicitClientCwd = options.clientCwd?.trim() || undefined;
  const sessionClientCwd = explicitClientCwd ?? process.cwd();
  const sessionAllowedRoot = options.allowedRoot?.trim() || process.env.STRATA_ALLOWED_ROOT?.trim() || undefined;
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
  let rootsRefreshFailed = false;
  let rootsSyncInFlight: Promise<string[]> | undefined;
  let connectionRoot: string | undefined;

  const isPathInsideRoot = (candidatePath: string, rootDir: string): boolean => {
    const absPath = resolveRealOrExistingAncestor(candidatePath);
    const absRoot = resolveRealOrExistingAncestor(rootDir);
    return isPathWithinPrefix(absPath, absRoot);
  };

  const assertWithinAllowedRoot = (candidatePath: string | undefined, label = 'Workspace'): void => {
    if (sessionAllowedRoot && candidatePath && !isPathInsideRoot(candidatePath, sessionAllowedRoot)) {
      throw new Error(`PATH_TRAVERSAL_DENIED: ${label} '${candidatePath}' escapes configured root '${sessionAllowedRoot}'.`);
    }
  };

  const extractTargetPathHint = (args: Record<string, unknown>): string | undefined => {
    if (typeof args.file_path === 'string' && args.file_path.trim()) return args.file_path.trim();
    const target = args.target;
    if (target && typeof target === 'object' && typeof (target as { file_path?: unknown }).file_path === 'string') {
      const f = ((target as { file_path: string }).file_path).trim();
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
        rootsRefreshFailed = false;
        if (warmup && clientRoots[0] && !isBroadOrHomeDirectory(clientRoots[0])) {
          void syncCoordinator.warmupInBackground(clientRoots[0]);
        }
        return clientRoots;
      })
      .catch(() => {
        rootsRefreshFailed = true;
        return clientRoots;
      })
      .finally(() => {
        rootsSyncInFlight = undefined;
      });
    return rootsSyncInFlight;
  };

  const ensureClientRoots = async (): Promise<string[]> => {
    if (rootsSyncInFlight) {
      return await rootsSyncInFlight;
    }
    if ((rootsLoadedOnce && !rootsRefreshFailed) || !server.getClientCapabilities()?.roots) {
      return clientRoots;
    }
    return await refreshClientRoots(false);
  };

  server.oninitialized = () => {
    if (server.getClientCapabilities()?.roots) {
      void refreshClientRoots(true);
    } else if (!isBroadOrHomeDirectory(sessionClientCwd)) {
      void syncCoordinator.warmupInBackground(sessionClientCwd);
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
    const rootHint = roots.length === 1 ? roots[0] : (roots.length === 0 ? (connectionRoot ?? sessionAllowedRoot) : undefined);
    assertWithinAllowedRoot(rootHint);
    const qIdx = request.params.uri.indexOf('?');
    if (qIdx !== -1) {
      const wsParam = new URLSearchParams(request.params.uri.slice(qIdx + 1)).get('workspace')?.trim();
      assertWithinAllowedRoot(wsParam || undefined, 'Resource workspace');
    }
    const res = await runWithEngineRuntime(runtime, () =>
      runWithRequestAllowedRoot(sessionAllowedRoot, () =>
        runWithRequestProjectRoot(rootHint, () =>
          readStrataResource(request.params.uri, rootHint, { allowGlobalFallback: false })
        )
      )
    );
    return {
      ...res,
      contents: res.contents.map((item) => {
        if (item.mimeType !== 'application/json' || typeof item.text !== 'string') return item;
        if (Buffer.byteLength(item.text, 'utf8') <= MAX_RESOURCE_JSON_BYTES) return item;
        const bounded = enforceResponseLimit(
          { content: [{ type: 'text', text: item.text }] },
          MAX_RESOURCE_JSON_BYTES
        );
        return {
          ...item,
          text: bounded.content[0]?.text ?? item.text,
        };
      }),
    };
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => listStrataPrompts());
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const roots = await ensureClientRoots();
    const rootHint = roots.length === 1 ? roots[0] : (roots.length === 0 ? (connectionRoot ?? sessionAllowedRoot) : undefined);
    assertWithinAllowedRoot(rootHint);
    const promptWsArg =
      request.params.arguments?.workspace_path?.trim() || request.params.arguments?.root?.trim();
    assertWithinAllowedRoot(promptWsArg || undefined, 'Prompt workspace');
    return await runWithEngineRuntime(runtime, () =>
      runWithRequestAllowedRoot(sessionAllowedRoot, () =>
        runWithRequestProjectRoot(rootHint, () =>
          getStrataPrompt(request.params.name, request.params.arguments, rootHint, { allowGlobalFallback: false })
        )
      )
    );
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(({ name, description, inputSchema, outputSchema, annotations, _meta }) => ({
      name,
      description,
      inputSchema,
      ...(outputSchema ? { outputSchema } : {}),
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
      typeof args.workspace_path === 'string' && args.workspace_path.trim() ? args.workspace_path.trim() : undefined;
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
            `Multiple MCP workspace roots are active (${roots.join(', ')}) and no "workspace_path" argument was provided. Pass { workspace_path: "<active-workspace-root>" }.`
          );
        }
      } else {
        requestRootHint = connectionRoot ?? explicitClientCwd;
      }
    }

    if (!requestRootHint && sessionAllowedRoot) {
      requestRootHint = sessionAllowedRoot;
    }

    if (sessionAllowedRoot && requestRootHint && !isPathInsideRoot(requestRootHint, sessionAllowedRoot)) {
      const deniedMsg = `PATH_TRAVERSAL_DENIED: Workspace '${requestRootHint}' escapes configured root '${sessionAllowedRoot}'.`;
      return enforceResponseLimit(
        { isError: true, content: [{ type: 'text', text: deniedMsg }] },
        resolveEffectiveToolMaxBytes(name, args)
      );
    }
    if (sessionAllowedRoot && pathHint) {
      const candidateTarget = isAbsolute(pathHint)
        ? pathHint
        : resolve(requestRootHint ?? sessionAllowedRoot, pathHint);
      if (!isPathInsideRoot(candidateTarget, sessionAllowedRoot)) {
        const deniedMsg = `PATH_TRAVERSAL_DENIED: Target path '${pathHint}' escapes configured root '${sessionAllowedRoot}'.`;
        return enforceResponseLimit(
          { isError: true, content: [{ type: 'text', text: deniedMsg }] },
          resolveEffectiveToolMaxBytes(name, args)
        );
      }
    }

    if (ambiguousMultiRootError) {
      const errorResp = formatToolError(ambiguousMultiRootError);
      return enforceResponseLimit(errorResp, resolveEffectiveToolMaxBytes(name, args));
    }

    if (!tool) {
      const errorMsg = `Unknown tool name: ${name}. Available tools: ${TOOLS.map((t) => t.name).join(', ')}.`;
      const fallbackRoot = explicitRoot ?? requestRootHint ?? sessionClientCwd;
      const publicResponse = enforceResponseLimit(
        { isError: true, content: [{ type: 'text', text: errorMsg }] },
        resolveEffectiveToolMaxBytes(name, args)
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
    const wantsStructured = Boolean(args.include_structured) || hasUiResource || Boolean(tool?.outputSchema);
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

    StrataTelemetry.recordToolCall(
      {
        event: 'tool_call_started',
        tool: name,
        trace_id: traceId,
        session_id: sessionId,
        duration_ms: 0,
        input: args,
        status: 'started',
      },
      explicitRoot ?? requestRootHint ?? sessionClientCwd
    );

    return await runWithTelemetryStage(async () => {
      try {
        const response = await runWithRequestAllowedRoot(sessionAllowedRoot, () =>
          runWithRequestProjectRoot(requestRootHint, () =>
            runner.run(name, args, requestRootHint, extra?.signal, onProgress)
          )
        );
        const durationMs = Math.round(performance.now() - startTime);

        if (!response?.isError) {
          const rawResolvedRoot = explicitRoot ?? response?.projectRoot;
          if (rawResolvedRoot) {
            const normalizedRoot = resolveMonorepoScope(rawResolvedRoot, sessionAllowedRoot).workspaceRoot;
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
              syncCoordinator.startWatching(normalizedRoot);
            }
          }
        }

        const effectiveRoot =
          response?.projectRoot ?? explicitRoot ?? requestRootHint ?? sessionClientCwd;
        const { projectRoot: _workerRoot, telemetry: telemetryHint, ...cleanResponse } = response;
        const itemsFound = extractItemsFound(cleanResponse, telemetryHint);
        const sourceBytes = extractSourceBytes(cleanResponse, telemetryHint);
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

        const rawVerification = cleanResponse?.structuredContent?.verification;
        const verificationTier =
          (typeof rawVerification === 'string'
            ? rawVerification
            : (rawVerification as { tier?: string } | undefined)?.tier) ??
          firstText?.match(/VERIFICATION:\s*tier=([a-z-]+)/i)?.[1] ??
          firstText?.match(/"verification"\s*:\s*"([a-z-]+)"/i)?.[1];
        const telemetryMetrics = {
          ...(itemsFound !== undefined ? { items_found: itemsFound } : {}),
          ...(sourceBytes !== undefined ? { source_bytes: sourceBytes } : {}),
        };
        StrataTelemetry.recordToolResponse(
          {
            event: isFinalError ? 'tool_call_failed' : 'tool_call_completed',
            tool: name,
            trace_id: traceId,
            session_id: sessionId,
            duration_ms: durationMs,
            input: args,
            status: isFinalError ? 'error' : 'success',
            ...(verificationTier ? { domain: { verification_tier: verificationTier } } : {}),
            ...(Object.keys(telemetryMetrics).length > 0 ? { metrics: telemetryMetrics } : {}),
            ...(isFinalError
              ? {
                  error: {
                    code: errCode ?? 'HANDLER_ERROR',
                    message: firstText ? (firstText.trim().split('\n')[0] ?? '').slice(0, 256) : 'Tool error',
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
        const fallbackRoot = explicitRoot ?? requestRootHint ?? sessionClientCwd;
        const errorResponse = enforceResponseLimit(
          { isError: true, content: [{ type: 'text', text: `[INTERNAL_ERROR] ${errorMsg}` }] },
          resolveEffectiveToolMaxBytes(name, args)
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
    if (!isDaemonSession) {
      await runner.close();
    }
    await originalClose();
  };

  return server;
}

export async function runLocalStdioMcpServer(): Promise<void> {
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

export async function startMcpServer(options: { noDaemon?: boolean; daemonWorker?: boolean } = {}): Promise<void> {
  if (options.daemonWorker || process.argv.includes('--daemon-worker')) {
    const { runStrataDaemonServer } = await import('./daemon/daemon-server');
    await runStrataDaemonServer<AnalysisSupervisor>({
      createSupervisor: (runtime) => new AnalysisSupervisor({ runtime, ownsRuntime: false }),
      createServer: createMcpServer,
    });
    return;
  }

  const disableDaemon =
    Boolean(options.noDaemon) ||
    process.argv.includes('--no-daemon') ||
    process.env.STRATA_NO_DAEMON === '1';

  if (disableDaemon) {
    await runLocalStdioMcpServer();
    return;
  }

  const { runStrataDaemonProxy } = await import('./daemon/daemon-proxy');
  await runStrataDaemonProxy({
    fallbackServe: () => runLocalStdioMcpServer(),
  });
}

if (import.meta.main) {
  startMcpServer().catch((err) => {
    console.error('Failed to start strata-mcp server:', err);
    process.exit(1);
  });
}
