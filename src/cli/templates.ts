/**
 * Agent harness templates for Strata-MCP.
 * Generated into .agents/ during `strata init`.
 */
import { renderPlaybooksForSkill } from '../workflow-playbooks';

export const STRATA_FRONTEND_RULE = `<!-- managed-marker: strata-rule-v2 -->
# RULE: Strata-MCP Frontend Structural Intelligence Engine

## 1. Directive & Core Mission
Frontend templates interlace visual markup, design tokens, and domain logic. Use structural inspection to select interfaces, relationships or source regions relevant to the task. Prioritize using \`strata-mcp\` MCP tools over raw text grep, file search, or whole-file reads when analyzing frontend architecture, UI components, and reactivity flows:
- **Vue Single File Components (\`.vue\`) / Nuxt / Inertia (Vue 3)**
- **React / Next.js / Inertia (React) (\`.tsx\`, \`.jsx\`, \`.ts\`, \`.js\`)**
- **Svelte 4 & Svelte 5 Runes / Inertia (Svelte) (\`.svelte\`)**
- **Astro Islands (\`.astro\`)**

## 2. Canonical Tool Routing Matrix (V2)

| Frontend Scenario | Strata-MCP Tool | Advantage vs Raw File Reading |
|---|---|---|
| Orienting in workspace, packages, files, HTTP/Inertia flows, or static health | \`map_workspace(view: "overview" \\| "packages" \\| "files" \\| "flows" \\| "health")\` | Returns package topology, frameworks, file inventory, outbound HTTP/Inertia flows, or scoped health diagnostics (\`categories\`, \`package\`, \`path_prefix\`, \`exclude_glob\`, \`snapshot\`) without reading file bodies. |
| Extracting URL routes, route params, layouts, and API handlers | \`map_workspace(view: "routes")\` | Maps page sitemaps and server APIs across Nuxt (including layers), Next.js, Astro, SvelteKit, Vue Router, and Inertia. |
| Inspecting props, emits, models, slots, outline, and HTTP/Inertia boundaries | \`inspect_file\` | Returns TypeChecker-resolved (or runtime JS) contracts (\`props\`, \`emits\`, \`models\`, \`slots\`, \`renderedComponents\`), \`outline\`, \`template_outline\`, \`imports\`, and \`outboundHttp\` with \`backendTargetHint\`. |
| Go to definition, references, call hierarchy, component tree, state flow, or impact | \`query_graph\` | Traverses SQLite v3 graph + TypeScript Language Service (\`definition\`, \`references\`, \`call_hierarchy\`, \`component_tree\`, \`state_flow\`, \`impact\`). \`references\`/\`impact\` omit generated files (\`.nuxt/\`, \`dist/\`) by default (\`exclude_generated: true\`). |
| Searching symbols, template component usages, prop usages, or text | \`search_code\` | Bounded FTS5 + graph search across \`symbol\`, \`component_usage\`, \`prop_usage\`, and \`text\` modes returning hash-bound \`source_ref\` and \`symbol_id\` handles. |
| Reading targeted symbol body, SFC block, or line range | \`read_slice\` | Reads bounded, hash-verified source slices via \`source_ref\`, \`symbol_id\`, or \`path\` + (\`symbol\` / \`block\` / \`lines\`). |

## 3. Protocol & Execution Principles (Selective Context & Map First)
- **Workspace Scope & Freshness (\`root\`, \`expected_revision\`, \`force_sync\`):** Always pass explicit \`root\` when working across multiple repositories or if the MCP client does not supply active \`roots\`. Pass \`expected_revision\` (from a prior envelope) to guard multi-step edits against \`STALE_REVISION\`, or \`force_sync: true\` after external bulk changes.
- **Map First, Read Selectively:** Orient with \`map_workspace(view: "overview" | "routes" | "flows")\`, inspect target files with \`inspect_file\`, and fetch exact code only via \`read_slice\` using returned \`source_ref\` or \`symbol_id\`. Never construct line numbers or byte offsets manually.
- **Inspect Contracts Over Bodies:** Prefer \`inspect_file(path, sections: ["outline", "contract", "boundaries"])\` (add \`"template_outline"\` when mapping large templates) before reading implementation bodies.
- **Pre-Refactor Verification:** Before modifying component props, emits, or models, check consumers with \`query_graph(query: "impact")\` and \`search_code(kind: "component_usage" | "prop_usage")\`. Always inspect every \`DYNAMIC_SPREAD\` omission manually.
- **Evidence & Diagnostics:** Verify \`verification\` tier (\`graph\`, \`semantic\`, \`syntax-fallback\`), \`omissions\`, and \`diagnostics\` before concluding empty results mean absence.
- **Budget Control:** Responses default to \`16384\` UTF-8 bytes (\`32768\` for \`view: "health"\`). Narrow \`categories\`/\`package\`/\`path_prefix\`/\`sections\`/\`limit\`, or retry with a larger \`max_bytes\` when \`BUDGET_RESPONSE_TOO_LARGE\` occurs.
- **Format Discipline (Text vs JSON):** Prefer default \`format: "text"\` for human-readable analysis; use \`format: "json"\` when structured fields are needed.
- **Fullstack Handoff (if Septum is available):** When \`inspect_file(sections: ["boundaries"])\` or \`map_workspace(view: "flows")\` reports an outbound HTTP API with \`backendTargetHint\`, hand off the hint directly to \`septum_slice\` or \`septum_symbol\` when Septum MCP is available rather than grep-searching backend handlers.
`;

