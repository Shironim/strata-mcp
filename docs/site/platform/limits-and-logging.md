---
title: Budgets, Limits & Telemetry
description: Uniform QueryEnvelope contract, verification tiers, hash-verified sourceRef handles, response budgets, and local JSONL logging.
badge: Platform
---

Every Strata tool returns a uniform `QueryEnvelope<TData>` (`schemaVersion: "2.1"`) so AI agents know not only *what* was found, but *how* it was verified, at which `workspaceRevision`, and *what* static boundaries require manual review.

## `QueryEnvelope<TData>` Contract

| Field | Type | Contract |
| :--- | :--- | :--- |
| `schemaVersion` | `string` | Envelope contract version (`"2.1"`), emitted uniformly by all 12 tools. |
| `scope` | `string` | Canonical workspace root, package scope, or target file path inspected. |
| `verification` | `'graph' \| 'semantic' \| 'syntax-fallback'` | `semantic` (SQLite index + TypeScript `LanguageService`), `graph` (SQLite Schema v3 index), or `syntax-fallback` (AST fallback when semantic expansion fails). |
| `workspaceRevision` | `string?` | Deterministic index revision token (`rev:<epoch>:<digest8>`) for cross-call snapshot consistency. |
| `data` | `TData` | Tool-specific payload (`packages`, `routes`, `files`, `flows`, `health`, `outline`, `contract`, `boundaries`, `items`, `summaryByPackage`, `tree`, `content`, or `matches`). |
| `pagination` | `PaginationMeta?` | Present on pageable collections: `{ total, limit, offset, hasMore, nextCursor }` with `o_<offset>@<workspaceRevision>`. |
| `omissions` | `OmissionRecord[]` | Unresolvable static-analysis boundaries (`DYNAMIC_SPREAD` for `v-bind="obj"` or `{...props}`) with `filePath`, `line`, `column`, `reason`, and a hash-bound `sourceRef`. |
| `diagnostics` | `DiagnosticRecord[]` | Actionable warnings and state signals (`STALE_CURSOR`, `SYNC_FORCED`, `BUDGET_AUTO_PAGINATED`, `MINIFIED_LINE_WINDOWED`, `RENDERED_EDGES_TRUNCATED`, `STATE_FLOW_NO_MATCHES`, `CONTRACT_TYPES_UNRESOLVED`, `SEMANTIC_PROP_EXPANSION_FAILED`, `DYNAMIC_HTTP_METHOD`, `COMPONENT_TREE_TRUNCATED`, `SLICE_TRUNCATED`, plus health/router file-read diagnostics). |

## Snapshot Consistency & Hash-Verified `sourceRef`

- **Atomic snapshot guard (`expected_revision`)**: Pass the `workspaceRevision` from a prior call into `expected_revision` on any tool. If the index changed between calls, Strata fails deterministically with `[STALE_REVISION]` instead of mixing edges across edits.
- **Hash-verified `sourceRef` handles**: All tools exchange deterministic handles formatted as `ref:<hash8>:<startOffset>-<endOffset>@<filePath>`, where `<hash8>` is the first 8 hex characters of the file's SHA-256 content hash. When passed to `read_slice(source_ref)`, Strata recomputes the on-disk SHA-256 prefix and rejects modified files with `[STALE_SOURCE]`.

## Response Budgets & Wire Format

- **Default response budgets**: `max_bytes` defaults to `16384` UTF-8 bytes (`32768` for `map_workspace` with `view: "health"`, minimum `512`). When output exceeds `max_bytes`, Strata first applies graceful **auto-pagination/trimming** (`BUDGET_AUTO_PAGINATED` on list/health views including `untypedVueScripts`/`directStorageAccess`, `get_untested_components`, `get_change_impact`, and `explain_component` usage/tests while preserving `directDependents` and `decisions`) or **progressive tree pruning** (`COMPONENT_TREE_TRUNCATED` on `component_tree`), returning `[BUDGET_RESPONSE_TOO_LARGE]` with a suggested `retryMaxBytes` only if a minimal payload cannot fit.
- **Wire-level `structuredContent` omission**: Both `format: "text"` (default) and non-UI successful `format: "json"` responses for core read tools omit `structuredContent` on the MCP wire to prevent `2×` byte overhead unless `include_structured: true` is passed, while structured agent tools (`map_workspace`, `plan_task`, `get_change_impact`, `remember_decision`, `query_decisions`, `explain_component`, `get_wake_up`, `get_untested_components`) and error responses retain `structuredContent` and account for its byte size during budget enforcement.

## Local Tool Telemetry (`strata stats`)

When `.strata/` exists in a workspace, Strata records JSON Lines entries to `.strata/strata.log` (never sent externally, rotated at `2 MiB` with one `.1` backup):

- Records `tool_call_completed` / `tool_call_failed` with `duration_ms`, `bytes_out`, `estimated_tokens`, `bloat_alert` (`>= 16 KiB`), and `contextSavingsPercent` (bytes saved by `read_slice`/`inspect_file` compared to full file reads), plus `index_sync_completed` stage timings.
- Sensitive strings such as raw code and search patterns are summarized by byte count rather than logged verbatim; output previews are disabled by default (`STRATA_LOG_PREVIEW=1` to opt in).

Inspect local telemetry anytime with:

```bash
strata stats .
strata stats . --days 30 --json
```
