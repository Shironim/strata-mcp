---
title: TypeScript Engine & Frameworks
description: How Strata combines FrameworkPlugin implementations, SFC parse-once IR caching, scoped TypeScript Language Services, and AnalysisSupervisor execution lanes.
badge: Platform
---

Strata runs TypeScript's own Language Service (`ts.LanguageService` and `ts.TypeChecker`) in-process without loading an entire monorepo into one giant TypeScript program.

## How Framework Plugins Work

Each supported framework (`vue`, `react`, `svelte`, `astro`) implements the `FrameworkPlugin` contract (`projectAndExtract`, `resolveSpecialModule`, `scanPackageRoutes`):

- **Virtual TSX projection & SFC parse-once IR cache**: `.vue`, `.svelte`, and `.astro` files are parsed once per content hash into an intermediate representation (`sfc-ir-cache`) shared across symbol extraction, template outline generation, and SFC block slicing. Files are projected into valid Virtual TSX in memory (`<path>.__strata__.tsx`) with a bidirectional offset map so TypeScript's `TypeChecker` and `findReferences()` work across SFCs and `.ts`/`.tsx` files while mapping positions back to original lines and columns.
- **Fast syntax pass & plugin routing**: Extracts template render sites, slots, render boundaries (`'use client'`, `'use server'`, `client:*` islands), Inertia/Ziggy calls, and dynamic prop spreads (`v-bind="attrs"`, `{...props}`), while delegating framework-specific module resolution (`#imports`, `#components`, `.nuxt/*.d.ts`) and package route scanning to each plugin.

## Scoped Per-Package TypeScript Projects & `RuntimeContainer`

- **Isolated `RuntimeContainer`**: Per-instance runtime dependencies (`WarmDatabasePool`, `WorkspaceSyncCoordinator`, `SemanticProjectPool`, `AnalysisSupervisor`, `healthViewCache`) are encapsulated inside `RuntimeContainer` rather than module-level globals, keeping concurrent sessions and tests cleanly isolated.
- **One Language Service per `tsconfig.json`**: Each monorepo package gets its own lazily-created TypeScript Language Service (`ts.LanguageService`).
- **Workspace, Vite & Nuxt resolution**: Resolves monorepo `package.json#exports` directly to source files (even before `dist/` is built), follows `tsconfig.json` project references and `.nuxt/tsconfig.app.json` (Nuxt 4), parses `vite.config.*` aliases, and reads `.nuxt/imports.d.ts` / `.nuxt/components.d.ts` when present.
- **Pure-JS fallback**: Packages without a `tsconfig.json` still work using a synthetic `allowJs: true` configuration.
- **Bounded memory**: `SemanticProjectPool` keeps at most `3` active TypeScript projects in an LRU pool (with a `512 MB` soft cap and `10 minute` idle TTL eviction).

## Execution Lanes, Concurrency & Limits (`AnalysisSupervisor`)

- **Fast read-only lane (`maxConcurrentFast: 4`)**: `map_workspace` (except `force_sync: true` or `snapshot: "save" | "clear"`), `read_slice`, `search_code`, `inspect_file(resolve_types: false)`, and `query_graph` (`call_hierarchy`, `component_tree`, `state_flow`) run up to **4 concurrently** without blocking behind cold TypeScript `TypeChecker` runs.
- **Exclusive semantic & write lane (`C = 1`)**: `inspect_file(resolve_types: true)`, `query_graph` (`definition`, `references`, `impact`), and `map_workspace` (`force_sync: true` or `snapshot: "save" | "clear"`) wait for active fast jobs to drain and execute exclusively.
- **Isolation & operational caps**: Each active job runs inside `AsyncLocalStorage` (`runWithRequestProjectRoot`) with its own `AbortController`, a **2 MiB** maximum request payload (`REQUEST_TOO_LARGE`), **16** maximum queued requests (`SERVER_BUSY`), and a **120000ms** (`120s`) per-job execution timeout (`ANALYSIS_TIMEOUT`).
