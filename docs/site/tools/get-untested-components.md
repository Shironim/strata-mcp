---
title: get_untested_components
description: Map UI components against workspace test files across all supported frameworks with cursor and auto-pagination.
badge: Tests
---

`get_untested_components` maps UI components against workspace test files across all supported frameworks, classifying coverage as `covered`, `rendered_no_assertion`, `imported_not_rendered`, or `untested`.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `package` | `string` | — | Optional package key filter. |
| `file` | `string` | — | Optional target component file to inspect tests for. |
| `include_covered` | `boolean` | `false` | Include components classified as `covered`. |
| `limit` | `integer` (`1..200`) | `50` | Maximum items per page. |
| `cursor` | `string` | — | Pagination cursor returned by a previous call. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `root` | `string` | session root | Optional workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |
