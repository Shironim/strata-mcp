/**
 * Agent harness templates for Strata-MCP.
 * Generated into .agents/ during `strata init`.
 */

export const STRATA_FRONTEND_RULE = `<!-- managed-marker: strata-rule-v2 -->
# RULE: Strata-MCP Frontend Structural Intelligence

Prefer \`strata-mcp\` tools over raw grep or whole-file reads when analyzing Vue, Nuxt, React, Next.js, Angular, Inertia, Svelte, or Astro codebases:

- **Wake up & route:** Start new sessions with \`get_wake_up\` (~300 tokens, loads active \`DECISIONS\`). Use \`plan_task\` when unsure which tools fit a task.
- **Orient first:** \`map_workspace\` for packages, routes, file inventory (\`sort_by: "template_lines"\` for monoliths), HTTP/Inertia flows, or static health (\`snapshot: "save"|"diff"|"clear"\`).
- **Explain & inspect contracts over bodies:** \`explain_component\` for a 1-call component briefing (contract, directDependents, routes, tests, decisions, risk); \`inspect_file\` for symbol outlines, \`template_outline\`, TypeChecker-resolved props/emits/models/slots, and outbound HTTP boundaries (\`backendTargetHint\`).
- **Assess impact & navigate:** \`get_change_impact\` for decision-ready blast radius + risk score; \`query_graph\` for \`definition\`, \`references\`, \`call_hierarchy\`, \`component_tree\`, \`state_flow\`, and paginated \`impact\` (\`exclude_generated: true\` by default).
- **Audit tests & persist decisions:** \`get_untested_components\` for framework-wide UI test coverage; \`remember_decision\` / \`query_decisions\` to persist cross-session architectural invariants (auto-attached to briefings & impact calls).
- **Search & slice selectively:** \`search_code\` (use \`aggregate_only: true\` for instant counts) and \`read_slice\` to fetch hash-verified code via returned \`source_ref\` or \`symbol_id\`.

## Guardrails & Traps
- **Workspace & freshness:** Pass explicit \`root\` in multi-workspace sessions. Use \`expected_revision\` across multi-step edits to catch \`STALE_REVISION\`, or \`force_sync: true\` after external bulk changes.
- **Evidence first:** Check \`VERIFICATION\` (\`graph\` | \`semantic\` | \`syntax-fallback\`), \`OMISSIONS\`, and \`DIAGNOSTICS\` before treating empty results as absence. Manually verify every \`DYNAMIC_SPREAD\` omission before changing props/events.
- **Coordinates & budgets:** Anchor edits to \`source_ref\` / \`symbol_id\` (never invent line numbers). Keep default \`format: "text"\` (\`16384\`B default, \`32768\`B for health); narrow filters or raise \`max_bytes\` on \`BUDGET_RESPONSE_TOO_LARGE\`.
- **Fullstack handoff:** Pass \`backendTargetHint\` from \`inspect_file\` / \`map_workspace\` directly to \`septum_slice\` or \`septum_symbol\` when Septum MCP is available.
`;

