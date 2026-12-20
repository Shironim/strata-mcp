---
title: Introduction
description: Local static and semantic code analysis MCP server and CLI for Vue, Nuxt, React, Next.js, Angular, Svelte, Astro, and Inertia.js.
badge: v0.15.0
---

**Strata** (`@dimassetoid/strata-mcp`) is a local MCP server and CLI that gives AI coding agents accurate structural and TypeScript-verified context across frontend and fullstack JS/TS repositories without reading entire files.

Instead of running repeated `grep` loops or loading full single-file components into the prompt, agents query a local SQLite graph (`.strata/graph.db`) paired with scoped TypeScript Language Services—all running locally in-process with zero external runtime dependencies.

## Quickstart

Install the standalone binary (Linux/macOS), initialize your repository, and connect your AI client:

```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/strata-mcp/master/scripts/install.sh | bash
strata init
```

See [Installation & CLI](/docs/guide/installation) for Bun/npm/Windows installation and [Client Setup & Hooks](/docs/guide/clients) for Antigravity, Claude Code, Codex, and OpenCode configuration.

## Core Workflow (12 MCP Tools)

| Tool | Purpose | Backing Engine |
| :--- | :--- | :--- |
| `get_wake_up` | Compact (~300 token) session briefing with frameworks, totals, top routes, and active `DECISIONS` | SQLite index + decisions |
| `plan_task` | Dynamic intent router returning ordered tool steps and token budget estimates | Tool planner |
| [`map_workspace`](/docs/tools/map-workspace) | Map packages, frameworks, routes, files (`sort_by: "template_lines"`), outbound HTTP/Inertia flows, and architectural health (`snapshot: "save"\|"diff"`) | SQLite index |
| `explain_component` | 1-call composite briefing: contract, `directDependents`, affected routes, state deps, tests, active decisions, and risk | SQLite index + TypeScript LS + test mapper |
| [`inspect_file`](/docs/tools/inspect-file) | Inspect symbol outlines, template landmarks, TypeChecker-resolved props/emits/models/slots, rendered children, and HTTP/Inertia calls | SQLite index + TypeScript Language Service |
| `get_change_impact` | Decision-ready blast radius, affected routes/state/tests, risk score, omissions, and linked decisions | SQLite index + TypeScript LS + test mapper |
| [`query_graph`](/docs/tools/query-graph) | Trace definitions, references, call hierarchy, component trees, state flow, and paginated refactor impact across packages | SQLite index + TypeScript Language Service |
| `get_untested_components` | Map UI components to test files (`covered`, `rendered_no_assertion`, `imported_not_rendered`, `untested`) with cursor pagination | SQLite index + workspace test scanner |
| `remember_decision` / `query_decisions` | Persist and recall workspace-scoped architectural decisions across sessions (auto-attached to briefings & impact calls) | SQLite (`decisions` table) |
| [`search_code`](/docs/tools/search-code) | Search symbols (FTS5), component render sites, prop bindings, or literal/regex text (supports `aggregate_only: true`) | SQLite FTS5 + in-process scanner |
| [`read_slice`](/docs/tools/read-slice) | Read bounded, SHA-256 hash-verified source slices by `source_ref`, `symbol_id`, `block`, or `lines` | Direct disk read + hash verification |

## Supported Frameworks

- **Vue 2 & 3**: `.vue`, `.ts`, `.js` (Composition & Options API, TS & runtime `defineProps`, `defineEmits`, `defineModel`, slots, `provide`/`inject`, Vue Router SPA, Pinia, reactive singletons).
- **Nuxt**: `pages/`, `app/pages/`, `layers/**/pages/`, layouts, `server/api/` routes, auto-imported components (`Lazy*`), and composables (`use*`, `useState`, `$fetch`, `useFetch`, `useAsyncData`).
- **React & Next.js**: `.tsx`, `.jsx`, `.ts`, `.js`, `.mts`, `.mjs`, `.cts`, `.cjs` (function/class components, `forwardRef`/`memo`, hooks, Context, Zustand, Nanostores, React Router, `useSWR`, `useQuery`, `'use client'`/`'use server'` directives, App Router, Pages Router, API routes).
- **Svelte & SvelteKit**: `.svelte`, `.ts`, `.js` (Svelte 5 runes `$state`, `$derived`, `$props`, `$bindable`, Svelte 4 stores, and SvelteKit `+page`/`+layout`/`+server` routes).
- **Astro**: `.astro` components plus `.astro`, `.md`, `.mdx`, `.ts`, `.js` file-based page and API routes (frontmatter `interface Props`/`type Props` type enrichment via `enrichContractWithTypes`, slots, component imports, `client:*` islands).
- **Angular**: `.ts`/`.html` components with `enrichContractWithTypes` support for `@Input`, `@Output`, `input()`, `input.required()`, `output()`, `model()`, and `model.required()`.
- **Inertia.js**: Vue 3, React, and Svelte pages in `resources/{js,ts}/Pages` (persistent layouts via `defineOptions({ layout })` / `Page.layout`, `router`/`useForm`/`<Link>` + Ziggy `route()` flows, and `usePage()` / `$page.props` shared state).

## Static Analysis Boundaries

Strata performs **static analysis** on source files and TypeScript configuration; it does **not** execute your application in a browser or server runtime.

- Dynamic props spreads (`v-bind="attrs"`, `{...props}`) cannot be resolved statically and are flagged explicitly under `omissions` with `sourceRef` handles for manual review.
- Dynamic HTTP methods or runtime-constructed URLs emit diagnostics (e.g. `DYNAMIC_HTTP_METHOD`) instead of guessing targets.
- Always run your project's own typecheck, test suite, and browser checks before shipping changes.
