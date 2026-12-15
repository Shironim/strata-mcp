---
title: Client Setup & Hooks
description: Connect Strata to Antigravity, Claude Code, Codex, OpenCode, or any MCP client, and configure post-write index sync hooks.
badge: Guide
---

You can configure Strata automatically with `strata init --harness <name>` (or `--agent <name>`) or add it manually to your MCP client's JSON/TOML configuration.

## Automatic Setup by Client

```bash
strata init --harness antigravity   # Google Antigravity (.agents/)
strata init --harness claude        # Claude Code (.claude/ + .mcp.json)
strata init --harness codex         # OpenAI Codex CLI (.codex/)
strata init --harness opencode      # OpenCode (opencode.json + .opencode/plugins/)
strata init --harness all           # Configure all 4 supported harnesses in one pass
strata init --harness skip          # Skip MCP config; write rules/skills & SQLite index only
```

- **Comma-separated harnesses**: Pass multiple clients in one run, e.g. `strata init --harness claude,codex`.
- **Non-interactive & default overwrite**: Pass `-y` / `--yes` to accept detected harnesses (or `all` if none are detected) without prompts. Strata-managed artifact files (`strata-frontend.md`, `strata-ts.md`, `use-strata/SKILL.md`, `use-strata.md`, and hook scripts) are overwritten on re-run by default so they stay up to date.

### UI vs Non-UI TS/JS Adaptation

During `strata init`, Strata inspects `package.json` and workspace files to detect whether the repository is a **UI frontend project** (Vue, Nuxt, React, Next.js, Svelte, SvelteKit, Astro, Inertia.js, SolidJS, Preact, Angular, or `.vue`/`.svelte`/`.astro`/`.tsx`/`.jsx` files) or a **non-UI TypeScript/JavaScript project**. It adapts the generated rules, `use-strata` skill, and Claude `/use-strata` command accordingly so non-UI TS/JS repositories receive module-inventory, HTTP-boundary, and AST slicing instructions rather than SFC/JSX-specific rules.

### What Each Harness Generates

`strata init` only writes harness-native skills, rules, hooks, and MCP configs—it never creates or modifies `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`. Custom user-authored files, existing user hooks, and malformed JSON/TOML config files are preserved untouched.

- **Google Antigravity**:
  - Creates `.agents/rules/strata-frontend.md` (or `strata-ts.md` for non-UI TS repos), `.agents/skills/use-strata/SKILL.md`, `.agents/hooks.json` (`strata-autosync` namespace, `PostToolUse`), and `.agents/hooks/strata-post-write.sh`.
  - **Global IDE & CLI scope**: Antigravity does **not** load MCP servers or hooks from project-local `.agents/` files. Add the `strata` MCP server to `~/.gemini/antigravity/mcp_config.json` (IDE) and/or `~/.gemini/antigravity-cli/mcp_config.json` (CLI), and copy `.agents/hooks/` and `.agents/hooks.json` entries to `~/.gemini/antigravity/` or `~/.gemini/antigravity-cli/`.
- **Claude Code**:
  - Configures `.mcp.json`, updates `.claude/settings.json` with a `PostToolUse` hook anchored to `$CLAUDE_PROJECT_DIR`, writes `.claude/hooks/strata-post-write.sh`, and generates `.claude/skills/use-strata/SKILL.md` plus the `/use-strata` slash command at `.claude/commands/use-strata.md`.
- **OpenAI Codex CLI**:
  - Configures `[mcp_servers.strata]` in `.codex/config.toml`, updates `.codex/hooks.json` (`Write|Edit|MultiEdit|apply_patch`), writes `.codex/hooks/strata-post-write.sh`, and generates `.codex/skills/use-strata/SKILL.md`.
- **OpenCode**:
  - Updates `opencode.json` (`mcp.strata`), installs the v2 plugin `.opencode/plugins/strata-autosync.ts` (`execute.after` hook, auto-migrating legacy `opencode/hooks.json` and `.opencode/plugin/`), and generates `.opencode/skills/use-strata/SKILL.md`.

## Manual MCP Configuration & Shared Daemon

Add Strata to any standard MCP client config:

```json
{
  "mcpServers": {
    "strata": {
      "command": "strata",
      "args": ["serve"]
    }
  }
}
```

By default, `strata serve` auto-attaches to (or lazily starts) a shared per-user background daemon over `$XDG_RUNTIME_DIR/strata-mcp/daemon.sock` (falling back to `~/.strata/run/daemon.sock`, logs in `~/.strata/daemon.log`), multiplexing parallel client sessions while keeping each project's `.strata/graph.db` isolated. Pass `--no-daemon` (or set `STRATA_NO_DAEMON=1`) to run directly in-process over `stdio`, and manage the daemon anytime with `strata daemon status` or `strata daemon stop` (idle timeout defaults to `15m` via `STRATA_DAEMON_IDLE_MS`).

## How Post-Write Hooks Work

When an AI agent edits an indexed source file or workspace manifest (`package.json`, `tsconfig*.json`, `jsconfig*.json`, `vite.config.*`, `nuxt.config.*`, `next.config.*`, `svelte.config.*`, `astro.config.*`, `pnpm-workspace.yaml`), `strata-post-write.sh` (or `.opencode/plugins/strata-autosync.ts`) triggers a detached background `strata sync` using an atomic `.strata/sync.lock` directory and `.strata/sync.pending` marker so rapid bursts of edits coalesce cleanly.

- Hook failures are **non-blocking** — they never stop the agent from finishing an edit.
- Hook events (`synced`, `coalesced`, `skipped_non_indexed_file`, `skipped_missing_binary`) are written to `.strata/hook.log` (never `stdout`, preventing client JSON corruption).
- Even without hooks, Strata automatically checks for file changes before running indexed queries.