export const USE_STRATA_SKILL_TEMPLATE = `---
name: use-strata
description: >-
  Route frontend and fullstack JS/TS codebase mapping, symbol/contract inspection, graph navigation (definition, references, call_hierarchy, component_tree, state_flow, impact), selective source slicing, and code search using strata-mcp (map_workspace, inspect_file, query_graph, read_slice, search_code) across Vue, Nuxt, Inertia (Vue/React/Svelte), React, Next.js, Svelte, and Astro in single-repo, monolith, fullstack, or monorepo workspaces.
---
<!-- managed-marker: strata-skill-v2 -->

# use-strata — Static and Semantic Code Analysis for Frontend & Fullstack JS/TS

Strata combines a persistent SQLite symbol graph with a lazily loaded, per-project TypeScript Language Service (with Virtual TSX projection for \`.vue\`, \`.svelte\`, and \`.astro\` SFCs) so AI agents navigate unfamiliar repositories with IDE-level precision.

---

## 1. Core Architectural Principles & Rationale

### Component Interface Isolation vs. Template Ingestion
Frontend Single File Components (SFCs) and JSX files combine presentational markup (HTML/JSX), styles (CSS), reactive state, and business logic into single files.
- **Source Selection:** Reading full files via \`read_file\` to locate a single method or prop definition pulls unrelated template markup into context.
- **Interface Separation:** \`inspect_file\` isolates public component contracts (props, emits, slots, models), outlines, \`template_outline\`, outbound HTTP/Inertia boundaries, and imports without ingesting implementation bodies.

### Static AST Analysis Boundaries vs. Dynamic Execution
- **Verification Tiers:** Check \`VERIFICATION: tier=graph|semantic|syntax-fallback\` in every response before assuming completeness.
- **Dynamic Prop Spreading:** Dynamic prop spreads (\`{...props}\`, \`v-bind="$attrs"\`), dynamic component tags (\`<component :is="...">\`), and ambient event buses escape static dependency graphs. When flagged under \`OMISSIONS\` (\`DYNAMIC_SPREAD\`), verify the affected consumer manually.
- **Coordinate Determinism:** Anchor all claims and code edits to verified \`source_ref\` or \`symbol_id\` handles returned by Strata. Never invent line numbers.

---

## 2. Intent-to-Tool Routing Table

| Engineering Intent | Strata Tool | Primary Arguments (snake_case) | Operational Output & Scope |
|---|---|---|---|
| **Map workspace packages, routes, files, flows, or health** | \`map_workspace\` | \`view: "overview" \\| "packages" \\| "routes" \\| "files" \\| "flows" \\| "health"\`, \`package?\`, \`path_prefix?\`, \`exclude_glob?\`, \`categories?\`, \`sort_by?\`, \`snapshot?\`, \`force_sync?\`, \`expected_revision?\` | Bounded package topology, routes (incl. Inertia), file inventory, outbound HTTP/Inertia+Ziggy flows, or scoped health diagnostics. |
| **Inspect file outline, props/slots contract, & HTTP/Inertia boundaries** | \`inspect_file\` | \`path: "..."\`, \`sections?: ["outline", "template_outline", "contract", "boundaries", "imports"]\`, \`resolve_types?: true\` | Public contract, symbol outlines with \`symbolId\`/\`sourceRef\`, template landmarks, outbound HTTP/Inertia calls with \`backendTargetHint\`. |
| **Go to Definition / Find All References (cross-file, SFC, auto-imports)** | \`query_graph\` | \`query: "definition" \\| "references"\`, \`target: { symbol_id \\| file+symbol \\| file+line }\`, \`exclude_generated?: true\` | Semantic + graph-supplemented definitions and references across packages (generated \`.nuxt/\`/etc. omitted by default). |
| **Trace callers/callees, component tree, or state flow** | \`query_graph\` | \`query: "call_hierarchy" \\| "component_tree" \\| "state_flow"\`, \`direction?: "up" \\| "down" \\| "both"\`, \`scope?: { packages, max_depth, internal_only, exclude_paths }\`, \`group_by?: "none" \\| "target"\` | Caller/callee chains, separated \`ancestors\`/\`children\` component tree when \`both\`, and Pinia/Zustand/Nuxt/Inertia \`usePage\` state readers & writers. |
| **Compute refactor impact sites & dynamic omissions** | \`query_graph\` | \`query: "impact"\`, \`target: { file: "...", member?: "<propOrEvent>" }\`, \`exclude_generated?: true\` | Verified consumer sites plus \`DYNAMIC_SPREAD\` omissions requiring manual check. |
| **Read targeted symbol body or hash-verified slice** | \`read_slice\` | \`source_ref: "ref:..."\` or \`symbol_id: "..."\` or \`path\` + (\`symbol\` \\| \`block\` \\| \`lines\`) | Exact hash-verified source slice with \`STALE_SOURCE\` protection. |
| **Search unknown symbols, component usages, prop usages, or text** | \`search_code\` | \`query: "..."\`, \`kind?: "symbol" \\| "component_usage" \\| "prop_usage" \\| "text"\`, \`symbol_kinds?\`, \`package?\`, \`path_prefix?\`, \`case_sensitive?\`, \`regex?\`, \`aggregate_only?\` | Bounded FTS5 + graph matches returning \`symbol_id\` and \`source_ref\` handles. |

---

## 3. Canonical Workflow Playbooks

${renderPlaybooksForSkill()}

---

## 4. Operational Boundaries & Budget Discipline

1. **Workspace Scope & Freshness (\`root\`, \`expected_revision\`, \`force_sync\`):**
   - Pass explicit \`root\` in multi-workspace sessions or when the MCP client does not supply active \`roots\`.
   - Pass \`expected_revision\` (from a prior envelope) to guard multi-step edits against \`STALE_REVISION\`, or \`force_sync: true\` after external bulk changes.
2. **Budget Control (\`max_bytes\`):**
   - Responses default to \`16384\` UTF-8 bytes (\`32768\` for \`view: "health"\`). Narrow \`categories\`/\`package\`/\`path_prefix\`/\`sections\`/\`limit\` or retry with \`max_bytes\` when \`BUDGET_RESPONSE_TOO_LARGE\` occurs.
3. **Dynamic Spread Verification:**
   - Always inspect every site listed under \`OMISSIONS\` (\`DYNAMIC_SPREAD\`) manually before modifying component props or events.
4. **Response Format (Text vs JSON):**
   - Prefer default \`format: "text"\` for compact human-readable analysis; use \`format: "json"\` when structured fields are required.
5. **Fullstack Bridge (if Septum is available):**
   - When \`inspect_file(sections: ["boundaries"])\` or \`map_workspace(view: "flows")\` discloses \`backendTargetHint\`, pass the hint directly to \`septum_slice\` or \`septum_symbol\` when Septum MCP is available for backend inspection.
`;

