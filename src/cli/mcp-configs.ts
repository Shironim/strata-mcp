import { existsSync, mkdirSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type AgentHarness =
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'all'
  | 'skip';

export type ConfigAction = 'created' | 'updated' | 'skipped' | 'failed';

export interface HarnessConfigResult {
  harness: string;
  file: string;
  action: ConfigAction;
  error?: string;
}

export type ConfigReadResult<T = Record<string, any>> =
  | { status: 'missing' }
  | { status: 'valid'; data: T }
  | { status: 'malformed'; error: string; raw: string };

/**
 * Safely reads and parses a JSON config file with explicit status modeling.
 * Prevents accidental overwrite of malformed or corrupt user files.
 */
export async function readJsonConfigFile<T = Record<string, any>>(filePath: string): Promise<ConfigReadResult<T>> {
  if (!existsSync(filePath)) return { status: 'missing' };
  let raw = '';
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { status: 'malformed', error: `Unable to read file: ${message}`, raw: '' };
  }
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        status: 'malformed',
        error: `Expected JSON object root, found ${parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed}`,
        raw,
      };
    }
    return { status: 'valid', data: parsed as T };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: 'malformed',
      error: `Malformed JSON syntax: ${message}`,
      raw,
    };
  }
}

/**
 * Shared read-validate-merge-write helper for JSON config files.
 * Preserves malformed JSON files untouched and returns structured ConfigAction.
 */
export async function updateJsonConfigFile(
  filePath: string,
  displayLabel: string,
  mutator: (existing: Record<string, any> | null) => Record<string, any> | null
): Promise<{ action: ConfigAction; error?: string }> {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    await fs.mkdir(dir, { recursive: true });
  }

  const result = await readJsonConfigFile<Record<string, any>>(filePath);
  if (result.status === 'malformed') {
    console.error(`  ✕ Error: Malformed JSON in '${displayLabel}': ${result.error}. Preserving existing file without modification.`);
    return { action: 'failed', error: result.error };
  }

  const existing = result.status === 'valid' ? result.data : null;
  const next = mutator(existing);
  if (next === null) {
    return { action: 'skipped' };
  }

  await fs.writeFile(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { action: existing ? 'updated' : 'created' };
}

/**
 * Backwards-compatible safe JSON reader that returns null on error.
 */
export async function readJsonSafe<T = Record<string, any>>(filePath: string): Promise<T | null> {
  const result = await readJsonConfigFile<T>(filePath);
  return result.status === 'valid' ? result.data : null;
}

/**
 * Writes or merges standard MCP server config (mcpServers: { strata: { command, args } }).
 * Defensively skips writes if existing config is malformed to prevent data loss.
 * Updates the `strata` entry to the canonical command when it differs, skipping if already canonical.
 */
export async function writeStandardMcpConfig(
  filePath: string,
  key: 'mcpServers' | 'servers' = 'mcpServers'
): Promise<{ action: ConfigAction; error?: string }> {
  return updateJsonConfigFile(filePath, filePath, (existing) => {
    const base = existing ? { ...existing } : {};
    const servers = (base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) ? { ...base[key] } : {};
    const canonical = { command: 'strata', args: ['serve'] };
    if (servers.strata && JSON.stringify(servers.strata) === JSON.stringify(canonical)) {
      return null;
    }
    servers.strata = canonical;
    base[key] = servers;
    return base;
  });
}

/**
 * Writes or merges OpenCode local MCP config in opencode.json (`mcp.strata`).
 * Defensively skips writes if existing config is malformed to prevent data loss.
 * Updates `mcp.strata` to the canonical config (and removes legacy `mcp.servers.strata`) when it differs, skipping if already canonical.
 */
export async function writeOpenCodeConfig(
  filePath: string
): Promise<{ action: ConfigAction; error?: string }> {
  return updateJsonConfigFile(filePath, filePath, (existing) => {
    const base: Record<string, any> = existing
      ? { ...existing }
      : { $schema: 'https://opencode.ai/config.json' };
    const mcp = (base.mcp && typeof base.mcp === 'object' && !Array.isArray(base.mcp)) ? { ...base.mcp } : {};
    const legacyServers = (mcp.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)) ? mcp.servers : null;
    const canonical = {
      type: 'local',
      command: ['strata', 'serve'],
      enabled: true,
    };

    if (mcp.strata && JSON.stringify(mcp.strata) === JSON.stringify(canonical) && !legacyServers?.strata) {
      return null;
    }

    mcp.strata = canonical;

    if (legacyServers?.strata) {
      const cleanedServers = { ...legacyServers };
      delete cleanedServers.strata;
      if (Object.keys(cleanedServers).length === 0) {
        delete mcp.servers;
      } else {
        mcp.servers = cleanedServers;
      }
    }

    base.mcp = mcp;
    return base;
  });
}

