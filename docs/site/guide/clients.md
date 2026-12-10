---
title: Client Setup & Hooks
description: Connect Strata to Antigravity, Claude Code, Codex, OpenCode, or any MCP client, and configure post-write index sync hooks.
badge: Guide
---

You can set up Strata automatically with `strata init --harness <name>` (or `--agent <name>`) or add it manually to your MCP client's JSON/TOML configuration.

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

`strata init` only writes harness-native skills, rules, hooks, and MCP configs—it never creates or modifies `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`.

- **Google Antigravity**:
  - Creates `.agents/rules/strata-frontend.md` (or `strata-ts.md` for non-UI TS repos), `.agents/skills/use-strata/SKILL.md`, `.agents/hooks.json`, and `.agents/hooks/strata-post-write.sh`.
  - **Global IDE & CLI scope**: Antigravity does **not** load MCP servers or hooks from project-local `.agents/` files. Add the `strata` MCP server to `~/.gemini/antigravity/mcp_config.json` (IDE) and/or `~/.gemini/antigravity-cli/mcp_config.json` (CLI), and copy `.agents/hooks/` and `.agents/hooks.json` entries to `~/.gemini/antigravity/` or `~/.gemini/antigravity-cli/`.
- **Claude Code**:
  - Configures `.mcp.json`, updates `.claude/settings.json` with a `PostToolUse` hook, writes `.claude/hooks/strata-post-write.sh`, and generates `.claude/skills/use-strata/SKILL.md` plus the `/use-strata` slash command at `.claude/commands/use-strata.md`.
- **OpenAI Codex CLI**:
  - Configures `[mcp_servers.strata]` in `.codex/config.toml`, updates `.codex/hooks.json`, writes `.codex/hooks/strata-post-write.sh`, and generates `.codex/skills/use-strata/SKILL.md`.
- **OpenCode**:
  - Updates `opencode.json` (`mcp.strata`), installs the v2 plugin `.opencode/plugins/strata-autosync.ts`, and generates `.opencode/skills/use-strata/SKILL.md`.

Custom user-authored files at other paths, existing user hooks, and malformed JSON/TOML config files are preserved untouched during initialization.

## Manual MCP Configuration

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

## How Post-Write Hooks Work

When an AI agent edits a frontend or TS/JS file (or workspace config like `package.json`, `tsconfig*.json`, `jsconfig*.json`, `pnpm-workspace.yaml`), `strata-post-write.sh` (or `.opencode/plugins/strata-autosync.ts`) triggers a detached background `strata sync` using a lock directory (`.strata/sync.lock`) and `.strata/sync.pending` marker so rapid bursts of edits coalesce cleanly.

- Hook failures are **non-blocking** — they never stop the agent from finishing an edit.
- Hook activity is written to `.strata/hook.log` (never `stdout`, so it will not corrupt client JSON output).
- Even without hooks, Strata automatically checks for file changes before running indexed queries.
