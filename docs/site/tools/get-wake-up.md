---
title: get_wake_up
description: Compact (~300 token) session briefing with frameworks, totals, active architectural decisions, and workspace warnings.
badge: Briefing
---

`get_wake_up` is the recommended first call in a new coding session. It summarizes detected frameworks, package/file/route totals, active architectural decisions, and workspace warnings in a compact briefing.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `max_decisions` | `integer` (`1..25`) | `8` | Maximum number of active architectural decisions to include. |
| `max_routes` | `integer` (`1..30`) | `10` | Maximum number of representative routes to include. |
| `root` | `string` | session root | Optional workspace root directory. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |
