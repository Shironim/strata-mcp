---
title: inspect_file
description: Inspect symbol outlines, template landmarks, TypeScript props/emits/slots, and outbound HTTP/Inertia calls without reading file bodies.
badge: Types
---

`inspect_file` lets an agent inspect a component or TypeScript/JavaScript module's public interface without loading the whole file body.

## Parameters

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `path` | `string` *(required)* | — | Absolute or workspace-relative path (`.vue`, `.tsx`, `.jsx`, `.svelte`, `.astro`, `.ts`, `.js`, `.mts`, `.mjs`, `.cts`, `.cjs`). |
| `root` | `string` | session root | Workspace root directory. |
| `sections` | `Array<'outline' \| 'template_outline' \| 'contract' \| 'boundaries' \| 'imports'>` | `['outline', 'contract', 'boundaries']` | Which sections to include. Pass `'template_outline'` explicitly for SFC/JSX structural landmarks. |
| `resolve_types` | `boolean` | `true` | Use the TypeScript TypeChecker to expand external types and resolve 1-hop composable HTTP calls. Set `false` for fast graph-only reads. |
| `format` | `'text' \| 'json'` | `'text'` | Output format. |
| `expected_revision` | `string` | — | Snapshot token from a prior call; rejects with `STALE_REVISION` if the index changed. |
| `max_bytes` | `integer` (`>= 512`) | `16384` | Maximum UTF-8 response size. |

## What Each Section Returns

- **`blockMetrics`** *(always included when available)*: Line breakdown (`totalLines`, `scriptLines`, `scriptSetupLines`, `templateLines`, `styleLines`) for SFC and JSX files.
- **`outline`**: Every symbol in the file (`component`, `function`, `class`, `method`, `composable`, `store`, `context`, `type`, `interface`, `enum`, `variable`) with line ranges, `symbolId`, and a hash-verified `sourceRef`.
- **`template_outline`** *(opt-in via `sections`)*: Structural template landmarks (`overlay`, `tabs`, `conditional`, `form`, `table`, `section`) with tags, conditions/labels, line spans, and nesting depth.
- **`contract`**:
  - Expands external cross-package types, generics, `Omit<>`, `Pick<>`, and intersections via TypeScript (e.g. Vue `defineProps<Omit<OrderDTO, 'internalNote'> & { compact?: boolean }>()`, React `interface Props extends BaseProps` / `forwardRef` / `memo`, Svelte `$props<T>()`), as well as runtime Vue `defineProps(['a', 'b'])` and `defineProps({ ... })` option objects including `PropType<T>`.
  - Lists `props`, `emits`, `models` (`defineModel` / `v-model`), `slots`, `renderedComponents`, `renderedEdges` (capped at `200`; emits `RENDERED_EDGES_TRUNCATED` if exceeded), and `renderBoundary` (`'client'` | `'server'` | `'island'` | `'universal'`).
- **`boundaries`**:
  - Finds inline HTTP and Inertia calls (`fetch`, `$fetch`, `useFetch`, `useAsyncData`, Axios, `useSWR`, `useQuery`, Inertia `router`/`useForm`/`<Link>` with `only: [...]` partial reload keys and Ziggy `route('...')` URLs) plus 1-hop calls made inside imported or Nuxt auto-imported composables.
  - Matches outbound URLs against indexed fullstack API routes (`server/api/**`, `app/api/**`) to provide a `backendTargetHint`.
  - Emits `DYNAMIC_HTTP_METHOD` when the HTTP method is computed at runtime.
- **`imports`**: Static and dynamic imports with their resolved workspace path or package name.
- **`omissions`**: Flags dynamic prop spreads (`v-bind="attrs"`, `{...props}`) with `sourceRef` handles so the agent knows what must be checked manually.
