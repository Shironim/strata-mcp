import { existsSync, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  STRATA_FRONTEND_RULE,
  STRATA_INSPECT_SKILL,
  STRATA_POST_WRITE_HOOK,
  STRATA_OPENCODE_PLUGIN,
  STRATA_CLAUDE_COMMAND,
  STRATA_TS_RULE,
  STRATA_TS_SKILL,
  STRATA_TS_CLAUDE_COMMAND,
} from './templates';
import {
  appendTomlMcpServer,
  readJsonConfigFile,
  updateJsonConfigFile,
  writeOpenCodeConfig,
  writeStandardMcpConfig,
  type AgentHarness,
  type ConfigAction,
  type HarnessConfigResult,
} from './mcp-configs';

function isStrataManagedHookEntry(entry: unknown): boolean {
  return JSON.stringify(entry ?? '').includes('strata-post-write');
}

/**
 * Configures Claude Code PostToolUse lifecycle hook to auto-sync Strata graph.
 */
async function configureClaudeHooks(
  projectRoot: string
): Promise<HarnessConfigResult> {
  const settingsPath = join(projectRoot, '.claude', 'settings.json');
  const canonicalHook = {
    matcher: 'Write|Edit|MultiEdit|NotebookEdit',
    hooks: [
      {
        type: 'command',
        command:
          'sh -c \'ROOT="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)}"; case "$ROOT" in */.claude|*/.codex|*/.agents|*/.gemini|*/opencode) ROOT="$(dirname "$ROOT")" ;; esac; for d in .claude .agents; do if [ -x "$ROOT/$d/hooks/strata-post-write.sh" ]; then exec "$ROOT/$d/hooks/strata-post-write.sh" --claude "$@"; fi; done; exit 0\'',
        timeout: 10,
      },
    ],
  };

  const res = await updateJsonConfigFile(settingsPath, '.claude/settings.json', (existing) => {
    const settings = existing ? { ...existing } : {};
    const hooks = (typeof settings.hooks === 'object' && settings.hooks !== null && !Array.isArray(settings.hooks))
      ? { ...settings.hooks }
      : {};
    const postToolHooks = Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse : [];

    const managedEntries = postToolHooks.filter(isStrataManagedHookEntry);
    const needsUpdate =
      managedEntries.length !== 1 ||
      JSON.stringify(managedEntries[0]) !== JSON.stringify(canonicalHook);

    if (!needsUpdate) return null;

    const preservedUserHooks = postToolHooks.filter((h: any) => !isStrataManagedHookEntry(h));
    preservedUserHooks.push(canonicalHook);
    hooks.PostToolUse = preservedUserHooks;
    settings.hooks = hooks;
    return settings;
  });

  return { harness: 'Claude Code', file: '.claude/settings.json', action: res.action, error: res.error };
}

/**
 * Removes legacy Strata managed hook from .gemini/hooks.json (Antigravity does not index workspace .gemini/).
 * Preserves any user-authored entries and leaves malformed JSON untouched.
 */
async function cleanupLegacyGeminiHooks(projectRoot: string): Promise<void> {
  const legacyPath = join(projectRoot, '.gemini', 'hooks.json');
  const result = await readJsonConfigFile(legacyPath);
  if (result.status !== 'valid') return;
  if (!('strata-autosync' in result.data)) return;

  const updated = { ...result.data };
  delete updated['strata-autosync'];
  if (Object.keys(updated).length === 0) {
    await fs.rm(legacyPath, { force: true });
  } else {
    await fs.writeFile(legacyPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  }
}

/**
 * Configures Google Antigravity / .agents PostToolUse lifecycle hook in .agents/hooks.json.
 * Auto-migrates legacy invalid `hooks: [{ event: "post_tool_use", ... }]` arrays and `.gemini/hooks.json` entries.
 */
async function configureAntigravityAgentsHooks(
  projectRoot: string,
  harnessLabel: string
): Promise<HarnessConfigResult> {
  const agentsDir = join(projectRoot, '.agents');
  if (!existsSync(agentsDir)) {
    await fs.mkdir(agentsDir, { recursive: true });
  }

  await cleanupLegacyGeminiHooks(projectRoot);

  const hooksPath = join(agentsDir, 'hooks.json');
  const result = await readJsonConfigFile(hooksPath);
  if (result.status === 'malformed') {
    console.error(`  ✕ Error: Malformed JSON in '.agents/hooks.json': ${result.error}. Preserving existing file without modification.`);
    return { harness: harnessLabel, file: '.agents/hooks.json', action: 'failed', error: result.error };
  }

  const config = result.status === 'valid' ? { ...result.data } : {};
  let staleMigrated = false;

  if (Array.isArray(config.hooks)) {
    const filtered = config.hooks.filter((h: any) => !isStrataManagedHookEntry(h));
    if (filtered.length !== config.hooks.length) {
      staleMigrated = true;
      if (filtered.length === 0) {
        delete config.hooks;
      } else {
        config.hooks = filtered;
      }
    }
  }

  const canonicalNamespace = {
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
  };

  const existingNamespace = config['strata-autosync'];
  const needsUpdate =
    staleMigrated ||
    !existingNamespace ||
    JSON.stringify(existingNamespace) !== JSON.stringify(canonicalNamespace);

  if (!needsUpdate) {
    return { harness: harnessLabel, file: '.agents/hooks.json', action: 'skipped' };
  }

  config['strata-autosync'] = canonicalNamespace;
  await fs.writeFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { harness: harnessLabel, file: '.agents/hooks.json', action: result.status === 'valid' ? 'updated' : 'created' };
}

/**
 * Configures Codex PostToolUse lifecycle hook in .codex/hooks.json.
 */
async function configureCodexHooks(
  projectRoot: string
): Promise<HarnessConfigResult> {
  const hooksPath = join(projectRoot, '.codex', 'hooks.json');
  const canonicalHook = {
    matcher: 'Write|Edit|MultiEdit|apply_patch|write_file|edit_file|replace_file_content|write_to_file',
    hooks: [
      {
        type: 'command',
        command:
          'sh -c \'ROOT="${CODEX_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)}"; case "$ROOT" in */.claude|*/.codex|*/.agents|*/.gemini|*/opencode) ROOT="$(dirname "$ROOT")" ;; esac; for d in .codex .agents; do if [ -x "$ROOT/$d/hooks/strata-post-write.sh" ]; then exec "$ROOT/$d/hooks/strata-post-write.sh" --codex "$@"; fi; done; exit 0\'',
        timeout: 10,
      },
    ],
  };

  const res = await updateJsonConfigFile(hooksPath, '.codex/hooks.json', (existing) => {
    const config = existing ? { ...existing } : {};
    const hooks = (typeof config.hooks === 'object' && config.hooks !== null && !Array.isArray(config.hooks))
      ? { ...config.hooks }
      : {};
    const postToolHooks = Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse : [];

    const managedEntries = postToolHooks.filter(isStrataManagedHookEntry);
    const needsUpdate =
      managedEntries.length !== 1 ||
      JSON.stringify(managedEntries[0]) !== JSON.stringify(canonicalHook);

    if (!needsUpdate) return null;

    const preservedUserHooks = postToolHooks.filter((h: any) => !isStrataManagedHookEntry(h));
    preservedUserHooks.push(canonicalHook);
    hooks.PostToolUse = preservedUserHooks;
    config.hooks = hooks;
    return config;
  });

  return { harness: 'Codex', file: '.codex/hooks.json', action: res.action, error: res.error };
}

/**
 * Configures OpenCode v2 lifecycle plugin in .opencode/plugins/strata-autosync.ts.
 * Auto-migrates legacy opencode/hooks.json and singular .opencode/plugin/strata-autosync.ts if present.
 */
async function configureOpenCodeHooks(
  projectRoot: string
): Promise<HarnessConfigResult> {
  const legacyHooksPath = join(projectRoot, 'opencode', 'hooks.json');
  const legacyResult = await readJsonConfigFile(legacyHooksPath);
  if (legacyResult.status === 'valid' && Array.isArray(legacyResult.data.hooks)) {
    const filtered = legacyResult.data.hooks.filter((h: any) => !isStrataManagedHookEntry(h));
    if (filtered.length !== legacyResult.data.hooks.length) {
      const updated = { ...legacyResult.data };
      if (filtered.length === 0) {
        delete updated.hooks;
      } else {
        updated.hooks = filtered;
      }
      if (Object.keys(updated).length === 0) {
        await fs.rm(legacyHooksPath, { force: true });
      } else {
        await fs.writeFile(legacyHooksPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      }
    }
  }

  const legacySingularPluginPath = join(projectRoot, '.opencode', 'plugin', 'strata-autosync.ts');
  if (existsSync(legacySingularPluginPath)) {
    try {
      const legacySingular = await fs.readFile(legacySingularPluginPath, 'utf8');
      if (legacySingular.includes('strata-autosync') || legacySingular.includes('strata sync')) {
        await fs.rm(legacySingularPluginPath, { force: true });
      }
    } catch { /* Ignore unreadable or missing config file. */ }
  }

  const pluginDir = join(projectRoot, '.opencode', 'plugins');
  if (!existsSync(pluginDir)) {
    await fs.mkdir(pluginDir, { recursive: true });
  }
  const pluginPath = join(pluginDir, 'strata-autosync.ts');
  const exists = existsSync(pluginPath);
  if (exists) {
    const existing = await fs.readFile(pluginPath, 'utf8');
    if (existing === STRATA_OPENCODE_PLUGIN) {
      return { harness: 'OpenCode', file: '.opencode/plugins/strata-autosync.ts', action: 'skipped' };
    }
    await fs.writeFile(pluginPath, STRATA_OPENCODE_PLUGIN, 'utf8');
    return { harness: 'OpenCode', file: '.opencode/plugins/strata-autosync.ts', action: 'updated' };
  }

  await fs.writeFile(pluginPath, STRATA_OPENCODE_PLUGIN, 'utf8');
  return { harness: 'OpenCode', file: '.opencode/plugins/strata-autosync.ts', action: 'created' };
}

/**
 * Configures local project MCP settings for selected agent harnesses.
 * Exclusively supports: Antigravity (.agents/), Claude Code (.claude/), Codex (.codex/),
 * and OpenCode (.opencode/).
 */
export async function setupHarnessConfigs(
  projectRoot: string,
  harnesses: AgentHarness[]
): Promise<HarnessConfigResult[]> {
  const results: HarnessConfigResult[] = [];
  const selectedSet = new Set(harnesses.map(h => h.toLowerCase()));

  const shouldApply = (h: AgentHarness) => selectedSet.has('all') || selectedSet.has(h);

  if (selectedSet.has('skip')) {
    return results;
  }

  // 1. Google Antigravity (.agents/hooks.json; Antigravity loads MCP globally, so no dead .agents/mcp.json is written)
  if (shouldApply('antigravity')) {
    const hookRes = await configureAntigravityAgentsHooks(projectRoot, 'Google Antigravity');
    results.push(hookRes);
  }

  // 2. Claude Code (.mcp.json & .claude/settings.json)
  if (shouldApply('claude')) {
    const file = join(projectRoot, '.mcp.json');
    const res = await writeStandardMcpConfig(file, 'mcpServers');
    if (res.action === 'failed') {
      results.push({ harness: 'Claude Code', file: '.mcp.json', action: 'failed', error: res.error });
    } else {
      results.push({ harness: 'Claude Code', file: '.mcp.json', action: res.action });
    }

    const hookRes = await configureClaudeHooks(projectRoot);
    results.push(hookRes);
  }

  // 3. OpenAI Codex (.codex/config.toml & .codex/hooks.json)
  if (shouldApply('codex')) {
    const codexDir = join(projectRoot, '.codex');
    const tomlPath = join(codexDir, 'config.toml');
    const res = appendTomlMcpServer(tomlPath, 'strata', 'strata', ['serve']);
    if (res.action === 'failed') {
      results.push({ harness: 'Codex', file: '.codex/config.toml', action: 'failed', error: res.error });
    } else {
      results.push({ harness: 'Codex', file: '.codex/config.toml', action: res.action });
    }

    const hookRes = await configureCodexHooks(projectRoot);
    results.push(hookRes);
  }

  // 4. OpenCode (opencode.json & .opencode/plugins/strata-autosync.ts)
  if (shouldApply('opencode')) {
    const file = join(projectRoot, 'opencode.json');
    const res = await writeOpenCodeConfig(file);
    if (res.action === 'failed') {
      results.push({ harness: 'OpenCode', file: 'opencode.json', action: 'failed', error: res.error });
    } else {
      results.push({ harness: 'OpenCode', file: 'opencode.json', action: res.action });
    }

    const hookRes = await configureOpenCodeHooks(projectRoot);
    results.push(hookRes);
  }

  return results;
}

/**
 * Writes or overwrites a Strata-managed hook script (mode 0o755).
 */
async function writeManagedHookScript(
  filePath: string
): Promise<ConfigAction> {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    await fs.mkdir(dir, { recursive: true });
  }

  if (existsSync(filePath)) {
    const existing = await fs.readFile(filePath, 'utf8');
    if (existing === STRATA_POST_WRITE_HOOK) {
      await fs.chmod(filePath, 0o755);
      return 'skipped';
    }
    await fs.writeFile(filePath, STRATA_POST_WRITE_HOOK, { encoding: 'utf8', mode: 0o755 });
    await fs.chmod(filePath, 0o755);
    return 'updated';
  }

  await fs.writeFile(filePath, STRATA_POST_WRITE_HOOK, { encoding: 'utf8', mode: 0o755 });
  await fs.chmod(filePath, 0o755);
  return 'created';
}

async function cleanupLegacyManagedFile(filePath: string, marker: string): Promise<void> {
  if (!existsSync(filePath)) return;
  try {
    const existing = await fs.readFile(filePath, 'utf8');
    if (existing.includes(marker)) {
      await fs.rm(filePath, { force: true });
    }
  } catch { /* Ignore unreadable or missing config file. */ }
}

/**
 * Writes or overwrites a Strata-managed markdown artifact (rules, skills, commands).
 */
async function writeManagedMarkdownArtifact(
  filePath: string,
  content: string
): Promise<ConfigAction> {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    await fs.mkdir(dir, { recursive: true });
  }

  if (existsSync(filePath)) {
    const existing = await fs.readFile(filePath, 'utf8');
    if (existing === content) {
      return 'skipped';
    }
    await fs.writeFile(filePath, content, 'utf8');
    return 'updated';
  }

  await fs.writeFile(filePath, content, 'utf8');
  return 'created';
}

