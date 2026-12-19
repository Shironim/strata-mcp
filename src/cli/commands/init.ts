import { readSourceFile } from '../../engine/source-file';
import { existsSync, lstatSync, promises as fs } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { iterateFiles } from '../../engine/collector';
import { defaultWarmDbPool, syncWorkspaceV3 } from '../../engine/v2';
import { StrataTelemetry } from '../../engine/telemetry';
import { setupHarnessConfigs, setupHarnessArtifacts } from '../harness-configs';
import type { AgentHarness } from '../mcp-configs';
import { STRATA_VERSION } from '../../version';
import {
  classifySyncError,
  createSyncProgressReporter,
  formatSyncDuration,
} from '../ui/sync-progress';

export interface StrataInitOptions {
  cwd?: string;
  harness?: string;
  yes?: boolean;
  force?: boolean;
}

/**
 * Checks whether .gitignore already has an active, non-negated rule for .strata.
 */
function hasActiveStrataIgnore(content: string): boolean {
  const lines = content.split('\n');
  let hasIgnore = false;
  let hasNegation = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (
      line === '!.strata' ||
      line === '!.strata/' ||
      line === '!/.strata' ||
      line === '!/.strata/' ||
      line === '!**/.strata' ||
      line === '!**/.strata/'
    ) {
      hasNegation = true;
    } else if (
      line === '.strata' ||
      line === '.strata/' ||
      line === '/.strata' ||
      line === '/.strata/' ||
      line === '**/.strata' ||
      line === '**/.strata/'
    ) {
      hasIgnore = true;
      hasNegation = false;
    }
  }
  return hasIgnore && !hasNegation;
}

export interface DetectedProjectProfile {
  label: string;
  isUiProject: boolean;
}

const UI_FRAMEWORK_DEPS: Array<{ pkg: string; label: string }> = [
  { pkg: 'nuxt', label: 'Nuxt (Vue 3)' },
  { pkg: 'nuxt3', label: 'Nuxt (Vue 3)' },
  { pkg: '@nuxt/kit', label: 'Nuxt (Vue 3)' },
  { pkg: 'next', label: 'Next.js (React)' },
  { pkg: 'astro', label: 'Astro' },
  { pkg: 'vue', label: 'Vue 3 / SFC' },
  { pkg: '@inertiajs/vue3', label: 'Inertia (Vue 3)' },
  { pkg: '@inertiajs/react', label: 'Inertia (React)' },
  { pkg: '@inertiajs/svelte', label: 'Inertia (Svelte)' },
  { pkg: 'react', label: 'React' },
  { pkg: 'react-dom', label: 'React' },
  { pkg: 'svelte', label: 'Svelte' },
  { pkg: '@sveltejs/kit', label: 'SvelteKit' },
  { pkg: 'solid-js', label: 'SolidJS' },
  { pkg: 'preact', label: 'Preact' },
  { pkg: '@angular/core', label: 'Angular' },
];

const UI_SOURCE_EXTENSIONS = new Set(['.vue', '.svelte', '.astro', '.tsx', '.jsx']);
const SCRIPT_SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

/**
 * Detects whether the workspace uses a UI frontend framework or is a non-UI TypeScript/JavaScript project.
 */