export const USE_STRATA_SKILL_TEMPLATE = `---
name: use-strata
description: >-
  Static and semantic analysis for frontend and fullstack JS/TS codebases via strata-mcp (get_wake_up, plan_task, map_workspace, explain_component, inspect_file, get_change_impact, query_graph, get_untested_components, remember_decision, query_decisions, search_code, read_slice). Use when orienting in Vue, Nuxt, React, Next.js, Angular, Inertia, Svelte, or Astro repos, explaining components, auditing test coverage, tracing impact/state flow, persisting decisions, or reading bounded source slices.
---
<!-- managed-marker: strata-skill-v2 -->

# use-strata — Frontend & Fullstack JS/TS Structural Analysis

Strata pairs a local SQLite symbol graph (\`.strata/graph.db\`) with a lazily loaded per-project TypeScript Language Service (with Virtual TSX projection for \`.vue\`, \`.svelte\`, and \`.astro\`).

## Intent-to-Tool Routing

| Engineering Intent | Tool | Key Focus |
|---|---|---|
| Session start briefing or dynamic task routing | \`get_wake_up\`, \`plan_task\` | ~300-token orientation with active decisions; task-to-tool routing. |
| Map packages, routes, files, HTTP/Inertia flows, or static health | \`map_workspace\` | Orient without reading bodies (\`sort_by: "template_lines"\`, \`snapshot: "save"|"diff"\`). |
| 1-call component briefing (contract, usage, routes, tests, risk) | \`explain_component\` | Ideal before refactoring any component; auto-trims under tight \`max_bytes\`. |
| Inspect outline, template landmarks, props/emits/slots, or HTTP boundaries | \`inspect_file\` | Isolates public contracts (\`enrichContractWithTypes\` for Vue, React, Svelte, Angular, Astro) and \`backendTargetHint\`. |
| Decision-ready blast radius or cross-file graph traversal | \`get_change_impact\`, \`query_graph\` | \`impact\`, \`definition\`, \`references\`, \`call_hierarchy\`, \`component_tree\`, \`state_flow\`. |
| Audit UI test coverage across frameworks | \`get_untested_components\` | Classifies \`covered\`, \`rendered_no_assertion\`, \`imported_not_rendered\`, \`untested\`. |
| Persist or recall cross-session architectural decisions | \`remember_decision\`, \`query_decisions\` | Auto-attaches to \`get_wake_up\`, \`inspect_file\`, \`explain_component\`, and \`impact\`. |
| Search symbols, \`component_usage\`, \`prop_usage\`, or scoped text | \`search_code\` | Bounded FTS5 + graph discovery (\`aggregate_only: true\` for counts). |
| Read targeted symbol body, SFC block, or line range | \`read_slice\` | Hash-verified slices with \`STALE_SOURCE\` and workspace-boundary guards. |

## Core Workflows
- **Onboard (\`onboard-workspace\`):** \`get_wake_up\` -> \`map_workspace\` (overview -> routes/flows) -> \`explain_component\` / \`inspect_file\` on key entrypoints.
- **Trace bug (\`trace-bug\`):** \`search_code\` -> \`query_graph\` (\`state_flow\` / \`call_hierarchy\`) -> \`read_slice\` on returned \`source_ref\`/\`symbol_id\`.
- **Safe refactor (\`safe-refactor\`):** \`explain_component\` -> \`get_change_impact\` (and \`query_graph\` \`impact\` for full pagination) -> manually inspect every \`DYNAMIC_SPREAD\` omission -> \`remember_decision\`.
- **Coverage audit:** \`get_untested_components\` (supports \`include_covered\`, \`package\`, \`file\`, \`cursor\`).
- **Explorer UI (\`open-apps\`):** \`map_workspace\` (overview/health) to launch Strata Explorer (\`ui://strata/explorer.html\`).

## Non-Obvious Traps & Discipline
1. **Verification tiers & omissions:** Check \`VERIFICATION: tier=graph|semantic|syntax-fallback\`, \`OMISSIONS\`, and \`DIAGNOSTICS\` before assuming completeness. Dynamic prop spreads (\`{...props}\`, \`v-bind="$attrs"\`) and dynamic tags (\`<component :is>\`) are flagged as \`DYNAMIC_SPREAD\` and require manual verification.
2. **Workspace scope & freshness:** Pass explicit \`root\` in multi-workspace sessions or when the client does not supply \`roots\`. Pass \`expected_revision\` across multi-step edits to guard against \`STALE_REVISION\`, or \`force_sync: true\` after external bulk changes.
3. **Coordinate determinism:** Always pass \`source_ref\` or \`symbol_id\` returned by Strata to \`read_slice\`; never invent line numbers.
4. **Budget & format:** Responses default to \`16384\` UTF-8 bytes (\`32768\` for health) and \`format: "text"\`. Narrow filters/sections or increase \`max_bytes\` on \`BUDGET_RESPONSE_TOO_LARGE\`; use \`format: "json"\` or \`include_structured: true\` only when structured parsing is required.
5. **Septum handoff:** When \`inspect_file\` or \`map_workspace\` reports an outbound HTTP API with \`backendTargetHint\`, hand it directly to \`septum_slice\` or \`septum_symbol\` if Septum MCP is available instead of grepping backend code.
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
description: Deep frontend AST component inspection, component trees, reactivity tracking, routes, API contracts, architectural health audits, test coverage, and impact analysis using strata-mcp.
---
<!-- managed-marker: strata-command-v2 -->

# /use-strata

Use \`strata-mcp\` tools for structural frontend intelligence rather than reading raw source files:
- **Wake Up & Route:** Begin sessions with \`get_wake_up\` (~300 tokens, includes active \`DECISIONS\`), or \`plan_task(intent)\` to route complex tasks.
- **Map & Survey:** Use \`map_workspace(view: "overview" | "routes" | "files" | "flows" | "health")\` (narrowing with \`package\`, \`path_prefix\`, \`exclude_glob\`, or \`categories\`).
- **Explain & Inspect:** \`explain_component(path)\` gives a 1-call component briefing (contract, usage, routes, tests, decisions, risk); \`inspect_file(path, sections: ["outline", "contract", "boundaries", "imports"])\` extracts props/emits/slots/models and outbound HTTP calls.
- **Impact & Graph:** \`get_change_impact(target)\` provides decision-ready blast radius + risk; \`query_graph(query: "definition" | "references" | "call_hierarchy" | "component_tree" | "state_flow" | "impact")\` traces callers, trees, state flow, and paginated impact.
- **Coverage & Decisions:** \`get_untested_components\` audits UI test coverage; \`remember_decision\` / \`query_decisions\` persist cross-session invariants.
- **Search & Slice:** \`search_code(query, kind, aggregate_only?)\` for bounded discovery; \`read_slice(source_ref | symbol_id | path + lines)\` for hash-verified source slices.
`;

