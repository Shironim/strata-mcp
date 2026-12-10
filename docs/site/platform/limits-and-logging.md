---
title: Budgets, Limits & Telemetry
description: Transparent response envelopes, verification tiers, static-analysis boundaries, and local JSONL logging.
badge: Platform
---

Every Strata tool returns a consistent `QueryEnvelope` (`schemaVersion: "2.1"`) so AI agents know not just *what* was found, but *how* it was verified, at which `workspaceRevision`, and *what* might have been skipped.

## Verification Tiers, Omissions & Diagnostics

Each tool response reports:

- **`scope`** & **`workspaceRevision`**: The workspace root, package, or file analyzed and the revision token (pass it back as `expected_revision` to guard multi-step workflows against concurrent edits).
- **`verification`**:
  - `semantic` — backed by both the SQLite index and TypeScript's Language Service / TypeChecker.
  - `graph` — backed by the SQLite index without running TypeScript type expansion.
  - `syntax-fallback` — syntax-level fallback used when TypeScript type resolution could not complete.
- **`omissions`**: Places static analysis cannot resolve automatically (such as `DYNAMIC_SPREAD` for `v-bind="obj"` or `{...props}`), returned with exact file/line `sourceRef` handles for manual review.
- **`diagnostics`**: Warnings and state signals including `STALE_CURSOR`, `SYNC_FORCED`, `BUDGET_AUTO_PAGINATED`, `MINIFIED_LINE_WINDOWED`, `RENDERED_EDGES_TRUNCATED`, `STATE_FLOW_NO_MATCHES`, `CONTRACT_TYPES_UNRESOLVED`, `DYNAMIC_HTTP_METHOD`, `COMPONENT_TREE_TRUNCATED`, and `SLICE_TRUNCATED` (plus `STALE_REVISION` / `STALE_SOURCE` error codes).

## Response Budgets & Wire Format

- **Default response budgets**: `max_bytes` defaults to `16384` UTF-8 bytes (`32768` for `map_workspace` with `view: "health"`). When output exceeds `max_bytes`, Strata first applies graceful auto-pagination (`BUDGET_AUTO_PAGINATED`) or component-tree pruning (`COMPONENT_TREE_TRUNCATED`) before returning `BUDGET_RESPONSE_TOO_LARGE` with a suggested `retryMaxBytes`.
- **Wire-level `structuredContent` omission**: Both `format: "text"` (default) and non-UI successful `format: "json"` responses omit `structuredContent` on the MCP wire to save tokens unless `include_structured: true` is passed (tools with an MCP App UI resource like `map_workspace` still attach `structuredContent` for the UI).

## Local Tool Telemetry (`strata stats`)

When `.strata/` exists in a workspace, Strata records JSON Lines entries to `.strata/strata.log` (never sent externally, rotated at `2 MiB` with one `.1` backup):

- Records tool calls (`tool_call_completed` / `tool_call_failed`) with duration (`duration_ms`), output bytes, estimated tokens, `bloat_alert` (`>= 16 KiB`), and `contextSavingsPercent` (bytes saved by `read_slice`/`inspect_file` compared to reading full source files), as well as `index_sync_completed` events with sync stage timings.
- Sensitive strings like raw code/patterns are summarized by byte count rather than logged verbatim; output previews are disabled by default (`STRATA_LOG_PREVIEW=1` to opt in).

Inspect local telemetry anytime with:

```bash
strata stats .
strata stats . --days 30 --json
```