export interface SetupHarnessArtifactOptions {
  isUiProject?: boolean;
}

/**
 * Generates per-harness rules, skills, and lifecycle hook scripts.
 * Exclusively supports: Antigravity (.agents/), Claude Code (.claude/), Codex (.codex/),
 * and OpenCode (.opencode/). Never creates or modifies AGENTS.md, GEMINI.md, or CLAUDE.md.
 */
export async function setupHarnessArtifacts(
  projectRoot: string,
  harnesses: AgentHarness[],
  options: SetupHarnessArtifactOptions = {}
): Promise<HarnessConfigResult[]> {
  const results: HarnessConfigResult[] = [];
  const selectedSet = new Set(harnesses.map(h => h.toLowerCase()));
  const shouldApply = (h: AgentHarness) => selectedSet.has('all') || selectedSet.has(h);

  const isUiProject = options.isUiProject ?? true;
  const ruleTemplate = isUiProject ? STRATA_FRONTEND_RULE : STRATA_TS_RULE;
  const ruleFilename = isUiProject ? 'strata-frontend.md' : 'strata-ts.md';
  const skillTemplate = isUiProject ? STRATA_INSPECT_SKILL : STRATA_TS_SKILL;
  const claudeCommandTemplate = isUiProject ? STRATA_CLAUDE_COMMAND : STRATA_TS_CLAUDE_COMMAND;

  const sharedSkillPath = join(projectRoot, '.agents', 'skills', 'use-strata', 'SKILL.md');

  const record = (harness: string, file: string, action: ConfigAction) => {
    results.push({ harness, file, action });
  };

  // Helper to cleanly clean up legacy skill directory
  const cleanupLegacy = async (dirPath: string) => {
    if (existsSync(dirPath)) {
      try {
        await fs.rm(dirPath, { recursive: true, force: true });
      } catch { /* Ignore unreadable or missing config file. */ }
    }
  };

  let sharedAgentsHookHandledThisRun = false;
  const ensureAgentsHookScript = async (harnessLabel: string) => {
    if (sharedAgentsHookHandledThisRun) return;
    sharedAgentsHookHandledThisRun = true;
    const hAction = await writeManagedHookScript(join(projectRoot, '.agents', 'hooks', 'strata-post-write.sh'));
    record(harnessLabel, '.agents/hooks/strata-post-write.sh', hAction);
  };

  let sharedAgentsSkillHandledThisRun = false;
  const ensureAgentsSkill = async (harnessLabel: string) => {
    if (sharedAgentsSkillHandledThisRun) return;
    sharedAgentsSkillHandledThisRun = true;
    await cleanupLegacy(join(projectRoot, '.agents', 'skills', 'strata-inspect'));
    const sAction = await writeManagedMarkdownArtifact(sharedSkillPath, skillTemplate);
    record(harnessLabel, '.agents/skills/use-strata/SKILL.md', sAction);
  };

  // 1. Google Antigravity (.agents/rules/, .agents/skills/, .agents/hooks/ — no .gemini/ or GEMINI.md)
  if (shouldApply('antigravity')) {
    const staleOtherRuleName = isUiProject ? 'strata-ts.md' : 'strata-frontend.md';
    await cleanupLegacyManagedFile(join(projectRoot, '.agents', 'rules', staleOtherRuleName), 'managed-marker: strata-rule-');

    const rAction = await writeManagedMarkdownArtifact(
      join(projectRoot, '.agents', 'rules', ruleFilename),
      ruleTemplate
    );
    record('Google Antigravity', `.agents/rules/${ruleFilename}`, rAction);

    // Clean up legacy .gemini/ strata-managed files (Antigravity does not index workspace .gemini/)
    await cleanupLegacy(join(projectRoot, '.gemini', 'skills', 'strata-inspect'));
    await cleanupLegacy(join(projectRoot, '.gemini', 'skills', 'use-strata'));
    await cleanupLegacyManagedFile(join(projectRoot, '.gemini', 'rules', 'strata-frontend.md'), 'Strata-MCP');
    await cleanupLegacyManagedFile(join(projectRoot, '.gemini', 'hooks', 'strata-post-write.sh'), 'Strata-MCP Post-Write');

    await ensureAgentsSkill('Google Antigravity');
    await ensureAgentsHookScript('Google Antigravity');
  }

  // 2. Claude Code (.claude/)
  if (shouldApply('claude')) {
    await cleanupLegacy(join(projectRoot, '.claude', 'skills', 'strata-inspect'));
    const skillAction = await writeManagedMarkdownArtifact(
      join(projectRoot, '.claude', 'skills', 'use-strata', 'SKILL.md'),
      skillTemplate
    );
    record('Claude Code', '.claude/skills/use-strata/SKILL.md', skillAction);

    await cleanupLegacy(join(projectRoot, '.claude', 'commands', 'strata-inspect.md'));
    const cAction = await writeManagedMarkdownArtifact(
      join(projectRoot, '.claude', 'commands', 'use-strata.md'),
      claudeCommandTemplate
    );
    record('Claude Code', '.claude/commands/use-strata.md', cAction);

    const hAction = await writeManagedHookScript(join(projectRoot, '.claude', 'hooks', 'strata-post-write.sh'));
    record('Claude Code', '.claude/hooks/strata-post-write.sh', hAction);
  }

  // 3. OpenAI Codex (.codex/)
  if (shouldApply('codex')) {
    await cleanupLegacy(join(projectRoot, '.codex', 'skills', 'strata-inspect'));
    const sAction = await writeManagedMarkdownArtifact(
      join(projectRoot, '.codex', 'skills', 'use-strata', 'SKILL.md'),
      skillTemplate
    );
    record('Codex', '.codex/skills/use-strata/SKILL.md', sAction);

    const hAction = await writeManagedHookScript(join(projectRoot, '.codex', 'hooks', 'strata-post-write.sh'));
    record('Codex', '.codex/hooks/strata-post-write.sh', hAction);
  }

  // 4. OpenCode (.opencode/skills/ & .opencode/plugins/)
  if (shouldApply('opencode')) {
    await cleanupLegacy(join(projectRoot, 'opencode', 'skills', 'strata-inspect'));
    await cleanupLegacy(join(projectRoot, 'opencode', 'skills', 'use-strata'));
    const sAction = await writeManagedMarkdownArtifact(
      join(projectRoot, '.opencode', 'skills', 'use-strata', 'SKILL.md'),
      skillTemplate
    );
    record('OpenCode', '.opencode/skills/use-strata/SKILL.md', sAction);

    await cleanupLegacyManagedFile(join(projectRoot, 'opencode', 'hooks', 'strata-post-write.sh'), 'Strata-MCP Post-Write');
  }

  // Fallback if skipping MCP config
  if (selectedSet.has('skip')) {
    await ensureAgentsSkill('Fallback Skills');
    await ensureAgentsHookScript('Fallback Hooks');
  }

  return results;
}
