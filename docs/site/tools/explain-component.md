---
title: explain_component
description: Composite component explainer returning contract, usage, affected routes, state dependencies, tests, decisions, and risk in one call.
badge: Composite
---

`explain_component` aggregates a component's public contract (`props`, `emits`, `models`, `slots`), usage sites, affected routes, state dependencies, linked test files, active architectural decisions, and risk level in a single call. Under tight `max_bytes`, it auto-trims usage/test lists while preserving `directDependents` and active decisions.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `path` | `string` (**required**) | — | Component file path relative to workspace root or absolute path. |
| `resolve_types` | `boolean` | `true` | Resolve TypeScript prop/emit/model types via the TypeScript Language Service. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `root` | `string` | session root | Optional workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |
