---
title: get_change_impact
description: Decision-ready frontend change impact analysis with affected components, routes, state flow, tests, risk score, and decisions.
badge: Impact
---

`get_change_impact` composes impact sites, upward component tree, affected routes, state flow, risk score, omissions, and linked architectural decisions for a target symbol or file.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `target` | `{ symbol_id?, file?, symbol?, member? }` (**required**) | — | Target symbol or file to analyze. |
| `max_depth` | `integer` (`1..12`) | — | Maximum upward traversal depth. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `root` | `string` | session root | Optional workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |
