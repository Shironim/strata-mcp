import type { Database } from 'bun:sqlite';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function getMeta(db: Database, key: string): string | null {
  const row = db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null;
  return row ? row.value : null;
}

export function setMeta(db: Database, key: string, value: string): void {
  db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [key, value]);
}

/**
 * Returns the current workspace index revision token stored in SQLite meta, if initialized.
 */
export function getWorkspaceRevision(db: Database): string | undefined {
  return getMeta(db, 'workspace_revision') ?? undefined;
}

export interface RevisionDeltaEntry {
  path: string;
  contentHash?: string;
}

export function refreshWorkspaceRevision(
  db: Database,
  engineFingerprint: string,
  pkgFingerprint?: string,
  forceAdvance = false,
  deltaEntries?: RevisionDeltaEntry[]
): string {
  const effectivePkgFp = pkgFingerprint ?? getMeta(db, 'packages_fingerprint') ?? '';
  const prevDigest = getMeta(db, 'workspace_digest');
  const existingRev = getMeta(db, 'workspace_revision');

  let digest: string;
  if (deltaEntries && prevDigest && existingRev) {
    if (!forceAdvance && deltaEntries.length === 0) {
      return existingRev;
    }
    const sorted = [...deltaEntries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const hasher = createHash('sha256');
    hasher.update(prevDigest);
    hasher.update('\0');
    hasher.update(engineFingerprint);
    hasher.update('\0');
    hasher.update(effectivePkgFp);
    for (const entry of sorted) {
      hasher.update('\0');
      hasher.update(entry.path);
      hasher.update(':');
      hasher.update(entry.contentHash ?? 'DELETED');
    }
    digest = hasher.digest('hex');
  } else {
    const fileRows = db
      .query('SELECT path, content_hash FROM files ORDER BY path ASC')
      .all() as Array<{ path: string; content_hash: string }>;

    const hasher = createHash('sha256');
    hasher.update(engineFingerprint);
    hasher.update('\0');
    hasher.update(effectivePkgFp);
    for (const r of fileRows) {
      hasher.update('\0');
      hasher.update(r.path);
      hasher.update(':');
      hasher.update(r.content_hash);
    }
    digest = hasher.digest('hex');
  }

  if (!forceAdvance && prevDigest === digest && existingRev) {
    return existingRev;
  }

  const prevEpoch = Number.parseInt(getMeta(db, 'workspace_epoch') ?? '0', 10);
  const nextEpoch = Number.isFinite(prevEpoch) && prevEpoch >= 0 ? prevEpoch + 1 : 1;
  const rev = `rev:${nextEpoch}:${digest.slice(0, 8)}`;
  setMeta(db, 'workspace_epoch', String(nextEpoch));
  setMeta(db, 'workspace_digest', digest);
  setMeta(db, 'workspace_revision', rev);
  return rev;
}

export async function computeGitStateFingerprint(absRoot: string): Promise<string | null> {
  if (!existsSync(join(absRoot, '.git'))) return null;
  try {
    const [headRes, statusRes] = await Promise.all([
      execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: absRoot,
        encoding: 'utf8',
        timeout: 1500,
      }),
      execFileAsync('git', ['status', '--porcelain'], {
        cwd: absRoot,
        encoding: 'utf8',
        timeout: 2000,
      }),
    ]);
    const head = headRes.stdout.trim();
    // If working tree is completely clean, HEAD alone guarantees no source file changed
    if (statusRes.stdout.trim() === '') {
      return `clean:${head}`;
    }
    return null;
  } catch {
    return null;
  }
}
