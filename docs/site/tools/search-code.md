---
title: search_code
description: Search workspace symbols, component render sites, prop usages, or literal/regex text in-process.
badge: Search
---

`search_code` runs completely in-process (no external `rg` or subprocess spawning required) and returns `symbol_id` and hash-verified `source_ref` handles ready to pass into `inspect_file`, `query_graph`, or `read_slice`.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `query` | `string` *(required)* | — | Symbol name, component name, prop/event name, literal text, or regex pattern. |
| `kind` | `'symbol' \| 'component_usage' \| 'prop_usage' \| 'text'` | `'symbol'` | Search mode. |
| `symbol_kinds` | `string[]` | — | Filter for `kind: "symbol"` (e.g. `['component', 'store', 'composable', 'function', 'context']`). |
| `package` | `string` | — | Restrict search to one monorepo package. |
| `path_prefix` | `string` | — | Optional relative directory prefix filter. |
| `case_sensitive` | `boolean` | `false` | Enforce case-sensitive matching (useful to distinguish PascalCase components like `<Button>` from HTML `<button>`). |
| `regex` | `boolean` | `false` | When `true` (with `kind: "text"` only), interprets `query` as a JavaScript `RegExp`. |
| `aggregate_only` | `boolean` | `false` | Return compact per-file hit counts (`{ totalHits, totalFiles, topFiles }`) instead of individual match lines; removes the 500-match cap in `kind: "text"`. |
| `limit` | `integer` (`1..500`) | `30` | Maximum matches returned per page (or `topFiles` count when `aggregate_only: true`). |
| `cursor` | `string` | — | Pagination cursor (`o_<offset>@<workspaceRevision>`). |
| `root` | `string` | session root | Workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |

## Search Modes

- **`symbol`**: Fast workspace-wide symbol lookup powered by SQLite FTS5 (`bm25` ranking).
- **`component_usage`**: Finds where a component is rendered in templates or JSX across packages—handles kebab-case and PascalCase matching, distinguishes PascalCase HTML-homonym components (`<Button>`, `<Select>`, `<Dialog>`, `<Input>`, `<Table>`, `<Label>`) from native HTML tags, and resolves barrel re-export targets (`targetFilePath`, `targetSymbolId`).
- **`prop_usage`**: Finds every render site passing a specific prop or event listener.
- **`text`**: Scoped literal or regex (`regex: true`) search over indexed frontend files (capped at 500 matches unless `aggregate_only: true` is set).
