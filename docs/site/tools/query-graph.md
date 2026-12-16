---
title: query_graph
description: Trace definitions, references, call chains, component trees, state flow, and refactor impact across files and monorepo packages.
badge: Graph
---

`query_graph` answers cross-file relationship questions by combining fast SQLite candidate filtering with scoped TypeScript Language Service verification. In monorepos, results are grouped by package.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `query` | `'definition' \| 'references' \| 'call_hierarchy' \| 'component_tree' \| 'state_flow' \| 'impact'` *(required)* | — | Query mode. |
| `target` | `{ symbol_id?, file?, symbol?, member?, line?, column? }` *(required)* | — | Target symbol, file, prop/event name, or cursor position. |
| `direction` | `'up' \| 'down' \| 'both'` | `'up'` | Traversal direction for `call_hierarchy` and `component_tree`. |
| `scope` | `{ packages?, max_depth?, internal_only?, exclude_paths? }` | `max_depth: 4` | Limit traversal to `packages`, `max_depth` (`1..8`), `internal_only` (boolean, for `call_hierarchy` `down` to omit unresolved/external calls), or `exclude_paths` (`string[]`, relative path fragments omitted in `component_tree`). |
| `group_by` | `'none' \| 'target'` | `'none'` | For `call_hierarchy`: `'target'` merges repeated calls to the same target into one item with `callCount` and `lines[]`. |
| `exclude_generated` | `boolean` | `true` | For `references`, `impact`, and `component_tree`: excludes framework-generated directories (`.nuxt/`, `.next/`, `dist/`, `build/`, `.output/`, `.svelte-kit/`) and emits a summary diagnostic. |
| `summary_only` | `boolean` | `false` | When `true`, omits detailed `items`/`tree` lists and returns counts and package summaries only. |
| `include_fields` | `string[]` | — | Whitelist of item fields to retain on `items` (token-efficient field selection). |
| `exclude_fields` | `string[]` | — | Blacklist of item fields to omit from `items`. |
| `limit` | `integer` (`1..500`) | `30` | Maximum items returned per page. |
| `cursor` | `string` | — | Pagination cursor (`o_<offset>@<workspaceRevision>`). |
| `root` | `string` | session root | Workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |

## Query Modes

- **`definition`**: Go to Definition across files, barrel re-exports, workspace `package.json#exports`, and Nuxt `.nuxt/imports.d.ts`.
- **`references`**: Find All References across `.ts`, `.tsx`, `.vue`, `.svelte`, and `.astro` with line/column positions mapped back to original source files, plus SQLite graph edges to catch Nuxt auto-imports even if `.nuxt/imports.d.ts` has not been generated yet.
- **`call_hierarchy`**: Callers (`up`), callees (`down`), or `both` for functions, composables, event handlers, and outbound HTTP calls. Uses internal-first ordering so calls resolved to workspace files appear before external/unresolved calls.
- **`component_tree`**: Upward consumers (`up`), downward rendered children (`down`), or `both` (separating `ancestors` from downward `children`) across packages, including through barrel re-exports. Nodes carry `nodeKind` (`'component' | 'route' | 'file'`) and traversal is capped at 500 nodes per query (`COMPONENT_TREE_TRUNCATED` if reached).
- **`state_flow`**: Readers, writers, watchers, and providers/consumers for Pinia stores (`use*Store` or by `storeId`), Zustand (`create`/`createStore`), Nuxt `useState()`, Inertia `usePage()` / `$page.props` (`inertia:$page.props`), Vue reactive singletons (`ref`/`reactive`), Svelte stores/runes (`writable`/`readable`/`derived`/`$state`), Nanostores (`atom`/`map`), React Context, and Vue `provide`/`inject`. Emits `STATE_FLOW_NO_MATCHES` when no indexed edges match.
- **`impact`**: Lists verified edit sites when changing a component, prop, event, slot, or symbol, along with explicit `omissions` for dynamic spreads (`v-bind`, `{...props}`) and auto-attached workspace `decisions` when present.

## Example

```json
{
  "query": "impact",
  "target": {
    "file": "apps/web/components/ui/button/Button.vue",
    "member": "variant"
  }
}
```