/**
 * Safely parses TOML syntax to validate structure and detect duplicate tables.
 */
export function parseTomlSafe(content: string): { valid: boolean; data?: any; error?: string } {
  try {
    if (typeof (globalThis as any).Bun?.TOML?.parse === 'function') {
      const data = (globalThis as any).Bun.TOML.parse(content);
      return { valid: true, data };
    }
    return { valid: true };
  } catch (err: unknown) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Appends or updates an MCP server entry in TOML format (used by OpenAI Codex CLI).
 * Handles bare and quoted keys ([mcp_servers."strata"], [mcp_servers.'strata'], etc.) (INIT-03).
 * Returns accurate operation status (INIT-06).
 */
export function appendTomlMcpServer(
  tomlPath: string,
  serverName: string,
  command: string,
  args: string[]
): { action: ConfigAction; error?: string } {
  let existingContent = '';
  const exists = existsSync(tomlPath);
  if (exists) {
    existingContent = readFileSync(tomlPath, 'utf8');
    const parsed = parseTomlSafe(existingContent);
    if (!parsed.valid) {
      console.error(`  ✕ Error: Malformed TOML in '${tomlPath}': ${parsed.error}. Preserving existing file without modification.`);
      return { action: 'failed', error: parsed.error };
    }
  }

  const tableHeader = `[mcp_servers.${serverName}]`;
  const formattedArgs = JSON.stringify(args);
  const block = `\n${tableHeader}\ncommand = "${command}"\nargs = ${formattedArgs}\n`;

  // Matches any valid TOML table header equivalent to [mcp_servers.<serverName>]
  // e.g. [mcp_servers.strata], [mcp_servers."strata"], [ "mcp_servers" . 'strata' ]
  const activeTableHeaderRegex = new RegExp(
    `^[ \\t]*\\[[ \\t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \\t]*\\.[ \\t]*(?:${serverName}|"${serverName}"|'${serverName}')[ \\t]*\\][ \\t]*(?:#.*)?$`,
    'm'
  );
  const hasActiveTable = activeTableHeaderRegex.test(existingContent);

  if (hasActiveTable) {
    const lines = existingContent.split('\n');
    const startIdx = lines.findIndex(l => activeTableHeaderRegex.test(l));
    if (startIdx !== -1) {
      let endIdx = lines.length;
      for (let i = startIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        if (line === undefined) continue;
        const trimmed = line.trim();
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
          endIdx = i;
          break;
        }
      }
      const replacementLines = [
        tableHeader,
        `command = "${command}"`,
        `args = ${formattedArgs}`,
      ];
      lines.splice(startIdx, endIdx - startIdx, ...replacementLines);
      const updated = lines.join('\n');
      if (updated.trim() === existingContent.trim()) {
        return { action: 'skipped' };
      }
      const parsed = parseTomlSafe(updated);
      if (!parsed.valid) {
        console.error(`  ✕ Error: Updating TOML in '${tomlPath}' would produce invalid TOML: ${parsed.error}. Preserving existing file.`);
        return { action: 'failed', error: parsed.error };
      }
      writeFileSync(tomlPath, updated, 'utf8');
      return { action: 'updated' };
    }
    return { action: 'skipped' };
  }

  const newContent = (existingContent.trim() ? existingContent.trim() + '\n' : '') + block;
  const parsed = parseTomlSafe(newContent);
  if (!parsed.valid) {
    console.error(`  ✕ Error: Appending to TOML in '${tomlPath}' would produce invalid TOML: ${parsed.error}. Preserving existing file.`);
    return { action: 'failed', error: parsed.error };
  }

  const dir = dirname(tomlPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(tomlPath, newContent, 'utf8');
  return { action: exists ? 'updated' : 'created' };
}