export const STRATA_INSPECT_SKILL = USE_STRATA_SKILL_TEMPLATE;

export const STRATA_POST_WRITE_HOOK = `#!/usr/bin/env bash
# managed-marker: strata-post-write-v2
# Strata-MCP Post-Write Delta Sync Hook
# Automatically updates SQLite graph cache when frontend / TS / JS files are modified.

set -u

HARNESS_MODE=""
case "\${1:-}" in
  --antigravity|--claude|--codex|--opencode)
    HARNESS_MODE="\${1#--}"
    shift
    ;;
esac

finish_ok() {
  if [ "$HARNESS_MODE" = "antigravity" ]; then
    printf '{}\\n'
  fi
  exit 0
}

# Determine workspace root from the hook script location (<harness>/hooks/..)
HOOK_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)"
WORKSPACE_ROOT="\${STRATA_WORKSPACE_ROOT:-$(CDPATH= cd -- "$HOOK_DIR/../.." && pwd -P)}"

# Fail open if Strata is not initialized in this workspace
if [ ! -d "$WORKSPACE_ROOT/.strata" ]; then
  finish_ok
fi

FILE_PATHS=""
if [ -n "\${1:-}" ]; then
  FILE_PATHS="$1"
elif [ -n "\${CLAUDE_FILE_PATH:-}" ]; then
  FILE_PATHS="$CLAUDE_FILE_PATH"
fi

if [ -z "$FILE_PATHS" ] && [ ! -t 0 ]; then
  STDIN_DATA="$(cat 2>/dev/null || true)"
  if [ -n "$STDIN_DATA" ]; then
    if command -v node >/dev/null 2>&1; then
      FILE_PATHS="$(printf '%s' "$STDIN_DATA" | node -e '
let raw = "";
process.stdin.on("data", c => raw += c);
process.stdin.on("end", () => {
  try {
    const data = JSON.parse(raw);
    const paths = [];
    const push = (v) => { if (typeof v === "string" && v.trim()) paths.push(v.trim()); };
    const args = data?.toolCall?.args;
    if (args && typeof args === "object") {
      push(args.TargetFile);
      push(args.Path);
      push(args.file_path);
      push(args.path);
      push(args.filePath);
      push(args.file);
    }
    const ti = data?.tool_input;
    if (ti && typeof ti === "object") {
      push(ti.file_path);
      push(ti.path);
      push(ti.filePath);
      push(ti.file);
      if (typeof ti.command === "string") {
        for (const line of ti.command.split(/\\r?\\n/)) {
          const m = line.match(/^\\*\\*\\* (?:Add|Update|Delete) File:\\s*(.+)$/) || line.match(/^\\*\\*\\* Move to:\\s*(.+)$/);
          if (m && m[1]) push(m[1]);
        }
      }
    }
    push(data?.file_path);
    push(data?.path);
    push(data?.filePath);
    if (paths.length) process.stdout.write(paths.join("\\n"));
  } catch {}
});
' 2>/dev/null || true)"
    elif command -v bun >/dev/null 2>&1; then
      FILE_PATHS="$(printf '%s' "$STDIN_DATA" | bun -e '
const raw = await Bun.stdin.text();
try {
  const data = JSON.parse(raw);
  const paths = [];
  const push = (v) => { if (typeof v === "string" && v.trim()) paths.push(v.trim()); };
  const args = data?.toolCall?.args;
  if (args && typeof args === "object") {
    push(args.TargetFile);
    push(args.Path);
    push(args.file_path);
    push(args.path);
    push(args.filePath);
    push(args.file);
  }
  const ti = data?.tool_input;
  if (ti && typeof ti === "object") {
    push(ti.file_path);
    push(ti.path);
    push(ti.filePath);
    push(ti.file);
    if (typeof ti.command === "string") {
      for (const line of ti.command.split(/\\r?\\n/)) {
        const m = line.match(/^\\*\\*\\* (?:Add|Update|Delete) File:\\s*(.+)$/) || line.match(/^\\*\\*\\* Move to:\\s*(.+)$/);
        if (m && m[1]) push(m[1]);
      }
    }
  }
  push(data?.file_path);
  push(data?.path);
  push(data?.filePath);
  if (paths.length) process.stdout.write(paths.join("\\n"));
} catch {}
' 2>/dev/null || true)"
    elif command -v python3 >/dev/null 2>&1; then
      FILE_PATHS="$(printf '%s' "$STDIN_DATA" | python3 -c '
import sys, json, re
try:
    d = json.load(sys.stdin)
    if not isinstance(d, dict):
        sys.exit(0)
    paths = []
    def push(v):
        if isinstance(v, str) and v.strip():
            paths.append(v.strip())
    args = d.get("toolCall", {}).get("args", {}) if isinstance(d.get("toolCall"), dict) else {}
    if isinstance(args, dict):
        for k in ("TargetFile", "Path", "file_path", "path", "filePath", "file"):
            push(args.get(k))
    ti = d.get("tool_input", {}) if isinstance(d.get("tool_input"), dict) else {}
    for k in ("file_path", "path", "filePath", "file"):
        push(ti.get(k))
    cmd = ti.get("command")
    if isinstance(cmd, str):
        for line in cmd.splitlines():
            m = re.match(r"^\\*\\*\\* (?:Add|Update|Delete) File:\\s*(.+)$", line) or re.match(r"^\\*\\*\\* Move to:\\s*(.+)$", line)
            if m:
                push(m.group(1))
    for k in ("file_path", "path", "filePath"):
        push(d.get(k))
    if paths:
        sys.stdout.write("\\n".join(paths))
except Exception:
    pass
' 2>/dev/null || true)"
    fi

    if [ -z "$FILE_PATHS" ]; then
      FILE_PATHS="$(printf '%s' "$STDIN_DATA" | sed -n 's/.*"\(TargetFile\|Path\|file_path\|path\)"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\\2/p' | head -n 1)"
    fi
  fi
fi

if [ -z "$FILE_PATHS" ]; then
  finish_ok
fi

# Check if any modified file has a Strata-indexed extension or workspace/bundler config
NEEDS_SYNC=0
while IFS= read -r FP; do
  BASE_FP="\${FP##*/}"
  case "$FP" in
    *.vue|*.astro|*.svelte|*.tsx|*.jsx|*.ts|*.js|*.mts|*.cts|*.mjs|*.cjs)
      NEEDS_SYNC=1
      break
      ;;
  esac
  case "$BASE_FP" in
    package.json|tsconfig.json|tsconfig.*.json|jsconfig.json|jsconfig.*.json|vite.config.*|nuxt.config.*|next.config.*|svelte.config.*|astro.config.*|pnpm-workspace.yaml)
      NEEDS_SYNC=1
      break
      ;;
  esac
done <<EOF
$FILE_PATHS
EOF

log_hook_event() {
  printf '%s harness=%s event=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)" "\${HARNESS_MODE:-default}" "$1" >> "$WORKSPACE_ROOT/.strata/hook.log" 2>/dev/null || true
}

if [ "$NEEDS_SYNC" -eq 0 ]; then
  log_hook_event "skipped_non_indexed_file"
  finish_ok
fi

# Resolve Strata CLI executable (fail open if unavailable)
STRATA_BIN=""
if command -v strata >/dev/null 2>&1; then
  STRATA_BIN="strata"
elif [ -x "$WORKSPACE_ROOT/node_modules/.bin/strata" ]; then
  STRATA_BIN="$WORKSPACE_ROOT/node_modules/.bin/strata"
elif command -v npx >/dev/null 2>&1 && [ -d "$WORKSPACE_ROOT/node_modules/@dimassetoid/strata-mcp" ]; then
  STRATA_BIN="npx --no-install strata"
elif command -v bunx >/dev/null 2>&1 && [ -d "$WORKSPACE_ROOT/node_modules/@dimassetoid/strata-mcp" ]; then
  STRATA_BIN="bunx --no-install strata"
fi

if [ -z "$STRATA_BIN" ]; then
  log_hook_event "skipped_missing_binary"
  finish_ok
fi

# Detached burst-coalescing sync: pending-flag + atomic mkdir lock + PID liveness recovery
LOCK_DIR="$WORKSPACE_ROOT/.strata/sync.lock"
PENDING_FILE="$WORKSPACE_ROOT/.strata/sync.pending"

: > "$PENDING_FILE" 2>/dev/null || true

if [ -d "$LOCK_DIR" ] && [ -f "$LOCK_DIR/pid" ]; then
  LOCK_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
fi

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  log_hook_event "coalesced"
  finish_ok
fi

log_hook_event "synced"
(
  trap 'rm -rf "$LOCK_DIR" 2>/dev/null || true' EXIT INT TERM
  while [ -f "$PENDING_FILE" ]; do
    rm -f "$PENDING_FILE" 2>/dev/null || true
    $STRATA_BIN sync "$WORKSPACE_ROOT" --json >/dev/null 2>&1 || true
  done
) </dev/null >/dev/null 2>&1 &
echo "$!" > "$LOCK_DIR/pid" 2>/dev/null || true

finish_ok
`;

export const USE_STRATA_CLAUDE_COMMAND = `---
description: Deep frontend AST component inspection, component trees, reactivity tracking, routes, API contracts, architectural health audits, and impact analysis using strata-mcp.
---
<!-- managed-marker: strata-command-v2 -->

# /use-strata

Use \`strata-mcp\` v2 tools for structural frontend intelligence rather than reading raw source files:
- **Map & Survey:** Begin with \`map_workspace(view: "overview" | "routes" | "files" | "flows" | "health")\` (narrowing with \`package\`, \`path_prefix\`, \`exclude_glob\`, or \`categories\`).
- **Component Contracts & Boundaries:** \`inspect_file(path, sections: ["outline", "contract", "boundaries", "imports"])\` extracts TypeChecker-resolved (or runtime JS) props/emits/slots/models, outlines, and outbound HTTP/Inertia calls with \`backendTargetHint\`.
- **Graph Navigation & Impact:** \`query_graph(query: "definition" | "references" | "call_hierarchy" | "component_tree" | "state_flow" | "impact")\` traces callers, component trees, state flow, and refactor impact (\`exclude_generated: true\` by default).
- **Structural Code Search:** \`search_code(query: "...", kind: "symbol" | "component_usage" | "prop_usage" | "text")\` returns bounded matches with \`symbol_id\` and \`source_ref\`.
- **Hash-Verified Slicing:** \`read_slice(source_ref: "..." | symbol_id: "..." | path + symbol/block/lines)\` reads targeted, hash-verified source regions.
`;

