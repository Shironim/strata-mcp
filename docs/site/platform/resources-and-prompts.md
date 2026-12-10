---
title: Resources, Explorer & Prompts
description: Built-in MCP resources, the interactive Strata Explorer UI, and guided workflow prompts.
badge: Platform
---

Alongside its five tools, Strata exposes read-only MCP Resources, an interactive MCP App (`Strata Explorer`), and four workflow prompts.

## MCP Resources

All data resources accept an optional `?workspace=<path>` query parameter.

| Resource URI | Content Type | Description |
| :--- | :--- | :--- |
| `ui://strata/explorer.html` | `text/html;profile=mcp-app` | Interactive **Strata Explorer** UI for browsing workspace overview, routes, component trees, resolved props, impact sites, and unused component candidates. |
| `strata://project/overview` | `application/json` | Detected packages, frameworks, routers, and file/symbol/route totals. |
| `strata://components/index` | `application/json` | Up to 150 indexed component symbols (`symbols WHERE kind = 'component'`) with package-relative paths, `totalComponents`, and framework metadata without file bodies. |
| `strata://apps` | `application/json` | Strata Explorer entrypoints, workspace summary, and suggested next actions. |
| `strata://component/{name}` | `application/json` | Read-only component outline, TypeScript-resolved props/emits/models/slots, and outbound HTTP calls. |

## Workflow Prompts

Four built-in prompts guide AI agents through common tasks using Strata's tools:

1. **`open-apps`** (`workspace_path?`) — Opens the interactive Strata Explorer UI and summarizes package totals, routes, and component health.
2. **`onboard-workspace`** (`package?`) — Maps a new repo or monorepo package (`map_workspace`) and inspects key entrypoints (`inspect_file`).
3. **`trace-bug`** (`target`) — Finds a symbol (`search_code`), traces state flow or call chains (`query_graph`), and reads exact lines (`read_slice`).
4. **`safe-refactor`** (`component`, `member?`) — Checks the component's contract (`inspect_file`), maps upward consumers (`component_tree`), and computes verified edit sites plus dynamic-spread omissions (`impact`).
