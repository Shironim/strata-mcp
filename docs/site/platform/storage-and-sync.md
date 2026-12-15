---
title: SQLite Index & Monorepo Sync
description: How Strata stores project metadata in .strata/graph.db, enforces workspace policies, and keeps the graph up to date incrementally.
badge: Platform
---

Strata stores its local index in `<workspaceRoot>/.strata/graph.db` using SQLite in WAL mode (`PRAGMA user_version = 5`, `PRAGMA mmap_size = 67108864`). Everything stays inside your project's `.strata/` directory (ignored by Git).

When a tool or CLI command targets a sub-package inside a monorepo (`pnpm-workspace.yaml` or `package.json#workspaces`), `resolveMonorepoScope` automatically resolves to the enclosing monorepo root so all packages share one unified `.strata/graph.db` with an implied package filter. Ignore rules (`.gitignore`, `.strataignore`), workspace boundaries, and file-size limits are enforced consistently through `WorkspacePolicy`.

## What Gets Stored in `.strata/graph.db`

- **`meta`**: Index metadata including `workspace_revision`, `engine_fingerprint`, `sync_state` (`in_progress` crash recovery), `git_clean_head`, `packages_fingerprint`, and saved `health_snapshot:*` baselines.
- **`packages`**: Monorepo packages, detected framework, router, `tsconfig.json` path, and `package.json#exports`.
- **`files`**: Tracked frontend files with `mtime`, `size`, SHA-256 `content_hash`, page/layout flags, line/template metrics, and cached `contract_json` (including multi-framework `templateFingerprints`).
- **`file_dependencies`**: Resolved file and external dependencies per source file with `content_hash` tracking.
- **`symbols` & `symbols_fts`**: Indexed `component`, `function`, `class`, `method`, `composable`, `store`, `context`, `type`, `interface`, `enum`, `variable`, `prop`, `emit`, `slot`, and `model` symbols with a SQLite FTS5 full-text index.
- **`symbol_edges`**: Relationships between files and symbols (`imports`, `reexports`, `renders`, `calls`, `reads_state`, `writes_state`, `watches_state`, `passes_prop`, `listens_event`, `provides_context`, `consumes_context`, `extends_type`, `outbound_http`, `submits_form`).
- **`routes`**: Page and API routes per package.

## Multi-Stage Sync, Graph Linking & Incremental Fast Paths

1. **Watcher fast paths (`watcher-clean` / `watcher-dirty`)**: While the MCP server is running, a recursive `fs.watch` listener queues edited files in memory. If no files changed (`watcher-clean`), sync returns immediately; if only specific files changed (`watcher-dirty`), only those dirty files are re-parsed and updated in SQLite with $O(\Delta)$ revision bumps.
2. **Clean Git fast path & `git-delta` sync (`git-fast-path` / `git-delta`)**: If `git status --porcelain` is clean and `HEAD` plus package manifests match the last sync, sync finishes in under `15ms` without walking the filesystem; when commits advance or working-tree files change, `git-delta` performs $O(\Delta F)$ incremental updates on changed paths only.
3. **Adaptive parallel worker pool (`incremental` / `full`)**: On large initial scans (`>= 1,000` files to parse), Strata distributes parsing across up to 4 Bun worker threads (`parse-worker.js`) with automatic main-thread fallback.
4. **Scoped graph linker & recursive CTE queries**: After batch commits (`SYNC_CHUNK_SIZE = 500`), `linkWorkspaceEdges` resolves component renders, auto-imported composables, multi-hop barrel re-exports, and store/reactive-singleton state edges (scoped to changed file IDs when safe). `component_tree` queries traverse the resulting graph via a single SQLite Recursive CTE (`WITH RECURSIVE`) with cycle and depth guards.
5. **Atomic recovery & single-flight coalescing**: Concurrent tool calls targeting the same workspace share one in-flight sync promise, and any interrupted `sync_state = 'in_progress'` triggers an automatic clean rebuild on the next sync. Changes to config/ignore manifests or bursts of more than 100 dirty files fall back to a full workspace sync.
