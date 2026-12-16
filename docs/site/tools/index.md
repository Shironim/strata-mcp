---
title: Tools Overview
description: How Strata's 12 MCP tools work together in a typical AI coding workflow.
badge: MCP Tools
---

Strata exposes **12 MCP tools** (5 core cognitive primitives + 7 agent-first planning, composite explanation, impact, test-mapping, and decision-memory tools). They are designed to be used in a simple, predictable order so AI agents only read the code they actually need:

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
| [`get_wake_up`](/docs/tools/get-wake-up) | Compact (~300 token) session briefing (frameworks, routes, decisions, warnings) | SQLite index + decisions |
| [`plan_task`](/docs/tools/plan-task) | Dynamic intent router returning ordered tool steps and token budget estimates | Tool planner |
| [`explain_component`](/docs/tools/explain-component) | Composite contract, usage, routes, state, tests, decisions, and risk in one call | SQLite index + TypeScript LS + test mapper |
| [`get_change_impact`](/docs/tools/get-change-impact) | Decision-ready risk level, affected components/routes/state/tests, and decisions | SQLite index + TypeScript LS + test mapper |
| [`get_untested_components`](/docs/tools/get-untested-components) | Component-to-test coverage mapping (`covered`, `rendered_no_assertion`, `imported_not_rendered`, `untested`) | SQLite index + workspace test scanner |
| [`remember_decision`](/docs/tools/remember-decision) | Persist workspace-scoped architectural decisions across resyncs | SQLite (`decisions` table) |
| [`query_decisions`](/docs/tools/query-decisions) | Recall recorded decisions with `as_of`, `tag`, and invalidation filters | SQLite (`decisions` table) |

## Common Response Options & Budgets

All tools share consistent conventions:

- **`format`**: Defaults to `"text"` (compact, token-friendly output). Pass `"json"` when you need serialized envelope JSON in `content`.
- **`include_structured`**: By default, non-UI core tools omit `structuredContent` on the MCP wire unless `include_structured: true` is passed, while structured agent tools (`map_workspace`, `plan_task`, `get_change_impact`, `explain_component`, `get_wake_up`, `get_untested_components`, `remember_decision`, `query_decisions`) declare `outputSchema` in `tools/list` and include `verdict` and `nextSteps` in `structuredContent`.
- **`expected_revision`**: Optional `workspaceRevision` token returned by a prior call. If the workspace index changed since that revision, Strata rejects the call with `[STALE_REVISION]`.
- **`limit` & `cursor`**: Paginated tools return `nextCursor` (`o_<offset>@<workspaceRevision>`) when more items are available. If the index changes between pages, Strata emits a `STALE_CURSOR` diagnostic.
- **`max_bytes`**: Defaults to `16384` UTF-8 bytes (`32768` for `map_workspace` with `view: "health"`). When a response exceeds `max_bytes`, Strata first attempts graceful **auto-pagination/trimming** (`BUDGET_AUTO_PAGINATED` for list views, `get_untested_components`, `health` candidate lists including `untypedVueScripts`/`directStorageAccess`, `get_change_impact`, and `explain_component` usage/test lists) or **progressive tree pruning** (`COMPONENT_TREE_TRUNCATED` for `component_tree`). If no complete payload fits, it returns `BUDGET_RESPONSE_TOO_LARGE` with a suggested `retryMaxBytes`.
