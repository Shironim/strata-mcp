---
title: Introduction
description: Local static and semantic code analysis MCP server and CLI for Vue, Nuxt, React, Next.js, Svelte, Astro, and Inertia.js.
badge: v0.14.3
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

## Core Workflow (5 MCP Tools)

| Tool | Purpose | Backing Engine |
| :--- | :--- | :--- |
| [`map_workspace`](/docs/tools/map-workspace) | Map packages, frameworks, routes, files, outbound HTTP/Inertia flows, and architectural health without reading file bodies | SQLite index |
| [`inspect_file`](/docs/tools/inspect-file) | Inspect symbol outlines, template landmarks, TypeChecker-resolved props/emits/models/slots, rendered children, and HTTP/Inertia calls | SQLite index + TypeScript Language Service |
| [`query_graph`](/docs/tools/query-graph) | Trace definitions, references, call hierarchy, component trees, state flow, and refactor impact across packages | SQLite index + TypeScript Language Service |
| [`read_slice`](/docs/tools/read-slice) | Read bounded, SHA-256 hash-verified source slices by `source_ref`, `symbol_id`, `block`, or `lines` | Direct disk read + hash verification |
| [`search_code`](/docs/tools/search-code) | Search symbols (FTS5), component render sites, prop bindings, or literal/regex text in-process | SQLite FTS5 + in-process scanner |

## Supported Frameworks

- **Vue 2 & 3**: `.vue`, `.ts`, `.js` (Composition & Options API, TS & runtime `defineProps`, `defineEmits`, `defineModel`, slots, `provide`/`inject`, Vue Router SPA, Pinia, reactive singletons).
- **Nuxt**: `pages/`, `app/pages/`, `layers/**/pages/`, layouts, `server/api/` routes, auto-imported components (`Lazy*`), and composables (`use*`, `useState`, `$fetch`, `useFetch`, `useAsyncData`).
- **React & Next.js**: `.tsx`, `.jsx`, `.ts`, `.js`, `.mts`, `.mjs`, `.cts`, `.cjs` (function/class components, `forwardRef`/`memo`, hooks, Context, Zustand, Nanostores, React Router, `useSWR`, `useQuery`, `'use client'`/`'use server'` directives, App Router, Pages Router, API routes).
- **Svelte & SvelteKit**: `.svelte`, `.ts`, `.js` (Svelte 5 runes `$state`, `$derived`, `$props`, `$bindable`, Svelte 4 stores, and SvelteKit `+page`/`+layout`/`+server` routes).
- **Astro**: `.astro` components plus `.astro`, `.md`, `.mdx`, `.ts`, `.js` file-based page and API routes (frontmatter props, slots, component imports, `client:*` islands).
- **Inertia.js**: Vue 3, React, and Svelte pages in `resources/{js,ts}/Pages` (persistent layouts via `defineOptions({ layout })` / `Page.layout`, `router`/`useForm`/`<Link>` + Ziggy `route()` flows, and `usePage()` / `$page.props` shared state).

## Static Analysis Boundaries

Strata performs **static analysis** on source files and TypeScript configuration; it does **not** execute your application in a browser or server runtime.

- Dynamic props spreads (`v-bind="attrs"`, `{...props}`) cannot be resolved statically and are flagged explicitly under `omissions` with `sourceRef` handles for manual review.
- Dynamic HTTP methods or runtime-constructed URLs emit diagnostics (e.g. `DYNAMIC_HTTP_METHOD`) instead of guessing targets.
- Always run your project's own typecheck, test suite, and browser checks before shipping changes.
