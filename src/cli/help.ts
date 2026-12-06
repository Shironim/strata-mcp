export function printRootHelp() {
  console.log(`
strata — Static and Semantic Code Analysis CLI for Frontend & Fullstack JS/TS Projects

Usage:
  strata <command> [options]
  strata <command> --help        Show options for a specific command

Operational Commands:
  serve                          Start MCP server (auto-attaches/spawns shared user daemon; --no-daemon)
  daemon <status|stop>           Inspect or stop the shared local Strata daemon
  init [dir]                     Initialize .strata/graph.db, MCP configs, and agent skills
  sync [dir]                     Run incremental index sync (Git-delta / mtime / worker pool)
  stats [dir]                    Show tool latency, error rates, and telemetry stats
  update [version]               Update strata to latest (or specified) version across standalone/bun/npm (--check, --json)

Analysis Commands (1:1 with MCP Tools):
  map [dir]                      Map projects, frameworks, routes, files, or health candidates
  inspect <file>                 Inspect file outline, resolved props/slots contract, and HTTP boundaries
  graph <query> [file]           Query definition|references|call_hierarchy|component_tree|state_flow|impact
  read [file]                    Read bounded, hash-verified source slice (--ref, --symbol-id, --symbol, --block, --lines)
  search <query>                 Search symbols (FTS5), component_usage, prop_usage, or text

Global Options:
  -p, --path <dir|file>          Workspace root or target path (default: .)
  -v, --version                  Show version number
  --json                         Output structured JSON instead of compact text
  -h, --help                     Show help message
`);
}