export async function detectProjectProfile(projectRoot: string): Promise<DetectedProjectProfile> {
  const pkgPath = join(projectRoot, 'package.json');
  let hasPackageJson = false;
  let hasPkgScriptSignals = false;
  let directDepLabel: string | null = null;
  let peerDepLabel: string | null = null;

  if (existsSync(pkgPath)) {
    hasPackageJson = true;
    try {
      const raw = await fs.readFile(pkgPath, 'utf8');
      const pkg = JSON.parse(raw);
      const directDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      const peerDeps = { ...pkg.peerDependencies };
      for (const candidate of UI_FRAMEWORK_DEPS) {
        if (directDeps[candidate.pkg]) {
          directDepLabel = candidate.label;
          break;
        }
      }
      if (!directDepLabel) {
        for (const candidate of UI_FRAMEWORK_DEPS) {
          if (peerDeps[candidate.pkg]) {
            peerDepLabel = candidate.label;
            break;
          }
        }
      }
      const deps = { ...directDeps, ...peerDeps };
      hasPkgScriptSignals = Boolean(
        deps.typescript || deps['@types/node'] || deps['bun-types'] || pkg.main || pkg.bin || pkg.exports || pkg.type === 'module'
      );
    } catch {
      // Ignore malformed package.json and continue with file inspection
    }
  }

  if (directDepLabel) {
    return { label: directDepLabel, isUiProject: true };
  }

  let hasUiFiles = false;
  let hasScriptFiles = false;
  let scannedFiles = 0;
  try {
    for await (const file of iterateFiles(projectRoot)) {
      if (++scannedFiles > 500) break;
      const ext = extname(file).toLowerCase();
      if (UI_SOURCE_EXTENSIONS.has(ext)) {
        hasUiFiles = true;
        break;
      }
      if (SCRIPT_SOURCE_EXTENSIONS.has(ext)) {
        hasScriptFiles = true;
      }
    }
  } catch {
    // Graceful fallback when workspace is unreadable or uninitialized
  }

  if (peerDepLabel) {
    return hasUiFiles
      ? { label: peerDepLabel, isUiProject: true }
      : { label: `${peerDepLabel} (peer-only)`, isUiProject: false };
  }

  if (hasUiFiles) {
    return { label: 'Frontend Workspace', isUiProject: true };
  }

  const hasTsConfig = existsSync(join(projectRoot, 'tsconfig.json'));
  if (hasPackageJson || hasTsConfig || hasScriptFiles || hasPkgScriptSignals) {
    return { label: 'TypeScript / JavaScript Project (Non-UI)', isUiProject: false };
  }

  return { label: 'Generic Workspace', isUiProject: false };
}

/**
 * Detects existing client harness directories/configurations in the workspace.
 */
export function detectExistingHarnesses(projectRoot: string): Exclude<AgentHarness, 'all' | 'skip'>[] {
  const detected: Exclude<AgentHarness, 'all' | 'skip'>[] = [];
  if (existsSync(join(projectRoot, '.agents')) || existsSync(join(projectRoot, '.gemini')) || existsSync(join(projectRoot, 'GEMINI.md'))) {
    detected.push('antigravity');
  }
  if (
    existsSync(join(projectRoot, '.claude')) ||
    existsSync(join(projectRoot, 'CLAUDE.md')) ||
    existsSync(join(projectRoot, '.mcp.json'))
  ) {
    detected.push('claude');
  }
  if (existsSync(join(projectRoot, '.codex'))) {
    detected.push('codex');
  }
  if (
    existsSync(join(projectRoot, 'opencode.json')) ||
    existsSync(join(projectRoot, 'opencode')) ||
    existsSync(join(projectRoot, '.opencode'))
  ) {
    detected.push('opencode');
  }
  return detected;
}

/**
 * Parses user input or CLI flags into recognized AgentHarness entries.
 * Supports single values and comma-separated lists (e.g. `claude,codex`).
 */
export function parseHarnessArg(arg?: string): AgentHarness[] {
  if (!arg) return ['all'];
  const normalized = arg.toLowerCase().trim();
  if (!normalized) return ['all'];

  const tokens = normalized.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return ['all'];

  const parsed: AgentHarness[] = [];
  for (const token of tokens) {
    let mapped: AgentHarness;
    switch (token) {
      case '1':
      case 'antigravity':
      case 'gemini':
        mapped = 'antigravity';
        break;
      case '2':
      case 'claude':
      case 'claude-code':
        mapped = 'claude';
        break;
      case '3':
      case 'codex':
      case 'openai-codex':
        mapped = 'codex';
        break;
      case '4':
      case 'opencode':
        mapped = 'opencode';
        break;
      case '5':
      case 'all':
        mapped = 'all';
        break;
      case '6':
      case 'skip':
      case 'none':
        mapped = 'skip';
        break;
      default:
        throw new Error(
          `Unknown agent harness: '${token}'. Valid options: antigravity, claude, codex, opencode, all, skip (or 1-6)`
        );
    }
    if (!parsed.includes(mapped)) {
      parsed.push(mapped);
    }
  }
  return parsed;
}

