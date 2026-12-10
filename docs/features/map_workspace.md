# `map_workspace`

Orient inside a single-repo frontend app, fullstack JS/TS project, monolith with separate frontend subdirectories, or monorepo before reading individual files. Powered by the SQLite index (`<30ms` warm).

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `root` | `string` | session root | Workspace root directory. Passing a monorepo sub-package directory automatically resolves to the unified monorepo root index with an implied `package` filter. |
| `view` | `'overview' \| 'packages' \| 'routes' \| 'files' \| 'flows' \| 'health'` | `'overview'` | Orientation view to return. |
| `package` | `string` | — | Restrict results to one monorepo `package_key` (e.g. `apps/web`, `packages/ui`). |
| `path_prefix` | `string` | — | Optional relative directory prefix filter (for `view: "files"`, `view: "flows"`, and `view: "health"`). |
| `sort_by` | `'path' \| 'lines' \| 'template_lines' \| 'fan_out'` | `'path'` (`'score'` for `health`) | Sort order for `view: "files"` or `extractionCandidates` in `view: "health"`. Use `"lines"` or `"template_lines"` to surface monolithic SFCs immediately. |
| `categories` | `Array<'unusedComponents' \| 'orphanFiles' \| 'couplingHotspots' \| 'circularDependencies' \| 'stateCouplingHotspots' \| 'extractionCandidates' \| 'duplicateCandidates' \| 'templateClones'>` | all | For `view: "health"`: restrict computed health signal categories. Results are cached in a bounded LRU (`MAX_HEALTH_CACHE_ENTRIES = 16`). |
| `exclude_glob` | `string \| string[]` | — | Optional glob pattern(s) to exclude relative paths in `view: "files"`, `view: "flows"`, or `view: "health"` (e.g. `"app/components/ui/**"` or `["**/ui/**", "**/*.test.ts"]`). |
| `force_sync` | `boolean` | `false` | Forces a deterministic full workspace/package re-index before executing the query (emits `SYNC_FORCED` diagnostic). |
| `snapshot` | `'save' \| 'diff' \| 'clear'` | — | For `view: "health"`: `"save"` stores a baseline snapshot in SQLite `meta`, `"diff"` compares current health against the saved baseline (`resolved`, `improved`, `added`), and `"clear"` deletes it. |
| `snapshot_label` | `string` | `'baseline'` | Optional snapshot label used with `snapshot: "save" \| "diff" \| "clear"`. |
| `limit` | `integer` (`1..500`) | `100` | Maximum items returned per page. |
| `cursor` | `string` | — | Deterministic pagination cursor (`o_<offset>`) returned by a previous call. |
| `format` | `'text' \| 'json'` | `'text'` | Output representation (`text` or structured `json`). |
| `expected_revision` | `string` | — | Optional `workspaceRevision` token from a prior call; fails with `STALE_REVISION` if the workspace index changed. |
| `max_bytes` | `integer` (`>= 512`) | `16384` (`32768` for `health`) | Maximum UTF-8 response byte budget. Oversized pages auto-paginate gracefully with `BUDGET_AUTO_PAGINATED` and a `nextCursor` (falling back to `BUDGET_RESPONSE_TOO_LARGE` only if a single item cannot fit). |

## Views

