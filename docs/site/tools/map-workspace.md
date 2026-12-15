---
title: map_workspace
description: Orient in a frontend project or monorepo without reading file contents.
badge: Index
---

`map_workspace` gives an AI agent a quick map of the project from the SQLite index (typically under `30ms` once indexed). It works across single-repo apps, fullstack projects, monoliths, and monorepos.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `root` | `string` | session root | Workspace root directory. |
| `view` | `'overview' \| 'packages' \| 'routes' \| 'files' \| 'flows' \| 'health'` | `'overview'` | Which view to return. |
| `package` | `string` | — | Filter to a single monorepo package (e.g. `apps/web`, `packages/ui`). Supported across all views including `flows` and `health`. |
| `path_prefix` | `string` | — | Relative folder prefix filter for `files`, `flows`, and `health`. |
| `sort_by` | `'path' \| 'lines' \| 'template_lines' \| 'fan_out'` | `'path'` (`'score'` in `health`) | Sort order for `view: "files"` (`path`, `lines`, `template_lines`, `fan_out`) or `extractionCandidates` in `view: "health"`. |
| `exclude_glob` | `string \| string[]` | — | Glob pattern(s) to exclude relative paths in `files`, `flows`, and `health` (e.g. `"**/ui/**"`). |
| `categories` | `HealthCategory[]` | all 10 | Filter `view: "health"` sections: `unusedComponents`, `orphanFiles`, `couplingHotspots`, `circularDependencies`, `stateCouplingHotspots`, `extractionCandidates`, `duplicateCandidates`, `templateClones`, `untypedVueScripts`, `directStorageAccess`. |
| `force_sync` | `boolean` | `false` | Force a deterministic full re-index before running the query (emits `SYNC_FORCED`). |
| `snapshot` | `'save' \| 'diff' \| 'clear'` | — | For `view: "health"`: save a baseline in SQLite `meta`, diff current health against it, or clear it. |
| `snapshot_label` | `string` | `'baseline'` | Label used with `snapshot`. |
| `limit` | `integer` (`1..500`) | `100` | Maximum items returned per page. |
| `cursor` | `string` | — | Pagination cursor (`o_<offset>@<workspaceRevision>`) from a previous call. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `max_bytes` | `integer` (`>= 512`) | `16384` (`32768` for `health`) | Maximum UTF-8 response size. |

## Available Views

- **`overview` / `packages`**: Lists workspace packages (detected from `pnpm-workspace.yaml`, `package.json#workspaces`, or root), detected framework and router per package, and file/symbol/route totals. In MCP clients that support MCP Apps, this also opens the interactive **Strata Explorer** UI.
- **`routes`**: Lists page routes and API routes with URL paths, target files, route params, layouts, and render boundary (`client`, `server`, `island`, `universal`).
- **`files`**: Lists tracked frontend files per package with line counts, template lines, and render fan-out without reading file bodies.
- **`flows`**: Lists workspace outbound HTTP, Inertia (`router`, `useForm`, `<Link>`), and Ziggy `route()` calls matched against indexed backend API routes (`backendTargetHint`).
- **`health`**: Audits up to 10 architectural signals: unused components, orphan files, coupling hotspots, circular dependencies, state coupling hotspots, extraction candidates, duplicate candidates, template clone clusters, untyped Vue scripts (`untypedVueScripts`), and direct `localStorage`/`sessionStorage` access (`directStorageAccess`). In multi-package workspaces it includes `packageSummary`, and when `snapshot: "diff"` is used it returns a `diff` summary (`resolved`, `improved`, and `added` items). Defaults to `max_bytes: 32768`.

## Example

```json
{
  "view": "health",
  "package": "apps/web",
  "categories": ["unusedComponents", "extractionCandidates"],
  "sort_by": "template_lines",
  "snapshot": "diff"
}
```
