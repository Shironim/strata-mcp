import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_DELTA_FILES = 2000;
const DEFAULT_GIT_TIMEOUT_MS = 3000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

const CRITICAL_CONFIG_FILES = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  '.gitignore',
  'septum.yaml',
  '.septum.yaml',
  'go.mod',
  'cargo.toml',
  'composer.json',
]);

export function isCriticalWorkspaceConfigPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').toLowerCase();
  const base = basename(normalized);
  if (CRITICAL_CONFIG_FILES.has(base)) return true;
  if (/^tsconfig(?:\.[^/]+)?\.json$/.test(base)) return true;
  if (/^(?:nuxt|vite|next|svelte|astro|strata|septum)\.config\.[^/]+$/.test(base)) return true;
  return false;
}

export type GitDeltaResult =
  | {
      ok: true;
      changedRelPaths: string[];
      deletedRelPaths: string[];
      currentHeadSha: string;
      dirtyRelPaths: string[];
    }
  | {
      ok: false;
      reason: string;
    };

async function runGitBuffer(cwd: string, args: string[], timeoutMs: number): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'buffer',
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
  });
  return stdout;
}

function parsePorcelainDirtyPaths(porcelainOutput: string): { paths: string[]; ok: boolean } {
  const tokens = porcelainOutput.split('\0');
  const dirty = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.length < 4) return { paths: [], ok: false };
    const xy = entry.slice(0, 2);
    const path1 = entry.slice(3);
    if (path1) dirty.add(path1);
    // Rename / copy entries in `-z` porcelain emit NUL-separated second path
    if (xy.includes('R') || xy.includes('C')) {
      const path2 = tokens[++i];
      if (path2) dirty.add(path2);
    }
  }
  return { paths: Array.from(dirty), ok: true };
}

/**
 * Resolves exact O(ΔF) changed and deleted relative paths since `lastSyncedSha` using Git.
 * Returns `{ ok: false }` to trigger a safe full scan whenever history, config, or scale boundaries apply.
 */
export async function resolveGitDelta(
  absRoot: string,
  lastSyncedSha: string | null,
  previousDirtyRelPaths: readonly string[] = [],
  options: { maxDeltaFiles?: number; timeoutMs?: number } = {}
): Promise<GitDeltaResult> {
  if (!existsSync(join(absRoot, '.git'))) {
    return { ok: false, reason: 'not_git_repo' };
  }
  if (!lastSyncedSha || !/^[0-9a-f]{7,64}$/i.test(lastSyncedSha)) {
    return { ok: false, reason: 'missing_base_sha' };
  }

  const maxDeltaFiles = options.maxDeltaFiles ?? DEFAULT_MAX_DELTA_FILES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  try {
    const [headBuf] = await Promise.all([
      runGitBuffer(absRoot, ['rev-parse', '--verify', 'HEAD'], timeoutMs),
      // Verify base commit exists in object store (shallow clone or rewritten history guard)
      runGitBuffer(absRoot, ['cat-file', '-e', `${lastSyncedSha}^{commit}`], timeoutMs),
    ]);
    const currentHeadSha = headBuf.toString('utf8').trim();
    if (!currentHeadSha) return { ok: false, reason: 'missing_head' };

    const [diffBuf, untrackedBuf, statusBuf] = await Promise.all([
      runGitBuffer(absRoot, ['diff', '--name-status', '-z', lastSyncedSha], timeoutMs),
      runGitBuffer(absRoot, ['ls-files', '--others', '--exclude-standard', '-z'], timeoutMs),
      runGitBuffer(absRoot, ['status', '--porcelain=v1', '-z'], timeoutMs),
    ]);

    const changed = new Set<string>();
    const deleted = new Set<string>();

    const diffTokens = diffBuf.toString('utf8').split('\0');
    for (let i = 0; i < diffTokens.length; i++) {
      const status = diffTokens[i];
      if (!status) continue;
      if (status.startsWith('R')) {
        const oldPath = diffTokens[++i];
        const newPath = diffTokens[++i];
        if (!oldPath || !newPath) return { ok: false, reason: 'malformed_diff_rename' };
        deleted.add(oldPath);
        changed.add(newPath);
      } else if (status.startsWith('C')) {
        const _oldPath = diffTokens[++i];
        const newPath = diffTokens[++i];
        if (!newPath) return { ok: false, reason: 'malformed_diff_copy' };
        changed.add(newPath);
      } else if (status === 'D') {
        const path = diffTokens[++i];
        if (!path) return { ok: false, reason: 'malformed_diff_delete' };
        deleted.add(path);
      } else {
        const path = diffTokens[++i];
        if (!path) return { ok: false, reason: 'malformed_diff_entry' };
        changed.add(path);
      }
    }

    for (const rel of untrackedBuf.toString('utf8').split('\0')) {
      if (rel) changed.add(rel);
    }

    // Re-verify paths that were uncommitted during the previous sync (catches git checkout / revert)
    for (const prevDirty of previousDirtyRelPaths) {
      if (prevDirty && !deleted.has(prevDirty)) {
        changed.add(prevDirty);
      }
    }

    for (const p of changed) {
      if (isCriticalWorkspaceConfigPath(p)) {
        return { ok: false, reason: `config_changed:${p}` };
      }
    }
    for (const p of deleted) {
      if (isCriticalWorkspaceConfigPath(p)) {
        return { ok: false, reason: `config_deleted:${p}` };
      }
    }

    const totalDelta = changed.size + deleted.size;
    if (totalDelta > maxDeltaFiles) {
      return { ok: false, reason: 'delta_too_large' };
    }

    const parsedDirty = parsePorcelainDirtyPaths(statusBuf.toString('utf8'));
    if (!parsedDirty.ok) {
      return { ok: false, reason: 'porcelain_parse_failed' };
    }

    return {
      ok: true,
      changedRelPaths: Array.from(changed),
      deletedRelPaths: Array.from(deleted),
      currentHeadSha,
      dirtyRelPaths: parsedDirty.paths,
    };
  } catch {
    return { ok: false, reason: 'git_command_failed' };
  }
}

/**
 * Captures HEAD SHA and currently uncommitted relative paths for future O(ΔF) delta syncs.
 */
export async function captureGitSyncBaseline(
  absRoot: string,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS
): Promise<{ headSha: string; dirtyRelPaths: string[] } | null> {
  if (!existsSync(join(absRoot, '.git'))) return null;
  try {
    const [headBuf, statusBuf] = await Promise.all([
      runGitBuffer(absRoot, ['rev-parse', '--verify', 'HEAD'], timeoutMs),
      runGitBuffer(absRoot, ['status', '--porcelain=v1', '-z'], timeoutMs),
    ]);
    const headSha = headBuf.toString('utf8').trim();
    if (!headSha) return null;
    const parsedDirty = parsePorcelainDirtyPaths(statusBuf.toString('utf8'));
    if (!parsedDirty.ok) return null;
    return { headSha, dirtyRelPaths: parsedDirty.paths };
  } catch {
    return null;
  }
}
