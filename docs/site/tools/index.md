---
title: Tools Overview
description: How Strata's five MCP tools work together in a typical AI coding workflow.
badge: MCP Tools
---

Strata exposes **5 MCP tools**. They are designed to be used in a simple, predictable order so AI agents only read the code they actually need:

1. **Orient first (`map_workspace`)** — see packages, frameworks, routes, file lists, HTTP/Inertia flows, or health hotspots without reading file contents.
2. **Inspect interfaces (`inspect_file`)** — read a file's symbol outline, template landmarks, TypeScript/runtime-resolved props/emits/slots, and outbound HTTP/Inertia calls without reading the full implementation.
3. **Trace relationships (`query_graph`) or find usages (`search_code`)** — check definitions, references, call chains, component trees, state flow, or refactor impact across packages.
4. **Read exact code (`read_slice`)** — fetch only the specific symbol body, SFC block, or line range using the `source_ref` or `symbol_id` returned by earlier tools.

## Tool Summary

| Tool | Primary Purpose | Backing Engine |
| :--- | :--- | :--- |
| [`map_workspace`](/docs/tools/map-workspace) | Packages, frameworks, routes, file lists, outbound flows, health diagnostics | SQLite index |
| [`inspect_file`](/docs/tools/inspect-file) | Symbol outline, template landmarks, props/emits/models/slots, rendered edges, HTTP/Inertia calls | SQLite index + TypeScript Language Service |
| [`query_graph`](/docs/tools/query-graph) | Definitions, references, call hierarchy, component tree, state flow, impact | SQLite index + TypeScript Language Service |
| [`read_slice`](/docs/tools/read-slice) | Bounded, hash-verified source slices | Direct disk read + SHA-256 check |
| [`search_code`](/docs/tools/search-code) | Symbol search (FTS5), component usage, prop usage, literal/regex text | SQLite FTS5 + in-process scanner |

## Common Response Options & Budgets

All tools share consistent conventions:

- **`format`**: Defaults to `"text"` (compact, token-friendly output). Pass `"json"` when you need serialized envelope JSON in `content`.
- **`include_structured`**: By default, successful responses omit `structuredContent` on the MCP wire (for both `"text"` and `"json"`) unless `include_structured: true` is passed or the tool attaches an MCP App UI resource (`map_workspace`).
- **`expected_revision`**: Optional `workspaceRevision` token returned by a prior call. If the workspace index changed since that revision, Strata rejects the call with `[STALE_REVISION]`.
- **`limit` & `cursor`**: Paginated tools return `nextCursor` (`o_<offset>@<workspaceRevision>`) when more items are available. If the index changes between pages, Strata emits a `STALE_CURSOR` diagnostic.
- **`max_bytes`**: Defaults to `16384` UTF-8 bytes (`32768` for `map_workspace` with `view: "health"`). When a response exceeds `max_bytes`, Strata first attempts graceful **auto-pagination** (`BUDGET_AUTO_PAGINATED` for list views and health lists) or **progressive tree pruning** (`COMPONENT_TREE_TRUNCATED` for `component_tree`). If no complete payload fits, it returns `BUDGET_RESPONSE_TOO_LARGE` with a suggested `retryMaxBytes`.