export const STRATA_CLAUDE_COMMAND = USE_STRATA_CLAUDE_COMMAND;

export const STRATA_TS_RULE = `<!-- managed-marker: strata-rule-v2 -->
# RULE: Strata-MCP TypeScript / JavaScript Structural Intelligence Engine

## Directive & Tool Routing (Map First, Read Selectively)
Prioritize \`strata-mcp\` tools over reading whole TypeScript/JavaScript files sequentially:
- **Session Briefing & Routing:** Call \`get_wake_up\` at session start (~300 tokens, loads active \`DECISIONS\`) or \`plan_task\` for intent routing.
- **Survey Workspace Inventory:** Call \`map_workspace(view: "overview" | "files" | "flows" | "health", path_prefix: "...")\` to map packages, files, outbound HTTP boundaries, or health signals before broad scans.
- **Structural & Literal Search:** Call \`search_code(query: "...", kind: "symbol" | "text", aggregate_only?: true)\` for FTS5 symbol search or bounded literal text search returning \`symbol_id\` and \`source_ref\`.
- **Module Outlines & HTTP Boundaries:** Call \`inspect_file(path, sections: ["outline", "boundaries", "imports"])\` to list functions, classes, interfaces, outbound HTTP calls, and imports without bodies.
- **Graph Navigation & Impact:** Call \`get_change_impact\` or \`query_graph(query: "definition" | "references" | "call_hierarchy", target: { symbol_id | file+symbol })\` to trace cross-file definitions, references, and callers.
- **Decision Memory & Slicing:** Call \`remember_decision\` / \`query_decisions\` to persist cross-session invariants, and \`read_slice(source_ref | symbol_id | path + symbol/lines)\` for hash-verified slices.
- **Response & Evidence Discipline:** Pass explicit \`root\` in multi-workspace sessions. Prefer default \`format: "text"\`. Never guess truncated slices or ignore \`VERIFICATION\` tier / \`OMISSIONS\` notes.
`;