export const STRATA_CLAUDE_COMMAND = USE_STRATA_CLAUDE_COMMAND;

export const STRATA_TS_RULE = `<!-- managed-marker: strata-rule-v2 -->
# RULE: Strata-MCP TypeScript / JavaScript Structural Intelligence Engine

## Directive & Tool Routing (Map First, Read Selectively)
Prioritize \`strata-mcp\` v2 tools over reading whole TypeScript/JavaScript files sequentially:
- **Survey Workspace Inventory:** Call \`map_workspace(view: "overview" | "files" | "flows" | "health", path_prefix: "...")\` to map packages, files, outbound HTTP boundaries, or health signals before broad scans.
- **Structural & Literal Search:** Call \`search_code(query: "...", kind: "symbol" | "text", path_prefix: "...")\` for FTS5 symbol search or bounded literal text search returning \`symbol_id\` and \`source_ref\`.
- **Module Outlines & HTTP Boundaries:** Call \`inspect_file(path, sections: ["outline", "boundaries", "imports"])\` to list functions, classes, interfaces, outbound HTTP calls, and imports without bodies.
- **Graph Navigation:** Call \`query_graph(query: "definition" | "references" | "call_hierarchy", target: { symbol_id | file+symbol })\` to trace cross-file definitions, references, and callers.
- **Hash-Verified Slicing:** Call \`read_slice(source_ref: "..." | symbol_id: "..." | path + symbol/lines)\` to read targeted, hash-verified source regions.
- **Response & Evidence Discipline:** Pass explicit \`root\` in multi-workspace sessions. Prefer default \`format: "text"\`. Never guess truncated slices or ignore \`VERIFICATION\` tier / \`OMISSIONS\` notes.
`;

export const USE_STRATA_TS_SKILL_TEMPLATE = `---
name: use-strata
description: >-
  Route TypeScript/JavaScript file inventory, symbol outlines, outbound HTTP boundary tracing, graph navigation, code search, and hash-verified slicing using strata-mcp (map_workspace, inspect_file, query_graph, read_slice, search_code). Use when exploring TS/JS modules without dumping entire files into context.
---
<!-- managed-marker: strata-skill-v2 -->

# use-strata — TypeScript / JavaScript AST Navigation & Slicing

## Intent-to-Tool Routing Table

| Intent | Tool Call | Canonical Arguments (snake_case) | Output |
|---|---|---|---|
| **Map repository files, flows, or health** | \`map_workspace\` | \`view: "files" \\| "flows" \\| "health"\`, \`path_prefix?\`, \`exclude_glob?\`, \`categories?\`, \`snapshot?\`, \`force_sync?\`, \`expected_revision?\`, \`limit?\` | Bounded file inventory, HTTP flows, or health hotspots across workspace packages. |
| **Search symbols or text** | \`search_code\` | \`query: "..."\`, \`kind: "symbol" \\| "text"\`, \`path_prefix?: "..."\`, \`case_sensitive?\`, \`regex?\`, \`aggregate_only?\` | Exact line/column matches with \`symbol_id\` and \`source_ref\`. |
| **Module outline & HTTP boundaries** | \`inspect_file\` | \`path: "..."\`, \`sections: ["outline", "boundaries", "imports"]\` | Functions, classes, interfaces, outbound HTTP calls, and imports without bodies. |
| **Navigate definitions, references, or callers** | \`query_graph\` | \`query: "definition" \\| "references" \\| "call_hierarchy"\`, \`target: { symbol_id \\| file+symbol }\`, \`exclude_generated?: true\` | Cross-file definitions, references, and caller/callee chains. |
| **Read targeted symbol or lines** | \`read_slice\` | \`source_ref: "ref:..."\` or \`symbol_id: "..."\` or \`path\` + (\`symbol\` \\| \`lines\`) | Bounded, hash-verified source slice. |

## Discipline
- Pass explicit \`root\` in multi-workspace sessions.
- Always start with \`map_workspace(view: "overview" | "files")\` or \`inspect_file(path, sections: ["outline", "boundaries"])\` before slicing.
- Keep default \`format: "text"\` for interactive analysis; pass \`max_bytes\` if \`BUDGET_RESPONSE_TOO_LARGE\` occurs.
`;

export const STRATA_TS_SKILL = USE_STRATA_TS_SKILL_TEMPLATE;

export const STRATA_TS_CLAUDE_COMMAND = `---
description: TypeScript/JavaScript AST file inventory, symbol outlines, graph navigation, code search, and hash-verified slicing via strata-mcp.
---
<!-- managed-marker: strata-command-v2 -->

# /use-strata

Use \`strata-mcp\` tools (\`map_workspace\`, \`inspect_file\`, \`query_graph\`, \`read_slice\`, \`search_code\`) instead of reading full TS/JS files:
- \`map_workspace(view: "files", path_prefix: "...")\` — bounded file inventory.
- \`search_code(query: "...", kind: "symbol" | "text")\` — symbol or text search returning \`symbol_id\` and \`source_ref\`.
- \`inspect_file(path, sections: ["outline", "boundaries", "imports"])\` — declarations, interfaces, outbound HTTP calls, and imports.
- \`query_graph(query: "definition" | "references" | "call_hierarchy", target: { symbol_id | file+symbol })\` — cross-file definitions, references, and callers.
- \`read_slice(source_ref: "..." | symbol_id: "..." | path + lines)\` — bounded, hash-verified source slices.
`;

export const STRATA_RULE_REFERENCE_FROM_AGENTS = `<!-- managed-marker: strata-rule-v2 -->
# RULE: strata-mcp Workspace Reference

The canonical \`strata-mcp\` rules for this workspace are already defined in \`AGENTS.md\` (use \`map_workspace\`, \`inspect_file\`, \`query_graph\`, \`search_code\`, and \`read_slice\` before reading whole files).
`;

export const STRATA_ANTIGRAVITY_HOOKS = JSON.stringify(
  {
    'strata-autosync': {
      enabled: true,
      PostToolUse: [
        {
          matcher: 'write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content',
          hooks: [
            {
              type: 'command',
              command: './hooks/strata-post-write.sh --antigravity',
              timeout: 10,
            },
          ],
        },
      ],
    },
  },
  null,
  2
) + '\n';

export const STRATA_OPENCODE_PLUGIN = `// managed-marker: opencode-v2 strata-autosync
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const MUTATING_TOOLS = new Set(['write', 'edit', 'patch', 'morph_edit', 'apply_patch']);
const INDEXED_EXT_RE = /\\.(?:vue|astro|svelte|tsx|jsx|ts|js|mts|cts|mjs|cjs)$/i;
const WORKSPACE_CONFIG_RE = /(?:^|[\\\\/])(?:package\\.json|tsconfig(?:\\.[^\\\\/]+)?\\.json|jsconfig(?:\\.[^\\\\/]+)?\\.json|(?:vite\\.config\\.|(?:nuxt|next|svelte|astro)\\.config\\.)(?:ts|js|mts|mjs|cts|cjs)|pnpm-workspace\\.yaml)$/i;

const inFlight = new Set<string>();
const pending = new Set<string>();

function extractCandidatePaths(input: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) paths.push(v.trim());
  };
  push(input.filePath);
  push(input.path);
  push(input.file_path);
  push(input.file);
  push(input.TargetFile);
  push(input.Path);
  if (typeof input.command === 'string') {
    for (const line of input.command.split(/\\r?\\n/)) {
      const m =
        line.match(/^\\*\\*\\* (?:Add|Update|Delete) File:\\s*(.+)$/) ||
        line.match(/^\\*\\*\\* Move to:\\s*(.+)$/);
      if (m && m[1]) push(m[1]);
    }
  }
  return paths;
}

function triggerCoalescedSync(directory: string): void {
  if (inFlight.has(directory)) {
    pending.add(directory);
    return;
  }
  inFlight.add(directory);
  const localBin = join(directory, 'node_modules', '.bin', 'strata');
  const cmd = existsSync(localBin) ? localBin : 'strata';
  try {
    const child = spawn(cmd, ['sync', directory, '--json'], {
      cwd: directory,
      stdio: 'ignore',
      windowsHide: true,
    });
    const finish = () => {
      inFlight.delete(directory);
      if (pending.delete(directory)) {
        triggerCoalescedSync(directory);
      }
    };
    child.on('error', () => {
      inFlight.delete(directory);
      pending.delete(directory);
    });
    child.on('close', finish);
    child.unref();
  } catch {
    inFlight.delete(directory);
    pending.delete(directory);
  }
}

export default {
  id: 'strata-autosync',
  setup: (ctx: any) => {
    const directory: string =
      ctx?.location?.directory ?? ctx?.location?.path ?? ctx?.directory ?? process.cwd();

    ctx?.tool?.hook?.('execute.after', async (s: any) => {
      try {
        if (s?.sessionID === '__health_probe__') return;
        const tool = String(s?.tool ?? '');
        if (!MUTATING_TOOLS.has(tool)) return;
        if (!existsSync(join(directory, '.strata'))) return;

        const input = (s?.input ?? {}) as Record<string, unknown>;
        const paths = extractCandidatePaths(input);
        if (!paths.some((p) => INDEXED_EXT_RE.test(p) || WORKSPACE_CONFIG_RE.test(p))) return;

        triggerCoalescedSync(directory);
      } catch {
        // Fail open: post-write delta sync must never break tool execution
      }
    });
  },
};
`;
