# Contributing to strata-mcp

Thank you for your interest in contributing to `strata-mcp`!

## Getting Started

1. Clone the repository.
2. Install dependencies with Bun:
   ```bash
   bun install
   ```
3. Run the test suite:
   ```bash
   bun test
   ```

## Development Architecture

- `src/engine/v2/`: Core Schema v3 SQLite graph & semantic query services:
  - **Workspace & Sync (`src/engine/v2/sync/`, `fast-sync.ts`, `sync-coordinator.ts`, `parse-pool.ts`, `parse-worker.ts`)**: Monorepo package discovery (`workspace-packages.ts`), SQLite Schema v3 DDL & warm connection pool (`schema-v3.ts`), Tier-1 symbol/edge extraction (`symbol-extractor.ts`, `extractor/`), cross-file graph linker (`graph-linker.ts`), `O(ΔF)` Git-delta sync (`sync/git-delta.ts`), and `fs.watch` dirty-file queue.
  - **Scoped Semantic Engine (`src/engine/v2/semantic/`)**: Per-`tsconfig.json` `ts.LanguageService` pool (`SemanticProjectPool`) with Virtual TSX interception for `.vue`, `.svelte`, and `.astro`, plus `O(1)`/`O(log L)` line-starts caching.
  - **Query & Health Services**: `workspace-map-service.ts`, `file-inspection-service.ts`, `graph-query-service.ts` (`graph-queries/*`), `source-slice-service.ts`, `code-search-service.ts`, `health-signals.ts` (`health/*`), `health-snapshot.ts`, `template-clones.ts`, `template-outline.ts`, and `http-boundaries.ts`.
  - **Programmatic Facade & Contracts**: `engine.ts` (`createStrataEngine`), `contracts.ts` (`QueryEnvelope`), `errors.ts`, `source-ref.ts`.
- `src/engine/`: Shared route scanners (`routes.ts`, `routing/`), file collector (`collector.ts`), path resolver & `AsyncLocalStorage` root isolation (`path-resolver.ts`), response budget guard (`context-budget.ts`), and JSONL telemetry (`telemetry.ts`).
- `src/plugins/`: `FrameworkPlugin` implementations (`vue.ts`, `react.ts`, `svelte.ts`, `astro.ts`) with bidirectional Virtual TSX offset mapping (`virtual-doc.ts`).
- `src/tools/v2/`: Unified **5 Cognitive MCP Tools** (`map_workspace`, `inspect_file`, `query_graph`, `read_slice`, `search_code`) defined in `catalog.ts`, dispatched in `handlers.ts`, and formatted with auto-pagination/budget trimming in `formatter.ts`.
- `src/mcp.ts` & `src/analysis-supervisor.ts`: Model Context Protocol server, fast read-only concurrency lane (`maxConcurrentFast: 4`) + exclusive semantic lane, resources/prompts (`src/resources-and-prompts.ts`, `src/workflow-playbooks.ts`), and telemetry recording.
- `src/daemon/`: Shared per-user background MCP daemon (`daemon-server.ts`, `daemon-proxy.ts`, `paths.ts`, `socket-transport.ts`).
- `src/cli.ts` & `src/cli/`: Standalone CLI (`strata`: `serve`, `daemon`, `init`, `sync`, `stats`, `update`, `map`, `inspect`, `graph`, `read`, `search`) and multi-harness artifact scaffolding (`antigravity`, `claude`, `codex`, `opencode`).
- `src/ui/`: Interactive Strata Explorer MCP App (`explorer-client.ts`, bundled into `dist/ui/explorer.html` by `scripts/build-explorer.ts`).
- `tests/`: Automated unit, CLI, daemon, multi-harness hook, and MCP protocol integration test suites.

## Pull Request Guidelines

- Ensure the test suite passes with zero failures (`bun test`).
- Ensure TypeScript typecheck and bundle build succeed (`bun run typecheck` and `bun run build`).
- **CLI & MCP Parity**: Any new capability or flag added to an MCP tool in `src/tools/v2/` should maintain behavioral parity with `src/cli.ts`, `src/cli/help.ts`, and shared helpers in `src/engine/path-resolver.ts`.
- Verify line/column mappings and source hashes for supported syntax across `.vue`, `.svelte`, `.astro`, `.tsx`, `.jsx`, `.ts`, and `.js` files; report unsupported or unresolved cases explicitly.
- Keep default text output focused on the requested analysis. Bound source/AST output and provide explicit source retrieval or continuation where supported.

## Markdown documentation

Apply these rules to Markdown throughout the repository, including README files,
feature contracts, plans and reports:

- Describe what the implementation does, what it returns and its supported scope.
- Do not promise token savings, token consumption, response speed, latency,
  percentage improvements or comparable efficiency outcomes. Avoid promotional
  labels such as "instant" or "fast" in place of a behavioral description.
- Configuration values, size/depth limits and telemetry definitions are operational
  facts; explain what they control rather than presenting them as benefits.
- Report observed test or benchmark results with their fixture, method and limits.
  Do not generalize a measurement into a product promise or expected user outcome.