export const USE_STRATA_TS_SKILL_TEMPLATE = `---
name: use-strata
description: >-
  Route TypeScript/JavaScript workspace orientation, symbol outlines, outbound HTTP boundary tracing, graph navigation, impact analysis, decision memory, code search, and hash-verified slicing using strata-mcp. Use when exploring TS/JS modules without dumping entire files into context.
---
<!-- managed-marker: strata-skill-v2 -->

# use-strata — TypeScript / JavaScript AST Navigation & Slicing

## Intent-to-Tool Routing Table

| Intent | Tool Call | Canonical Arguments (snake_case) | Output |
|---|---|---|---|
| **Session briefing or task routing** | \`get_wake_up\`, \`plan_task\` | \`max_decisions?\`, \`intent\` | ~300-token workspace/decision briefing or ordered tool plan. |
| **Map repository files, flows, or health** | \`map_workspace\` | \`view: "files" \\| "flows" \\| "health"\`, \`path_prefix?\`, \`exclude_glob?\`, \`categories?\`, \`snapshot?\`, \`limit?\` | Bounded file inventory, HTTP flows, or health hotspots across packages. |
| **Search symbols or text** | \`search_code\` | \`query: "..."\`, \`kind: "symbol" \\| "text"\`, \`path_prefix?: "..."\`, \`aggregate_only?\` | Exact line/column matches with \`symbol_id\` and \`source_ref\`. |
| **Module outline & HTTP boundaries** | \`inspect_file\` | \`path: "..."\`, \`sections: ["outline", "boundaries", "imports"]\` | Functions, classes, interfaces, outbound HTTP calls, and imports without bodies. |
| **Navigate definitions, references, callers, or impact** | \`get_change_impact\`, \`query_graph\` | \`query: "definition" \\| "references" \\| "call_hierarchy" \\| "impact"\`, \`target\` | Cross-file definitions, references, caller/callee chains, and blast radius. |
| **Persist or query decisions** | \`remember_decision\`, \`query_decisions\` | \`file?\`, \`symbol?\`, \`decision\`, \`reason\`, \`tags?\` | Cross-session architectural memory auto-attached to key tools. |
| **Read targeted symbol or lines** | \`read_slice\` | \`source_ref: "ref:..."\` or \`symbol_id: "..."\` or \`path\` + (\`symbol\` \\| \`lines\`) | Bounded, hash-verified source slice. |

## Discipline
- Pass explicit \`root\` in multi-workspace sessions.
- Start with \`get_wake_up\` or \`map_workspace(view: "overview" | "files")\` before slicing.
- Keep default \`format: "text"\` for interactive analysis; pass \`max_bytes\` if \`BUDGET_RESPONSE_TOO_LARGE\` occurs.
`;

export const STRATA_TS_SKILL = USE_STRATA_TS_SKILL_TEMPLATE;

export const STRATA_TS_CLAUDE_COMMAND = `---
description: TypeScript/JavaScript AST file inventory, symbol outlines, graph navigation, impact analysis, decision memory, code search, and hash-verified slicing via strata-mcp.
---
<!-- managed-marker: strata-command-v2 -->

# /use-strata

Use \`strata-mcp\` tools instead of reading full TS/JS files:
- \`get_wake_up()\` / \`plan_task(intent)\` — session briefing & task routing.
- \`map_workspace(view: "files", path_prefix: "...")\` — bounded file inventory.
- \`search_code(query: "...", kind: "symbol" | "text", aggregate_only?: true)\` — symbol or text search returning \`symbol_id\` and \`source_ref\`.
- \`inspect_file(path, sections: ["outline", "boundaries", "imports"])\` — declarations, interfaces, outbound HTTP calls, and imports.
- \`get_change_impact\` / \`query_graph(query: "definition" | "references" | "call_hierarchy", target)\` — cross-file definitions, references, callers, and blast radius.
- \`read_slice(source_ref: "..." | symbol_id: "..." | path + lines)\` — bounded, hash-verified source slices.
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
