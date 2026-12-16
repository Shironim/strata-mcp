---
title: query_decisions
description: Query recorded workspace-scoped architectural decisions with optional temporal as_of and tag filters.
badge: Memory
---

`query_decisions` recalls architectural decisions persisted via `remember_decision` for a specific file/symbol or across the workspace, with optional `as_of` point-in-time and `tag` filters.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `symbol_id` | `string` | — | Optional target `symbol_id` filter. |
| `file` | `string` | — | Optional target file path filter. |
| `symbol` | `string` | — | Optional target symbol name filter. |
| `tag` | `string` | — | Optional tag filter. |
| `as_of` | `string` | — | Optional ISO-8601 timestamp for point-in-time recall. |
| `include_invalidated` | `boolean` | `false` | Include decisions marked as invalidated. |
| `limit` | `integer` (`1..200`) | `50` | Maximum decisions to return. |
| `root` | `string` | session root | Optional workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |
