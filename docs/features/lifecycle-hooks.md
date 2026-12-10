# Lifecycle Hooks and Analysis Execution

## Generated Post-Write Hook

`src/cli/templates.ts` owns `STRATA_POST_WRITE_HOOK` and `STRATA_OPENCODE_PLUGIN`.
`src/cli/mcp-configs.ts` generates harness-specific configuration; `src/cli/commands/init.ts` (`strata init`, supporting `--harness <id[,id]>`) installs the selected artifacts:

- **Antigravity:** Scaffolds `.agents/hooks.json` (`strata-autosync` namespace, `PostToolUse` running `./hooks/strata-post-write.sh --antigravity`), `.agents/hooks/strata-post-write.sh`, `.agents/rules/strata-frontend.md` (or `strata-ts.md` for non-UI TS repos), and `.agents/skills/use-strata/SKILL.md` (without creating `.gemini/` or a dead local `.agents/mcp.json`). Because Antigravity IDE/CLI only load MCP servers globally, `strata init` prints manual setup instructions for `~/.gemini/antigravity/mcp_config.json` and `~/.gemini/antigravity-cli/mcp_config.json`.
- **Claude Code:** Configures `.claude/settings.json` (`hooks.PostToolUse` with `$CLAUDE_PROJECT_DIR` and non-Git subdirectory `cwd` anchoring, `--claude` mode with empty `stdout`), `.claude/hooks/strata-post-write.sh`, `.claude/skills/use-strata/SKILL.md`, `.claude/commands/use-strata.md`, and `.mcp.json`.
- **OpenAI Codex CLI:** Configures `.codex/hooks.json` (`hooks.PostToolUse` matching `Write|Edit|MultiEdit|apply_patch|...` without `Bash`, `--codex` mode with empty `stdout`), `.codex/hooks/strata-post-write.sh`, `.codex/skills/use-strata/SKILL.md`, and `.codex/config.toml` (`[mcp_servers.strata]`).
- **OpenCode v2:** Configures `opencode.json` (`mcp.strata`), `.opencode/skills/use-strata/SKILL.md`, and `.opencode/plugins/strata-autosync.ts` (`export default { id, setup(ctx) }` with `ctx.tool.hook('execute.after', ...)` and `__health_probe__` guard, auto-migrating legacy `opencode/hooks.json`, `opencode/skills/`, and singular `.opencode/plugin/strata-autosync.ts`).

`strata-post-write.sh` anchors `WORKSPACE_ROOT` to the script location, parses polymorphic payloads (`toolCall.args`, `tool_input`, and `apply_patch` headers), checks indexed source and manifest extensions (`*.ts`, `*.vue`, `package.json`, `tsconfig*.json`, `jsconfig*.json`, `vite.config.*`, `nuxt.config.*`, `next.config.*`, `svelte.config.*`, `astro.config.*`, `pnpm-workspace.yaml`), records internal coverage events (`synced`, `coalesced`, `skipped_non_indexed_file`, `skipped_missing_binary`) to `.strata/hook.log` (never `stdout`), and runs detached burst-coalesced `strata sync` using an atomic `.strata/sync.lock` directory and `.strata/sync.pending` marker.

`strata init` only writes harness-native skills, rules, hooks, and MCP configs—it never creates or modifies `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`. Strata-managed artifact files (`strata-frontend.md`, `strata-ts.md`, `use-strata/SKILL.md`, `use-strata.md`, and hook scripts) are overwritten on re-run by default without requiring `--force`, while custom user-authored files at other paths, malformed user JSON/TOML configs, and existing user hooks are preserved untouched.

Hook invocation depends on the installed client, its configuration and the edit
mechanism. Generated artifacts and tests do not prove that every client invokes
them for every edit. Sync failures are deliberately non-blocking in the generated
post-write script. The index reflects completed syncs; hook generation alone does
not establish continuous freshness.

Septum pre-write boundary guards are a separate installation and policy owner.
Strata does not establish their presence or enforcement by generating its own
post-write hook. Validate those integration boundaries in the actual client.

## Analysis Preflight

Indexed workspace, file, and graph operations refresh `.strata/graph.db` before querying it.
Failed refresh is an analysis error rather than a successful empty result.
Direct `read_slice` calls inspect files on disk with hash verification and do not require index initialization.

Internal prepared callers may use `skipSync` only when they own the preflight.
A successful sync does not establish atomic freshness of every later filesystem
read; retrieval evidence describes this boundary separately.

## MCP execution lifecycle

The host launches the [MCP entrypoint](../../src/mcp.ts) (`strata serve`). By default, `strata serve` auto-attaches to (or lazily starts) a shared per-user background daemon via `$XDG_RUNTIME_DIR/strata-mcp/daemon.sock` (falling back to `~/.strata/run/daemon.sock`, with logs in `~/.strata/daemon.log`), multiplexing sessions across parallel projects while keeping each project's `.strata/graph.db` isolated, with idle shutdown after 15m (`STRATA_DAEMON_IDLE_MS`) and CLI management via `strata daemon status|stop`. Passing `--no-daemon` or setting `STRATA_NO_DAEMON=1` runs directly in-process over stdio. When invoked without arguments in an interactive shell, `strata` prints CLI help.

