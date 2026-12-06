# SQLite Index Storage (`Schema v3`) & Incremental Sync

Strata MCP stores its persistent structural and symbol graph in `<workspaceRoot>/.strata/graph.db` using SQLite (`WAL` mode, `PRAGMA user_version = 5`, `PRAGMA mmap_size = 67108864`).

## Single Monorepo Index, Virtual Sub-Scope & Alias Resolution

- **Single Monorepo Index (`resolveMonorepoScope` in `src/engine/v2/workspace-packages.ts`)**: When any MCP tool or `strata sync` is invoked with a directory matching a workspace package inside an enclosing monorepo (`pnpm-workspace.yaml` or `package.json#workspaces`, bounded by `.git`), Strata resolves `workspaceRoot` to the enclosing monorepo root so only one `<monorepoRoot>/.strata/graph.db` is created, and applies the sub-package as a virtual `packageKey` filter (while still resolving sub-package-relative file paths).
- **Multi-Framework Path Aliases & Project References**: `extractTsconfigAliases` reads `compilerOptions.paths` from `tsconfig.json` / `jsconfig.json` and follows TypeScript `references` (supporting Nuxt 4 `.nuxt/tsconfig.app.json` and Vite `tsconfig.app.json`), preserving per-config `baseUrl` and hashing referenced configs into `manifest_hash`. When tsconfig paths are absent, `resolvePackageAliasImport` falls back cleanly across frameworks (`app/`, `src/`, package root for `~/` & `@/`, `~~/` & `@@/`, `#shared/`, and SvelteKit `$lib/`).

## Schema `v3` Overview

- **`packages`**: Monorepo package partitions discovered via `pnpm-workspace.yaml`, `package.json#workspaces`, or standalone root (`package_key`, `name`, `root_path`, `tsconfig_path`, `framework`, `router`, `exports_json`, `manifest_hash`).
- **`files`**: Tracked frontend source files per `package_id` with `mtime`, `size`, `content_hash`, `is_page`, `is_layout`, `line_count`, `template_lines`, `render_boundary`, and cached `contract_json` (slots, emits, models, `blockMetrics`, and multi-framework `templateFingerprints` for Vue/Nuxt, React/Next.js JSX, and Svelte).
- **`meta`**: Sync fingerprints, workspace metadata, and named before/after health baseline snapshots (`health_snapshot:<pkg>:<label>`).
- **`symbols`**: First-class symbol table (`component`, `function`, `class`, `method`, `composable`, `store`, `context`, `type`, `interface`, `enum`, `variable`, `prop`, `emit`, `slot`, `model`) with deterministic `symbol_uid`, exact byte/line spans, and `meta_json` (storing extracted `storeSchema`—`storeId`, `stateKeys`, `getterKeys`, `mutatingActions`—and `reactiveSingleton` metadata for cross-file state verification).
- **`symbol_edges`**: Unified relationship table (`imports`, `reexports`, `renders`, `calls`, `reads_state`, `writes_state`, `watches_state`, `passes_prop`, `listens_event`, `provides_context`, `consumes_context`, `extends_type`, `outbound_http`, `submits_form`), indexed on `(source_file_id, edge_kind)`, `(target_file_id, edge_kind)`, `(target_symbol_id, edge_kind)`, `(target_name, edge_kind)`, and `(edge_kind)` (`idx_edges_kind`).
- **`routes`**: Package-partitioned route manifest.
- **`file_dependencies`**: Dependency invalidation links (barrel files, config manifests).
- **`symbols_fts`**: SQLite FTS5 virtual table for instant workspace-wide symbol discovery.

## Multi-Stage Sync Pipeline (`syncWorkspaceV3`)

Full and incremental syncs run as 4 explicit stages with an optional `onProgress` hook (used by `strata init` to render live stage progress without leaking timings to stdout):

1. **`scan`**: Discovers workspace packages, walks directories (reading `.gitignore`/`.strataignore` only when present in a directory), batches `fs.stat` (concurrency 32), builds an in-memory `knownFiles` set for `O(1)` import resolution without disk `statSync` syscalls, caches package-name lookups in a `WeakMap` (`packageByNameCache` in `src/engine/v2/workspace-packages.ts`) for `O(1)` workspace package specifier resolution, and uses precomputed `nestedChildRoots` for `O(1)` package ownership checks in standard monorepos.
2. **`parse`**: Extracts Tier-1 symbols and edges using single-pass `lineStarts` (`O(L + E_f log L)`).
   - **Adaptive Parallel CPU Worker Pool** (`src/engine/v2/parse-pool.ts`, `src/engine/v2/parse-worker.ts`, bundled as `dist/engine/v2/parse-worker.js`): Automatically activates when `toExtract.length >= 1000` (configurable via `parallelThreshold`), dispatching balanced chunks across up to `min(cpus - 1, 4)` Bun `Worker` threads with automatic main-thread fallback if workers are unavailable.