- **`overview` / `packages`**: Discovered monorepo packages (`pnpm-workspace.yaml`, `package.json#workspaces`, or standalone root), framework and router per package, file/symbol/route totals, and `exports`. In MCP clients that support MCP Apps, calling `map_workspace` also attaches the interactive **Strata Explorer** UI (`ui://strata/explorer.html`).
- **`routes`**: Package-partitioned page and API route manifest (Next.js, Nuxt, SvelteKit, Astro, Vue Router, React Router, and Inertia `resources/{js,ts}/Pages` for `.vue`/`.tsx`/`.jsx`/`.svelte` including persistent layouts — URL path → file → route type, params, layouts, and render boundary). Paginates SQLite rows before parsing JSON route metadata (`O(M metadata + P_page)`).
- **`files`**: Bounded file inventory per package without reading file bodies, including `lineCount`, `templateLines`, and `fanOut` (rendered component count). Supports `path_prefix`, `exclude_glob`, and `sort_by` (`path`, `lines`, `template_lines`, `fan_out`).
- **`flows`**: Workspace-wide outbound HTTP & navigation boundary summary (`fetch`, `$fetch`, Axios, `useSWR`, `useQuery`, plus Inertia `router`/`useForm`/`<Link>` and Ziggy `route()` calls — `sourceFile`, `relPath`, `sourceSymbol`, `client`, `method`, `url`, `line`, `sourceRef`, and matched `backendTargetHint` for Nitro/Next/SvelteKit/Astro API routes) computed from indexed `outbound_http` edges in 1 SQL query with `package`, `path_prefix`, `exclude_glob`, and cursor pagination.
- **`health`**: Paginated component and architectural refactoring health signals computed from the SQLite index (`src/engine/v2/health/*`, `src/engine/v2/template-clones.ts`, `src/engine/v2/health-snapshot.ts`):
  - `unusedComponents`: Candidate unused non-page/non-layout components (excluding framework root entrypoints such as `app.vue` and `error.vue`).
  - `orphanFiles`: Non-route, non-entrypoint files with zero incoming static edges and no exported/component symbol referenced by name elsewhere (excluding `package.json#exports` targets, Vite/Laravel entrypoints such as `resources/{js,ts}/app.*` and `ssr.*`, tests/stories/configs, and framework convention directories such as `plugins/`, `middleware/`, `server/`).
  - `couplingHotspots`: $O(V + E)$ degree centrality and Robert C. Martin instability ($I = \text{fanOut} / (\text{fanIn} + \text{fanOut})$) hotspots across all modules (components, composables, stores, services, utilities), classified as `god-hub`, `high-fan-in`, or `high-fan-out`.
  - `circularDependencies`: Runtime circular file/component dependencies detected via iterative Tarjan SCC ($O(V + E)$) and canonical shortest-cycle BFS, excluding `import type` edges to avoid TypeScript type-only false positives.
  - `stateCouplingHotspots`: Shared mutable state & store coupling hotspots (`writerFileCount`, `readerFileCount`, `totalFileCount`, `sampleWriters`, `severity: 'high' | 'medium'`) flagging multi-writer Pinia/Zustand stores, Nuxt `useState`, exported Vue `ref`/`reactive` singletons, Svelte `writable`/`$state`, Nanostores, and React Context setters (`writes_state` only; read-only stores and DI `provides_context` are excluded).
  - `extractionCandidates`: Multi-signal component extraction candidates (`score`, `severity: 'high' | 'medium'`, `lineCount`, `templateLines`, `dialogRenderCount`, `reasons[]`) combining total file size (`>500L`, `>700L`, `>1000L`), interactive `<template>` block size (`>=350L`, `>=600L`), local symbol density, collapsed UI fan-out, inline HTTP calls, and **total inline overlay/dialog instances** (deduplicating compound sub-parts such as shadcn/Radix `DialogTrigger`/`DialogContent`/`DialogHeader` while counting every `<Dialog>`/`<Sheet>`/`<Modal>`/`<Drawer>` root).
  - `duplicateCandidates`: 2-tier cross-file duplication candidates (`confidence: 'high' | 'medium'`) matching `(kind, name)` pairs within a package using adaptive IDF bounds, then requiring verified normalized body similarity (`verifiedSimilarSymbols`) or shared rendered components (`sharedRenderCount > 0`) to eliminate name-only adapter/service false positives.
  - `templateClones`: Alpha-equivalent structural `<template>` clone clusters across `>= 2` files (variable-agnostic AST subtree fingerprinting + bounded near-clone Jaccard `>= 0.80`), surfacing copy-pasted UI blocks (e.g. KPI card grids, filter toolbars) with file samples and exact `startLine-endLine` ranges.
  - `diff` *(when `snapshot: "diff"`)*: Before/after refactoring comparison against a saved baseline (`snapshot: "save"`), reporting resolved/added unused components, orphan files, coupling hotspots, circular dependencies, state coupling hotspots, resolved/improved/added extraction candidates (with before/after line counts and scores), duplicate pairs, and template clone clusters. Oversized health responses are progressively trimmed across all candidate lists by `fitEnvelopeResponseToBudget`.