/**
 * Interactive prompt for selecting agent harness when running in a TTY.
 */
async function promptHarnessChoice(detected: Exclude<AgentHarness, 'all' | 'skip'>[] = []): Promise<AgentHarness[]> {
  const mark = (h: Exclude<AgentHarness, 'all' | 'skip'>) => (detected.includes(h) ? ' [detected]' : '');
  const singleDefaultMap: Record<Exclude<AgentHarness, 'all' | 'skip'>, string> = {
    antigravity: '1',
    claude: '2',
    codex: '3',
    opencode: '4',
  };
  const defaultChoice = detected.length === 1 ? singleDefaultMap[detected[0]!] : '5';

  console.log(`?  Select AI Agent Harness to configure for this project:`);
  console.log(`   [1] Google Antigravity (.agents/skills/, .agents/rules/, .agents/hooks/ + global MCP notice)${mark('antigravity')}`);
  console.log(`   [2] Claude Code        (.mcp.json, .claude/settings.json, .claude/skills/, .claude/hooks/)${mark('claude')}`);
  console.log(`   [3] OpenAI Codex       (.codex/config.toml, .codex/skills/, .codex/hooks/)${mark('codex')}`);
  console.log(`   [4] OpenCode           (opencode.json, .opencode/skills/, .opencode/plugins/)${mark('opencode')}`);
  console.log(`   [5] All (Multi-Harness)`);
  console.log(`   [6] Skip MCP Config    (Guidance & SQLite index only)\n`);

  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(`Enter choice [1-6] (default: ${defaultChoice}): `);
    const choice = answer.trim() || defaultChoice;
    return parseHarnessArg(choice);
  } finally {
    rl.close();
    if (typeof input.pause === 'function') {
      input.pause();
    }
  }
}