3. **`resolve`**: Scans framework routes per changed package.
4. **`commit`**: Commits `files`, `symbols`, `symbol_edges`, and `routes` updates in chunked streaming SQLite transactions (`SYNC_CHUNK_SIZE = 500` via `persistSyncBatch` in `src/engine/v2/sync/db-writer.ts`) to keep large-repo write transactions bounded and responsive.
   - **Incremental FTS5 Updates**: On incremental syncs (not `force`, not initial sync, no deleted packages, and ≤ 50% files changed), updates `symbols_fts` incrementally via FTS5 `'delete'` + `INSERT` (`O(S_chg log S)`); uses bulk `VALUES ('rebuild')` only on initial/forced/majority rebuilds.
   - **Scoped Cross-File Graph Linker** (`linkWorkspaceEdges` in `src/engine/v2/graph-linker.ts`): Resolves unlinked `renders` edges (`target_file_id IS NULL`) against workspace component symbols (supporting Nuxt/Vue global auto-imports, directory-prefixed names, layers, and `Lazy*` prefixes), links auto-imported `use*` composable `calls` and store `reads_state`/`writes_state` edges, follows multi-hop barrel `reexports` (both components in Pass 4 and stores/composables in Pass 4b) up to 3 hops, and runs Pass 5 to promote/demote `isStoreMethodCall` edges against `storeSchema.mutatingActions` and verify/prune `importedStateCandidate` edges against `reactiveSingleton`. On partial incremental edits (`!useFullFtsRebuild`, no deleted files, no modified `store`/`reactiveSingleton` definitions, and no newly created file declaring a `component` or exported `use*` composable), `persistSyncBatch` passes `scopedSourceFileIds: upsertedFileIds` (guarded to `<= 400` SQLite bind variables), restricting edge queries to `e.source_file_id` / `e.target_file_id` within the scoped set (`O(|D| · E_d)`).

## Incremental Fast Paths & MCP Runtime (`WorkspaceSyncCoordinator`)

1. **Level 0 — Clean Git `HEAD` Fast Path**: When `git status --porcelain` is empty and `HEAD` + package manifests match the last sync, sync returns in `<15ms` without walking the filesystem.
2. **Level 1 — Git-Delta $O(\Delta F)$ Sync (`git-delta`)**: Between known Git commits/working-tree baselines (`last_synced_git_sha` + `last_synced_dirty_paths`), `resolveGitDelta` computes changed/reverted/deleted paths from `git diff` / `git status` and updates only those `ΔF` files (falling back to full scan if config/manifests changed, history is absent, or `ΔF > 2000`).
3. **Level 2 — Scoped Package Sync + `(mtime, size)` Skip**: Syncs can target a single `package_key`, skipping file reads/hashing whenever `(mtime, size)` are unchanged.
4. **MCP Runtime Coordinator** (`src/engine/v2/sync-coordinator.ts`):
   - **Single-Flight Sync Coalescing**: Concurrent tool calls or startup warmup targeting the same workspace/scope share one in-flight sync promise, avoiding duplicate work and SQLite lock contention.
   - **Recursive `fs.watch` Dirty-File Queue**: When the MCP server is running on an initialized workspace, file edits are queued into `dirtyFiles` (ignoring `IGNORED_DIRS`).
     - **`watcher-clean` (`O(1)`)**: If no dirty files were recorded, sync returns immediately (`0ms`) without walking the filesystem or spawning `git`.
     - **`watcher-dirty` (`O(|dirtyFiles| · L + S_chg log S)`)**: Processes only queued files via `syncDirtyFilesV3` using a cached `fileIdByPath`/`knownFiles` map and incremental FTS5 updates.
     - **Automatic Full-Sync Fallback**: Config/ignore edits (`package.json`, `tsconfig.json`, `pnpm-workspace.yaml`, `.gitignore`, etc.), bursts exceeding 100 dirty files, or OS watcher errors (e.g. `ENOSPC`) fall back safely to `syncWorkspaceV3`.
   - **Startup Background Warmup**: Triggered inside `server.oninitialized` using client-reported `roots` or the session client `cwd` (skipping broad/home directories) when `.strata/graph.db` already exists, starting the watcher and coalescing an initial non-blocking sync.
5. **Warm Connection Pool & Bounded Caches**: `WarmDatabasePool` keeps SQLite connections warm across MCP tool calls; `healthViewCache` caches recent health analyses in a bounded LRU (`MAX_HEALTH_CACHE_ENTRIES = 16`); `AnalysisSupervisor.close()` closes all watchers (`defaultSyncCoordinator.closeAll()`), disposes semantic pools, and closes DB handles cleanly.
