---
title: plan_task
description: Dynamic task router returning ordered Strata tool calls and token budget estimates for a free-form intent.
badge: Planner
---

`plan_task` acts as a dynamic intent router: given a free-form task description and optional target, it recommends the optimal ordered sequence of Strata tool calls and estimated token budgets without trial-and-error.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `intent` | `string` (**required**) | — | Task or question description (e.g. `"audit unused props in CheckoutForm.vue"`). |
| `target` | `{ file?, symbol?, symbol_id?, member? }` | — | Optional target file, symbol, `symbol_id`, or member. |
| `root` | `string` | session root | Optional workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |
