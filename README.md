# Strata

> **Static & Semantic Code Analysis Engine for AI Coding Agents** — built for Frontend & Fullstack JS/TS projects.

[![npm version](https://img.shields.io/npm/v/@dimassetoid/strata-mcp)](https://www.npmjs.com/package/@dimassetoid/strata-mcp)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun-black?logo=bun)](https://bun.sh)
[![Protocol: Model Context Protocol](https://img.shields.io/badge/Protocol-MCP-green)](https://modelcontextprotocol.io/)
[![Database: SQLite WAL](https://img.shields.io/badge/Database-SQLite%20(bun:sqlite)-003B57?logo=sqlite)](https://sqlite.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

Strata is a local static and semantic analysis MCP server and CLI for Vue, Nuxt, React, Next.js, Angular, Svelte, and Astro codebases. Instead of grepping blindly or loading entire files into context, AI coding agents query an embedded SQLite symbol graph (`.strata/graph.db`) paired with a scoped TypeScript Language Service across single-repo apps, fullstack projects, monoliths, and monorepos—100% in-process with zero external binary dependencies.

---

## What It Does

Strata exposes **12 MCP tools** over the Model Context Protocol (MCP) — 5 core cognitive primitives plus 7 agent-first planning, composite explanation, impact, test-mapping, and cross-session decision-memory tools:

- **Workspace Mapping (`map_workspace`):** Maps project packages, frameworks, routes, sortable/filterable file inventories (`sort_by`, `exclude_glob`), and architectural health signals (unused components, template-aware extraction candidates, symbol duplicates, structural `<template>` clone clusters, `force_sync`, and before/after health snapshot `diff`) without reading file bodies (and opens the interactive **Strata Explorer** MCP App when supported).
- **File Outline & Contract (`inspect_file`):** Extracts body-free symbol outlines, block metrics (`script`/`scriptSetup`/`template`/`style` line counts), multi-framework template/JSX structural landmarks (`template_outline` for Vue, Nuxt, React, Next.js, Svelte, and Astro), type-resolved props, emits, models, slots, render boundaries, inline + 1-hop composable outbound HTTP calls (with `backendTargetHint`), and auto-attached architectural `decisions`.
- **Unified Graph & Impact (`query_graph`):** Traces `definition`, `references`, `call_hierarchy`, `component_tree`, `state_flow`, and `impact` across files and packages, grouping results by package, flagging dynamic omissions, supporting `summary_only` / `include_fields` / `exclude_fields`, and auto-attaching linked `decisions` on `impact`.
- **Selective Source Reading (`read_slice`):** Reads bounded, SHA-256 hash-verified slices by `source_ref`, `symbol_id`, SFC block, or line range with stale-file and workspace-boundary guards.
- **In-Process Code Discovery (`search_code`):** Searches workspace symbols (FTS5), `component_usage` (including PascalCase HTML-homonym Vue components & barrel re-exports), `prop_usage`, and scoped literal/regex text with `case_sensitive` and token-saving `aggregate_only` counts without spawning external processes.
- **Session Orientation & Routing (`get_wake_up`, `plan_task`):** `get_wake_up` returns a compact (~300-token) briefing of frameworks, packages, top routes, active decisions, and warnings; `plan_task` dynamically routes natural-language intents to ordered tool sequences with token-budget estimates.
- **Composite Component & Change Intelligence (`explain_component`, `get_change_impact`, `get_untested_components`):** `explain_component` combines contract, usage, routes, state, tests, decisions, and risk in one call; `get_change_impact` returns decision-ready risk scores, affected components/routes/state/tests, and linked decisions; `get_untested_components` maps UI components across all supported frameworks to test coverage (`covered`, `rendered_no_assertion`, `imported_not_rendered`, `untested`).
- **Cross-Session Decision Memory (`remember_decision`, `query_decisions`):** Persists workspace-scoped architectural decisions in `.strata/graph.db` across force resyncs with `tag`, temporal `as_of`, and invalidation support, and auto-attaches active decisions to `inspect_file`, `query_graph(impact)`, `explain_component`, and `get_change_impact`.

### Supported Frameworks

| Framework | Extensions | Capabilities |
|---|---|---|
| **Vue.js (2 & 3)** | `.vue`, `.ts`, `.js` | Props, emits, models (`defineModel`), slots, Composition & Options API, `provide`/`inject`, Vue Router, Pinia stores |
| **Nuxt.js** | `.vue`, `.ts`, `.js` | File-system routing (`pages/`, `app/pages/`, `layers/**/pages/`), layouts, server routes (`server/api/`), auto-imported components (`Lazy*`) & composables (`use*`, `useState`, `$fetch`, `useFetch`, `useAsyncData`) |
| **React.js** | `.tsx`, `.jsx`, `.ts`, `.js` | Function & class components, JSX elements, hooks (`useState`, `useReducer`), Context (`createContext`/`useContext`), React Router, `useSWR`, `useQuery`, Zustand stores |
| **Next.js** | `.tsx`, `.jsx`, `.ts`, `.js` | App Router (`app/**`), Pages Router (`pages/**`), Server & Client components (`'use client'`), API routes (`app/api/**`) |
| **Inertia (Vue / React / Svelte)** | `.vue`, `.tsx`, `.jsx`, `.svelte` | `resources/{js,ts}/Pages` routing, persistent layouts, `router` / `useForm` / `<Link>` / `usePage` state & Ziggy `route()` flows |
| **Astro** | `.astro`, `.ts`, `.js` | Islands architecture (`client:*` directives), component imports, frontmatter `interface Props` / `type Props` type enrichment (`enrichContractWithTypes`) & slots |
| **Angular** | `.ts`, `.html` | Component contract enrichment (`enrichContractWithTypes`) for `@Input`, `@Output`, `input()`, `input.required()`, `output()`, `model()`, and `model.required()` |
| **Svelte (4 & 5)** | `.svelte`, `.ts`, `.js` | Svelte 5 Runes (`$state`, `$derived`, `$props`, `$bindable`), Svelte 4 reactive statements (`$:`), SvelteKit routes (`+page.svelte`, `+server.ts`) |

> **Static Analysis Scope:** Strata analyzes source files and configuration statically—it does not execute the application or guarantee exhaustive runtime coverage. Dynamic expressions, forwarding, and runtime behavior still require verification in your project. See the [Official Documentation](https://strata.dimasseto.id) ([`docs/site/`](docs/site/index.md)) for full tool contracts, response budgets, and known limits.

---

## Installation

### Standalone Binary (Zero Dependencies)

Download and install the compiled single binary without needing Node.js or Bun installed locally:

**Linux & macOS:**
```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/strata-mcp/master/scripts/install.sh | bash
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/Shironim/strata-mcp/master/scripts/install.ps1 | iex
```

### Via Bun Package Manager

```bash
bun add -g @dimassetoid/strata-mcp
```

*(You can also run commands directly with `bunx --package @dimassetoid/strata-mcp strata <command>`)*

---

## Quick Start & AI Agent Setup

Run `strata init` in your project root to set up `.strata/graph.db`, MCP configs, and agent skills:

```bash
strata init
```

You can target a specific AI harness directly (only Antigravity, Claude Code, Codex, and OpenCode are supported):

```bash
strata init --harness antigravity   # Google Antigravity (.agents/skills/, .agents/rules/, .agents/hooks/ + global MCP)
strata init --harness claude        # Claude Code (.mcp.json, .claude/settings.json, .claude/skills/, .claude/hooks/)
strata init --harness codex         # OpenAI Codex (.codex/config.toml, .codex/skills/, .codex/hooks/)
strata init --harness opencode      # OpenCode (opencode.json, .opencode/skills/, .opencode/plugins/)
```

---

## CLI Reference

### Operational Commands

| Command | Description |
|---|---|
| `strata serve [--no-daemon]` | Start MCP server (auto-attaches/spawns shared user daemon in `$XDG_RUNTIME_DIR/strata-mcp/daemon.sock` or `~/.strata/run/daemon.sock`, or `--no-daemon` / `STRATA_NO_DAEMON=1`) |
| `strata daemon status \| stop` | Inspect or stop the shared per-user Strata background daemon (idle timeout via `STRATA_DAEMON_IDLE_MS`, log in `~/.strata/daemon.log`) |
| `strata init [dir]` | Initialize `.strata/graph.db`, MCP configs, and agent skills |
| `strata sync [dir]` | Incrementally update `.strata/graph.db` (Git-delta / mtime / adaptive parallel worker pool) |
| `strata stats [dir]` | View local MCP telemetry (latency, request counts, errors) |
| `strata update [version]` | Update `strata` across standalone binary, `bun` global, or `npm` global installs (`--check`, `--json`) |

### Analysis Commands (Core 5 Primitives)

| Command | Description |
|---|---|
| `strata map [dir]` | Map projects, frameworks, routes, files, or health candidates |
| `strata inspect <file>` | Inspect file outline, resolved props/slots contract, and HTTP boundaries |
| `strata graph <query> [file]` | Query `definition`, `references`, `call_hierarchy`, `component_tree`, `state_flow`, or `impact` |
| `strata read [file]` | Read a bounded, hash-verified source slice (`--ref`, `--symbol-id`, `--symbol`, `--block`, `--lines`) |
| `strata search <query>` | Search symbols, `component_usage`, `prop_usage`, or scoped text |

The remaining 7 tools (`get_wake_up`, `plan_task`, `explain_component`, `get_change_impact`, `get_untested_components`, `remember_decision`, `query_decisions`) are exposed over MCP (`strata serve`).

---

## Documentation

Full documentation is hosted at **[strata.dimasseto.id](https://strata.dimasseto.id)** and maintained in [`docs/site/`](docs/site/index.md):

- [Introduction & Workflow](docs/site/index.md) — Overview, supported frameworks, and static-analysis boundaries
- [Installation & CLI](docs/site/guide/installation.md) — Standalone binary, Bun/npm setup, `strata update`, and CLI reference
- [Client Setup & Hooks](docs/site/guide/clients.md) — Antigravity, Claude Code, Codex, OpenCode, shared daemon, and post-write sync hooks
- [MCP Tools Reference](docs/site/tools/index.md) — `map_workspace`, `inspect_file`, `query_graph`, `read_slice`, and `search_code`
- [SQLite Index & Monorepo Sync](docs/site/platform/storage-and-sync.md) — `.strata/graph.db`, `WorkspacePolicy`, `git-delta` sync, and Recursive CTE graph queries
- [TypeScript Engine & Frameworks](docs/site/platform/semantic-engine.md) — `FrameworkPlugin` hooks, SFC IR cache, `RuntimeContainer`, and `AnalysisSupervisor`
- [Budgets, Limits & Telemetry](docs/site/platform/limits-and-logging.md) — `QueryEnvelope`, verification tiers, `sourceRef` handles, `max_bytes`, and `strata stats`
- [Resources, Explorer & Prompts](docs/site/platform/resources-and-prompts.md) — Interactive Strata Explorer UI (`ui://strata/explorer.html`), resources, and workflow prompts

## Development

```bash
# Clone and install dependencies
git clone https://github.com/Shironim/strata-mcp.git
cd strata-mcp
bun install

# Build the Explorer asset used by the MCP integration test
bun run lint
bun run typecheck
bun run build
bun test
```

---

## License

[MIT](LICENSE) © shironim