The MCP SDK handles `initialize` and `notifications/initialized`. The server
advertises tools, resources, prompts, and usage instructions. `tools/list`
returns the catalog and input schemas. The client chooses when to send
`tools/call`. Resource and prompt requests have their own handlers outside the
tool queue.

For `tools/call`, Strata normalizes arguments and chooses a workspace hint
from explicit `root` or the remembered root for the supplied `session_id`
when available, falling back to `lastKnownProjectRoot` only for non-ambiguous single-workspace
sessions (never cross-contaminating sibling directories without explicit `root`). Handlers resolve their target paths
using that context. Successful calls can update the remembered root. The
session ID is a tool argument and the root map lives in that server instance.
SQLite data persists separately across process restarts.

- **Concurrency and limits (`AnalysisSupervisor` in `src/analysis-supervisor.ts`).**
  - **Fast Read-Only Lane (`maxConcurrentFast: 4`)**: Jobs classified by `isFastReadOnlyJob(name, args)`—`map_workspace` (except `force_sync: true` or `snapshot: "save" | "clear"`, which run in the exclusive lane), `read_slice`, `search_code`, `inspect_file` with `resolve_types: false`, and `query_graph` with `query` in `call_hierarchy | component_tree | state_flow`—run up to **4 jobs concurrently** when no exclusive job is active, preventing head-of-line blocking behind cold TypeScript `TypeChecker` initialization.
  - **Exclusive Semantic Serialization (`C = 1`)**: Jobs that invoke `SemanticProjectPool` (`inspect_file` with default `resolve_types: true`, and `query_graph` for `definition`, `references`, or `impact`) wait for active fast jobs to drain and execute exclusively (`activeExclusive = true`) so TypeScript `LanguageService` memory stays bounded within the 512 MB soft cap.
  - **Per-Request Root & Signal Isolation**: Each active job executes inside `runWithRequestProjectRoot(effectiveRoot, ...)` (`AsyncLocalStorage` in `src/engine/path-resolver.ts`) so concurrent jobs across different workspaces never overwrite each other's `lastKnownProjectRoot`. Up to 16 requests can wait in the queue (`queued: 16`); serialized requests larger than 2 MiB (`requestBytes`) are rejected with `REQUEST_TOO_LARGE`, and each executing job has a 120-second timeout (`timeoutMs: 120000`).
- **Cancellation & shutdown:** Each running job owns its own `AbortController` in `activeControllers`. Timeout or client cancellation rejects the caller response and aborts that job's signal while keeping its execution slot reserved until handler cleanup settles. Queued cancellations remove the request from the queue; `close()` aborts all active controllers, rejects queued jobs, waits for all active fast and exclusive slots to drain, and disposes `defaultSyncCoordinator`, `defaultSemanticPool`, and `defaultWarmDbPool`.
- **Cooperative abort scope:** Source reads, sync checkpoints, and in-process scans cooperate with `AbortSignal`.
- **Progress notifications (`_meta.progressToken`).** When a client supplies a progress token, the dispatcher forwards stage updates emitted through `reportAnalysisProgress`.
- **Warm pools & virtual file cache:** `WarmDatabasePool` keeps SQLite connections open in WAL mode across requests; `SemanticProjectPool` caches up to 3 active `ts.LanguageService` projects (LRU) with `VirtualFileRegistry` caching projected SFC virtual TSX documents and `lineStarts` per file content hash.

On completion the dispatcher applies the [final response budget](retrieval-evidence-contract.md) and records [tool telemetry](tool-call-logging.md). Shutdown starts on `SIGINT`, `SIGTERM`, or stdio stream closure and waits for active analysis cleanup before exiting.

## Verification

- `tests/core/storage-sync.test.ts`: incremental sync and SQLite Schema v3 preflight invariants.
- `tests/core/query-services.test.ts`: v2 workspace, inspection, graph, slice, and search service behavior.
- `tests/core/scalability-optimizations.test.ts`: `AnalysisSupervisor` fast read-only concurrency, single-SQL `impact` pagination, `propUsage` SQL pre-filtering, and 1-hop graph HTTP boundary tracing.
- `tests/cli/cli-commands.test.ts`: CLI v2 command dispatch and `init` artifact generation.
- `tests/cli/hooks-multi-harness.test.ts`: Multi-harness hook scaffolding, non-destructive migration, malformed config preservation, wrapper `cwd` anchoring, OpenCode v2 plugin contract, and `.strata/hook.log` telemetry.
- `tests/integration/mcp-protocol.test.ts`: stdio JSON-RPC handshake, `_meta.progressToken` notifications, and text-mode `structuredContent` omission.