export function printCommandHelp(command: string) {
  switch (command) {
    case 'init':
      console.log(`
Usage: strata init [target-dir] [options]

Initialize .strata/graph.db (Schema v3), local MCP configs, and agent skills.

Options:
  --harness, --agent <name>  Target harness (antigravity | claude | codex | opencode | all | skip)
  -f, --force                Overwrite existing agent rules and configurations
  -y, --yes                  Skip interactive prompts, auto-accept defaults
  -p, --path <dir>           Target directory (default: .)
`);
      break;

    case 'sync':
      console.log(`
Usage: strata sync [target-dir] [options]

Run incremental index sync on the workspace or a specific project package.

Options:
  --package <key>            Sync only one project/package (e.g. frontend, apps/web)
  -f, --force                Force full re-extraction
  --json                     Output raw JSON stats
`);
      break;

    case 'map':
      console.log(`
Usage: strata map [target-dir] [options]

Orient in a frontend workspace or monorepo without reading file bodies.

Options:
  --view <view>              overview | packages | routes | files | flows | health (default: overview)
  --package <key>            Filter to one monorepo package
  --prefix <path>            Filter relative directory prefix (view=files | view=flows | view=health)
  --sort-by <key>            path | lines | template_lines | fan_out (view=files | view=health)
  --exclude-glob <csv>       Exclude relative glob pattern(s) (view=files | view=flows | view=health)
  --categories <csv>         Filter health categories (e.g. unusedComponents,extractionCandidates,duplicateCandidates)
  --force-sync               Force deterministic re-index before querying
  --snapshot <action>        Health baseline snapshot action: save | diff | clear
  --snapshot-label <name>    Health snapshot label (default: baseline)
  --limit <n>                Page size (default: 100)
  --cursor <token>           Pagination cursor
  --expected-revision <rev>  Fail with STALE_REVISION if workspace index changed
  --max-bytes <n>            Max UTF-8 response byte budget (default: 16384; 32768 for health)
  --json                     Output structured JSON
`);
      break;

    case 'inspect':
      console.log(`
Usage: strata inspect <file> [options]

Inspect file outline, TypeChecker-resolved props/slots contract, render boundary, and HTTP boundaries.

Options:
  --sections <csv>           outline,template_outline,contract,boundaries,imports
  --no-types                 Skip TypeScript TypeChecker prop expansion
  --expected-revision <rev>  Fail with STALE_REVISION if workspace index changed
  --max-bytes <n>            Max UTF-8 response byte budget (default: 16384)
  -p, --path <dir>           Workspace root (default: .)
  --json                     Output structured JSON
`);
      break;

    case 'graph':
      console.log(`
Usage: strata graph <query> [file] [options]

Query code relationships across files and monorepo packages.
Queries: definition | references | call_hierarchy | component_tree | state_flow | impact

Options:
  --file <path>              Target file path
  --symbol <name>            Target symbol or state identifier
  --symbol-id <id>           Stable symbolId handle
  --member <name>            Prop, event, slot, or member name
  --line <n>                 1-based target line number
  --column <n>               1-based target column number
  --direction <up|down|both> Traversal direction (default: up)
  --package <csv>            Restrict scope to package key(s)
  --depth <n>                Max traversal depth (default: 4)
  --internal-only            For call_hierarchy(down): exclude external/library calls
  --exclude-paths <csv>      Relative path fragments to exclude in component_tree
  --group-by <none|target>   Aggregation mode for call_hierarchy (default: none)
  --no-exclude-generated     Include generated dirs (.nuxt, .next, dist, build)
  --limit <n>                Page size (default: 30)
  --cursor <token>           Pagination cursor
  --expected-revision <rev>  Fail with STALE_REVISION if workspace index changed
  --max-bytes <n>            Max UTF-8 response byte budget (default: 16384)
  -p, --path <dir>           Workspace root (default: .)
  --json                     Output structured JSON
`);
      break;

    case 'read':
      console.log(`
Usage: strata read [file] [options]

Read a bounded, hash-verified source slice.

Options:
  --ref <sourceRef>          Hash-verified sourceRef handle
  --symbol-id <id>           Stable symbolId handle
  --symbol <name>            Symbol name inside file
  --block <kind>             script | scriptSetup | template | style
  --lines <start:end>        1-based inclusive line range
  --context-lines <n>        Extra surrounding context lines (default: 2, max: 20)
  --max-lines <n>            Max lines returned (default: 80)
  --expected-revision <rev>  Fail with STALE_REVISION if workspace index changed
  --max-bytes <n>            Max UTF-8 response byte budget (default: 16384)
  -p, --path <dir>           Workspace root (default: .)
  --json                     Output structured JSON
`);
      break;

    case 'search':
      console.log(`
Usage: strata search <query> [options]

In-process code discovery (FTS5 symbols, component usages, prop usages, or scoped text).

Options:
  --kind <kind>              symbol | component_usage | prop_usage | text (default: symbol)
  --symbol-kinds <csv>       Filter kind=symbol (e.g. component,store,composable,function)
  --package <key>            Filter to one monorepo package
  --prefix <path>            Filter relative directory prefix
  --case-sensitive           Enforce case-sensitive matching
  --regex                    Interpret query as RegExp pattern (kind=text only)
  --aggregate-only           Return per-file hit counts instead of match lines
  --limit <n>                Page size (default: 30)
  --cursor <token>           Pagination cursor
  --expected-revision <rev>  Fail with STALE_REVISION if workspace index changed
  --max-bytes <n>            Max UTF-8 response byte budget (default: 16384)
  -p, --path <dir>           Workspace root (default: .)
  --json                     Output structured JSON
`);
      break;

    case 'serve':
      console.log(`
Usage: strata serve [options]

Start the Strata MCP server over stdio. By default, connects to (or lazily starts)
a shared per-user background daemon in $XDG_RUNTIME_DIR/strata-mcp/daemon.sock
(falling back to ~/.strata/run/daemon.sock) while keeping each workspace's
.strata/graph.db strictly isolated.

Options:
  --no-daemon                Run directly in-process over stdio (or set STRATA_NO_DAEMON=1)
`);
      break;

    case 'daemon':
      console.log(`
Usage: strata daemon <status|stop>

Manage the shared per-user Strata MCP background daemon
($XDG_RUNTIME_DIR/strata-mcp/daemon.sock or ~/.strata/run/daemon.sock; log in ~/.strata/daemon.log).
Idle timeout defaults to 15 minutes (override via STRATA_DAEMON_IDLE_MS).
`);
      break;

    case 'update':
      console.log(`
Usage: strata update [version] [options]

Update strata to the latest (or specified) version across standalone binary,
bun global, or npm global installs.

Options:
  --check                    Check for updates without installing
  --json                     Output structured JSON
`);
      break;

    case 'stats':
    case 'telemetry':
      console.log(`
Usage: strata stats [target-dir] [options]

Show local Strata MCP telemetry summary (latency, tokens, error rate).

Options:
  --days <n>                 Rolling window in days (default: 7)
  --json                     Output raw JSON
`);
      break;

    default:
      printRootHelp();
      break;
  }
}
