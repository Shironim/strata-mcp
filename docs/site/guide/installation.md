---
title: Installation & CLI
description: Install Strata via standalone binary (default) or Bun/npm, initialize a project, manage the shared daemon, and run CLI commands.
badge: Guide
---

Strata ships precompiled standalone binaries for Linux, macOS, and Windows (recommended, zero runtime dependency) and is also published on npm as `@dimassetoid/strata-mcp`.

## Install as a Standalone Binary (Default)

**Linux & macOS:**

```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/strata-mcp/master/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Shironim/strata-mcp/master/scripts/install.ps1 | iex
```

## Install via Bun or npm

```bash
bun add -g @dimassetoid/strata-mcp
# or
npm install -g @dimassetoid/strata-mcp
```

**Runtime requirement:** Packages installed with npm still require `bun` on your `PATH` to run the CLI. The standalone binary does not require a separate Bun installation.

Or run directly without a global install:

```bash
bunx --package @dimassetoid/strata-mcp strata --help
```

## Initialize & Update

Run `strata init` inside your repository root:

```bash
strata init
```

This creates the local SQLite index at `.strata/graph.db` (and adds `.strata/` to `.gitignore`), plus optional MCP client config, agent rules/skills, and post-write sync hooks.

To check for or install newer releases (detects `bun-global`, `npm-global`, or `standalone` binary automatically):

```bash
strata update --check
strata update            # update to latest
strata update 0.14.1     # pin a specific version
```

## CLI Reference

Every MCP tool has a matching CLI command so you can test the exact same output from your terminal.

**Global flags:** `-p, --path <dir|file>` (workspace root or target path, default `.`), `--json` (structured JSON output instead of compact text), `-v, --version`, `-h, --help`.

### Operational Commands

| Command | Description | Key Flags |
| :--- | :--- | :--- |
| `strata serve [--no-daemon]` | Start the MCP server over `stdio`, auto-attaching/spawning the shared per-user daemon (`--no-daemon` or `STRATA_NO_DAEMON=1` runs in-process). | `--no-daemon` |
| `strata daemon <status\|stop>` | Inspect or stop the shared per-user Strata background daemon (`$XDG_RUNTIME_DIR/strata-mcp/daemon.sock` or `~/.strata/run/daemon.sock`, `STRATA_DAEMON_DIR`, `STRATA_DAEMON_IDLE_MS`). | — |
| `strata init [dir]` | Initialize `.strata/graph.db`, MCP configs, rules, skills, and hooks (overwrites Strata-managed artifacts by default). | `--harness`/`--agent <name>`, `-y`/`--yes`, `-p`/`--path <dir>` |
| `strata sync [dir]` | Incrementally update `.strata/graph.db` after file changes (`git-delta`, mtime, or worker pool). | `--package <key>`, `-f`/`--force`, `--json` |
| `strata stats [dir]` | Print local tool usage stats (latency, call counts, errors, context savings) from `.strata/strata.log`. Alias: `strata telemetry`. | `--days <n>` (default `7`), `--json` |
| `strata update [version]` | Update Strata to the latest or specified version (package-manager installs use a minimum `60s` timeout). | `--check`, `--json` |

### Analysis Commands

| Command | Matching MCP Tool | Key Flags | Example |
| :--- | :--- | :--- | :--- |
| `strata map [dir]` | `map_workspace` | `--view <view>`, `--package <key>`, `--prefix <path>`, `--sort-by <key>`, `--exclude-glob <csv>`, `--categories <csv>`, `--force-sync`, `--snapshot <save\|diff\|clear>`, `--snapshot-label <name>`, `--limit <n>`, `--cursor <token>`, `--expected-revision <rev>`, `--max-bytes <n>`, `--json` | `strata map --view routes` |
| `strata inspect <file>` | `inspect_file` | `--sections <csv>`, `--no-types`, `--expected-revision <rev>`, `--max-bytes <n>`, `-p`/`--path <dir>`, `--json` | `strata inspect apps/web/pages/index.vue` |
| `strata graph <query> [file]` | `query_graph` | `--file <path>`, `--symbol <name>`, `--symbol-id <id>`, `--member <name>`, `--line <n>`, `--column <n>`, `--direction <up\|down\|both>`, `--package <csv>`, `--depth <n>`, `--internal-only`, `--exclude-paths <csv>`, `--group-by <none\|target>`, `--no-exclude-generated`, `--limit <n>`, `--cursor <token>`, `--expected-revision <rev>`, `--max-bytes <n>`, `-p`/`--path <dir>`, `--json` | `strata graph impact src/components/Button.vue` |
| `strata read [file]` | `read_slice` | `--ref <sourceRef>`, `--symbol-id <id>`, `--symbol <name>`, `--block <kind>`, `--lines <start:end>`, `--context-lines <n>`, `--max-lines <n>`, `--expected-revision <rev>`, `--max-bytes <n>`, `-p`/`--path <dir>`, `--json` | `strata read src/App.vue --block scriptSetup` |
| `strata search <query>` | `search_code` | `--kind <kind>`, `--symbol-kinds <csv>`, `--package <key>`, `--prefix <path>`, `--case-sensitive`, `--regex`, `--aggregate-only`, `--limit <n>`, `--cursor <token>`, `--expected-revision <rev>`, `--max-bytes <n>`, `-p`/`--path <dir>`, `--json` | `strata search Button --kind component_usage` |
