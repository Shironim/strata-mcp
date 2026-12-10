---
title: read_slice
description: Read a targeted, hash-verified slice of source code instead of loading an entire file.
badge: Read
---

`read_slice` fetches only the exact symbol body, SFC block, or line range you need after orienting with `map_workspace`, `inspect_file`, `query_graph`, or `search_code`.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `source_ref` | `string` | — | Hash-verified handle (`ref:<sha8>:<start>-<end>@<path>`) returned by another tool. |
| `symbol_id` | `string` | — | Stable `symbolId` handle to read its exact declaration body. |
| `path` | `string` | — | File path (used with `symbol`, `block`, or `lines`; when passed alone, defaults to `[1, max_lines]`). |
| `symbol` | `string` | — | Symbol name inside `path`. |
| `block` | `'script' \| 'scriptSetup' \| 'template' \| 'style'` | — | Specific single-file component block to read. |
| `lines` | `[number, number]` | `[1, max_lines]` | Explicit 1-based inclusive `[startLine, endLine]` range. |
| `context_lines` | `integer` (`0..20`) | `2` | Extra surrounding lines of context. |
| `max_lines` | `integer` (`1..400`) | `80` | Maximum lines returned per call (`SLICE_TRUNCATED` diagnostic if exceeded). |
| `root` | `string` | session root | Workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |

## Safety Checks & Windowing

- **Stale file detection**: Every `source_ref` embeds the first 8 hex characters of the file's SHA-256 hash. If the file changed on disk since the handle was issued, `read_slice` returns `[STALE_SOURCE]` instead of returning shifted lines.
- **Minified-line windowing**: Lines exceeding `MAX_LINE_CHARS = 1200` characters are automatically windowed around the target offset with `... [minified prefix/suffix omitted]` markers and a `MINIFIED_LINE_WINDOWED` diagnostic.
- **Workspace boundary check**: Paths escaping `root` (such as `../../../etc/passwd`) are rejected with `[WORKSPACE_BOUNDARY_ERROR]`.
- **No index required**: Direct `read_slice` calls by `source_ref` or `path` + `block`/`lines` read directly from disk and work even before `strata init` has run.