export async function handleStrataInit(options: StrataInitOptions = {}): Promise<void> {
  const rawTarget = options.cwd ?? '.';
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
    throw new Error('Target workspace path cannot be empty.');
  }
  const cwd = resolve(process.cwd(), rawTarget);
  if (!existsSync(cwd)) {
    throw new Error(`Target workspace directory does not exist: ${cwd}`);
  }
  if (!lstatSync(cwd).isDirectory()) {
    throw new Error(`Target workspace path is not a directory: ${cwd}`);
  }
  const profile = await detectProjectProfile(cwd);
  const framework = profile.label;

  const cyan = '\x1b[36m';
  const green = '\x1b[32m';
  const bold = '\x1b[1m';
  const dim = '\x1b[2m';
  const reset = '\x1b[0m';

  console.log(`\n${cyan}◆${reset}  ${bold}strata init v${STRATA_VERSION}${reset}`);
  console.log(`${cyan}│${reset}  ${profile.isUiProject ? 'Frontend Structural AST Intelligence & Local MCP Engine' : 'Structural AST Intelligence & Local MCP Engine (TS/JS)'}`);
  console.log(`${cyan}│${reset}`);
  console.log(`${cyan}◇${reset}  Target Workspace: ${bold}${cwd}${reset}`);
  console.log(`${cyan}│${reset}  • Detected: ${green}${framework}${reset}`);

  // Determine harnesses to configure
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.BUN_TEST);
  const isCI = Boolean(process.env.CI || process.env.CONTINUOUS_INTEGRATION);
  const detectedHarnesses = detectExistingHarnesses(cwd);
  let selectedHarnesses: AgentHarness[];
  if (options.harness) {
    selectedHarnesses = parseHarnessArg(options.harness);
  } else if (options.yes || !process.stdin.isTTY || isTest || isCI) {
    selectedHarnesses = detectedHarnesses.length > 0 ? detectedHarnesses : ['all'];
  } else {
    selectedHarnesses = await promptHarnessChoice(detectedHarnesses);
  }

  console.log(`${cyan}│${reset}  • Harnesses: ${bold}${selectedHarnesses.join(', ')}${reset}${!options.harness && detectedHarnesses.length > 0 ? ` ${dim}(detected; pass --harness all to configure all clients)${reset}` : ''}`);
  console.log(`${cyan}◇${reset}  Creating local project structure & agent artifacts:`);

  // 1. Prepare directory structure for graph cache
  const strataDir = join(cwd, '.strata');
  await fs.mkdir(strataDir, { recursive: true });

  console.log(`${cyan}│${reset}  ${green}✔${reset} .strata/                   ${dim}(Isolated SQLite graph cache)${reset}`);

  // 2. Write agent harness rules, skills, and hooks (respecting selected harness & project type)
  const artifactResults = await setupHarnessArtifacts(cwd, selectedHarnesses, {
    isUiProject: profile.isUiProject,
  });
  for (const art of artifactResults) {
    if (art.action === 'skipped') {
      console.log(`${cyan}│${reset}  ${dim}• Up to date: ${art.file}${reset}`);
    } else {
      const actionText = art.action === 'updated' ? 'merged/updated' : 'configured';
      console.log(`${cyan}│${reset}  ${green}✔${reset} ${art.file.padEnd(35)} ${dim}(${art.harness} ${actionText})${reset}`);
    }
  }

  // 3. Update or create .gitignore (INIT-11)
  const strataGitignore = join(strataDir, '.gitignore');
  if (!existsSync(strataGitignore)) {
    await fs.writeFile(strataGitignore, '*\n', 'utf8');
  }

  const gitignorePath = join(cwd, '.gitignore');
  if (existsSync(gitignorePath)) {
    const content = await readSourceFile(gitignorePath);
    if (!hasActiveStrataIgnore(content)) {
      await fs.appendFile(gitignorePath, '\n# Strata AST cache\n.strata/\n', 'utf8');
      console.log(`${cyan}│${reset}  ${green}✔${reset} .gitignore                 ${dim}(Added .strata/ entry)${reset}`);
    }
  } else {
    await fs.writeFile(gitignorePath, '# Strata AST cache\n.strata/\n', 'utf8');
    console.log(`${cyan}│${reset}  ${green}✔${reset} .gitignore                 ${dim}(Created with .strata/ entry)${reset}`);
  }

  // 4. Generate local project MCP configurations (INIT-02, INIT-06, INIT-08)
  const configResults = await setupHarnessConfigs(cwd, selectedHarnesses);
  if (configResults.length > 0) {
    console.log(`${cyan}│${reset}`);
    console.log(`${cyan}◇${reset}  Configuring local Agent Harness & MCP settings:`);
    for (const res of configResults) {
      if (res.action === 'failed') {
        console.error(`${cyan}│${reset}  \x1b[31m✕\x1b[0m ${res.file.padEnd(25)} ${dim}(${res.harness} failed: ${res.error || 'configuration error'})${reset}`);
      } else if (res.action === 'skipped') {
        console.log(`${cyan}│${reset}  ${dim}• ${res.file.padEnd(25)} (${res.harness} skipped - already configured)${reset}`);
      } else {
        const actionText = res.action === 'updated' ? 'merged/updated' : 'configured';
        console.log(`${cyan}│${reset}  ${green}✔${reset} ${res.file.padEnd(25)} ${dim}(${res.harness} ${actionText})${reset}`);
      }
    }

    const failedConfigs = configResults.filter(r => r.action === 'failed');
    if (failedConfigs.length > 0) {
      console.error(`${cyan}│${reset}`);
      console.error(`${cyan}│${reset}  \x1b[1;31m✕ Configuration failed for ${failedConfigs.length} harness config(s)\x1b[0m`);
      console.error(`${cyan}│${reset}  \x1b[1mPartial Initialization State:\x1b[0m`);
      console.error(`${cyan}│${reset}    ✓ Agent harness rules, skills & hooks: Scaffolding complete`);
      console.error(`${cyan}│${reset}    ✕ Local MCP configurations: Incomplete / corrupt files`);
      console.error(`${cyan}│${reset}    - Frontend component graph: Not yet indexed`);
      console.error(`${cyan}│${reset}`);
      throw new Error(`Configuration failed for harness: ${failedConfigs.map(f => `${f.file} (${f.error || 'malformed'})`).join(', ')}`);
    }
  }

  // 5. Run incremental sync by default; full rebuild only when --force is explicitly passed.
  console.log(`${cyan}│${reset}`);
  console.log(`${cyan}◇${reset}  ${profile.isUiProject ? 'Indexing frontend components:' : 'Indexing workspace source files:'}`);
  try {
    const { onProgress, stageDurationsMs } = createSyncProgressReporter();

    const stats = await syncWorkspaceV3(cwd, { force: Boolean(options.force), onProgress });
    const totalFiles = stats.added + stats.modified + stats.unchanged;
    StrataTelemetry.recordSync(cwd, {
      source: 'strata_init',
      mode: stats.mode,
      files: totalFiles,
      symbols: stats.symbolsIndexed,
      edges: stats.edgesIndexed,
      packages: stats.packagesSynced,
      durationMs: stats.durationMs,
      workersUsed: stats.workersUsed,
      stages: stageDurationsMs,
    });
    const durationLabel = formatSyncDuration(stats.durationMs);
    console.log(`${cyan}│${reset}`);
    console.log(`${cyan}│${reset}  ${green}✔${reset} Indexed ${totalFiles.toLocaleString()} files (${stats.symbolsIndexed.toLocaleString()} symbols, ${stats.edgesIndexed.toLocaleString()} edges, ${stats.packagesSynced} package(s)) into .strata/graph.db in ${durationLabel}`);
  } catch (err: unknown) {
    const { failurePhase, recoveryInstruction, rawMessage } = classifySyncError(err);

    console.error(`${cyan}│${reset}`);
    console.error(`${cyan}│${reset}  \x1b[1;31m✕ Initial component indexing failed (${failurePhase})\x1b[0m`);
    console.error(`${cyan}│${reset}  \x1b[1mPartial Initialization State:\x1b[0m`);
    console.error(`${cyan}│${reset}    ✓ Agent harness rules, skills & hooks: Scaffolding complete`);
    console.error(`${cyan}│${reset}    ✓ Local MCP configurations: Configured`);
    console.error(`${cyan}│${reset}    ✕ Frontend component graph: Incomplete`);
    console.error(`${cyan}│${reset}`);
    console.error(`${cyan}│${reset}  \x1b[1;31mError Details:\x1b[0m ${rawMessage}`);
    console.error(`${cyan}│${reset}  \x1b[1;33mRecovery Instruction:\x1b[0m ${recoveryInstruction}`);
    console.error(`${cyan}│${reset}`);

    throw new Error(`Initial indexing failed (${failurePhase}): ${rawMessage}. ${recoveryInstruction}`);
  } finally {
    defaultWarmDbPool.close(cwd);
  }

  console.log(`${cyan}│${reset}`);
  console.log(`${cyan}└${reset}  ${bold}${green}Initialization complete!${reset} Your project is equipped with Strata AST intelligence. 🚀`);

  if (selectedHarnesses.includes('antigravity') || selectedHarnesses.includes('all')) {
    console.log(`\n   \x1b[33m!\x1b[0m  ${bold}Antigravity Global Scope Notice (IDE & CLI):${reset}`);
    console.log(`      • Skills (${cyan}.agents/skills/${reset}) and rules (${cyan}.agents/rules/${reset}) work per project.`);
    console.log(`      • Hooks do NOT run per project: copy ${cyan}.agents/hooks/${reset} & ${cyan}.agents/hooks.json${reset} entries to your global Antigravity hooks config (${cyan}~/.gemini/antigravity/${reset} or ${cyan}~/.gemini/antigravity-cli/${reset}).`);
    console.log(`      • MCP servers do NOT run per project for Antigravity. Register ${bold}strata${reset} globally in:`);
    console.log(`        • IDE: ${cyan}~/.gemini/antigravity/mcp_config.json${reset}`);
    console.log(`        • CLI: ${cyan}~/.gemini/antigravity-cli/mcp_config.json${reset}`);
    console.log(`      ${dim}{ "mcpServers": { "strata": { "command": "strata", "args": ["serve"] } } }${reset}`);
  }

  console.log(`   You can now run your AI agent in this directory (e.g. ${cyan}antigravity${reset}, ${cyan}claude${reset}, ${cyan}codex${reset}, ${cyan}opencode${reset}).\n`);
}
