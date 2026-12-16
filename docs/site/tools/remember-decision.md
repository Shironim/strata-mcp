---
title: remember_decision
description: Persist a workspace-scoped architectural decision, rationale, and tags in SQLite for cross-session recall.
badge: Memory
---

`remember_decision` persists a workspace-scoped architectural decision, rationale, and optional tags linked to a component or symbol in SQLite so future sessions and impact checks can recall it.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `decision` | `string` (**required**) | — | Concise architectural decision statement. |
| `reason` | `string` (**required**) | — | Why this decision was made or constraints behind it. |
| `symbol_id` | `string` | — | Optional target `symbol_id`. |
| `file` | `string` | — | Optional target file path. |
| `symbol` | `string` | — | Optional target symbol name. |
| `tags` | `string[]` | — | Optional tags for filtering in `query_decisions`. |
| `invalidate_previous` | `boolean` | `false` | When `true`, marks prior active decisions for the same target as invalidated. |
| `root` | `string` | session root | Optional workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |
