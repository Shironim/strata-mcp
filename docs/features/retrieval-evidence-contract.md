# Query Envelope, Verification Evidence & Response Budgets

## V2 `QueryEnvelope<TData>` Contract

Every V2 service (`mapWorkspace`, `inspectFile`, `queryGraph`, `readSlice`, `searchCode`) returns a uniform `QueryEnvelope<TData>` defined in `src/engine/v2/contracts.ts` and rendered by `src/tools/v2/formatter.ts`:

| Field | Type | Contract |
|---|---|---|
| `schemaVersion` | `string` | Envelope contract version (`'2.1'`), emitted uniformly by all 5 V2 services. |
| `scope` | `string` | Canonical workspace root, package scope, or target file path inspected by the query. |
| `verification` | `'graph' \| 'semantic' \| 'syntax-fallback'` | Evidence tier achieved: `'graph'` (SQLite Schema v3 index), `'semantic'` (SQLite index + TypeScript `LanguageService` / `TypeChecker`), or `'syntax-fallback'` (AST fallback when semantic expansion fails). |
| `workspaceRevision` | `string?` | Deterministic index revision token (`rev:<epoch>:<digest8>`) for snapshot consistency across calls. |
| `data` | `TData` | Tool-specific payload (`packages`, `routes`, `files`, `flows`, `health`, `outline`, `contract`, `boundaries`, `items`, `summaryByPackage`, `tree`, `content`, or `matches`). |
| `pagination` | `PaginationMeta?` | Present on pageable collections: `{ total, limit, offset, hasMore, nextCursor }`, where `nextCursor` uses deterministic offset encoding (`o_<offset>@<workspaceRevision>`). Emits `STALE_CURSOR` if the cursor revision mismatches the active workspace revision. |
| `omissions` | `OmissionRecord[]` | Static analysis boundaries that require manual inspection (such as `DYNAMIC_SPREAD` for `v-bind="obj"` or `{...props}`), including `code`, `filePath`, `line`, `column`, `reason`, and a hash-bound `sourceRef`. |
| `diagnostics` | `DiagnosticRecord[]` | Actionable warnings and boundaries (such as `BUDGET_AUTO_PAGINATED`, `STALE_CURSOR`, `CONTRACT_TYPES_UNRESOLVED`, `SEMANTIC_PROP_EXPANSION_FAILED`, `DYNAMIC_HTTP_METHOD`, `COMPONENT_TREE_TRUNCATED`, `SLICE_TRUNCATED`, or `STATE_FLOW_NO_MATCHES`). |

## Atomic Snapshot Guard (`expectedRevision` / `expected_revision`)

- Pass `expectedRevision` (or MCP tool parameter `expected_revision`) on any V2 service/tool call using the `workspaceRevision` returned by a prior call.
- If the workspace index revision changed between calls, Strata fails deterministically with `StaleRevisionError` (`[STALE_REVISION]`, including `{ expectedRevision, currentRevision }`) instead of silently mixing edges across edits.

## Hash-Verified `sourceRef` Handles

All 5 tools exchange deterministic source references (`src/engine/v2/source-ref.ts`) formatted as:

```text
ref:<hash8>:<startOffset>-<endOffset>@<filePath>
```

- `<hash8>` is the first 8 hex characters of the file's SHA-256 content hash (`shortHashFromFull(content_hash)` from SQLite or `shortHash(raw)` from disk).
- When passed to `read_slice(source_ref)`, Strata recomputes the on-disk file's SHA-256 prefix and rejects modified files with `[STALE_SOURCE]` so agents never read shifted byte spans.

## Response Formats, Pagination & `max_bytes` Budgets

| Parameter | Default | Contract |
|---|---|---|
| `format` | `'text'` | Compact, token-efficient text by default (`'text' \| 'json'`). In MCP stdio transport (`src/mcp.ts`), both `'text'` and non-UI successful `'json'` responses omit duplicate `structuredContent` unless `include_structured: true` is passed, preventing 2× byte-budget overhead; UI-backed tools (`map_workspace`) and error responses retain `structuredContent`. |
| `limit` & `cursor` | `100` (`map_workspace`) / `30` (`query_graph`, `search_code`) | `paginateItems` slices the ordered collection before reading file snippets or building heavy DTOs, returning `nextCursor: "o_<nextOffset>"` when `hasMore` is `true`. |
| `max_bytes` | `16384` (min `512`) | `fitEnvelopeResponseToBudget` (`src/tools/v2/formatter.ts`) first fits oversized responses gracefully: list views (`routes`, `files`, `flows`, `packages`, `items`, `matches`) auto-paginate via binary search with `nextCursor` + `BUDGET_AUTO_PAGINATED`, `view: "health"` progressively trims auxiliary candidate lists (including `stateCouplingHotspots`), and `componentTree` prunes depth/width with `COMPONENT_TREE_TRUNCATED`. `enforceResponseLimit` (`src/engine/context-budget.ts`) remains the final safety guard, returning `[BUDGET_RESPONSE_TOO_LARGE]` with `retryMaxBytes` only if even a minimal single-item response cannot fit. |

## Verification

- `tests/core/v2-query-services.test.ts`: `QueryEnvelope` structure, `verification` tiers, `omissions`, and `diagnostics` across all 5 services.
- `tests/core/scalability-optimizations.test.ts`: paginate-before-I/O, cursor pagination (`o_<offset>`), and `summaryByPackage` invariants.
- `tests/core/evaluation-remediations.test.ts`: auto-pagination under `max_bytes`, `componentTree` pruning, health budget trimming, single monorepo index, and multi-framework alias/health signals.
- `tests/core/source-reference.test.ts`: hash-bound `source_ref` validation and stale-source detection.
- `tests/core/audit-improvements-v013.test.ts`: `outline`/`template_outline` separation, `call_hierarchy` ordering/filtering/`group_by`, architectural health signals, async text search, and non-duplicated MCP JSON payloads.
- `tests/core/audit-v013-remediations.test.ts`: `read_slice` JSON format & `STALE_SOURCE`, strict `duplicateCandidates` filter, `component_tree` `nodeKind`, `map_workspace(view: "flows")`, and `stateCouplingHotspots` snapshot diff & budget trimming.
- `tests/core/multi-framework-state-coupling.test.ts`: Multi-framework state extraction, linker Pass 5 promotion/demotion, reactive singleton pruning, and `stateCouplingHotspots` / `stateFlow` accuracy across Vue, Nuxt, React, Next.js, Svelte, and Astro.
- `tests/integration/mcp-v2-protocol.test.ts`: serialized `max_bytes` size limits and MCP transport framing.

Owners: [contracts](../../src/engine/v2/contracts.ts),
[source-ref](../../src/engine/v2/source-ref.ts),
[catalog](../../src/tools/v2/catalog.ts),
[handlers](../../src/tools/v2/handlers.ts),
[formatter](../../src/tools/v2/formatter.ts),
[response budget](../../src/engine/context-budget.ts),
[MCP dispatcher](../../src/mcp.ts), [CLI dispatch](../../src/cli.ts).
