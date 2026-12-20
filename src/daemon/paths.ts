import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ANALYSIS_FINGERPRINT, STRATA_VERSION } from '../contracts/version';

export interface StrataDaemonPaths {
  dir: string;
  sockPath: string;
  lockPath: string;
  pidPath: string;
  logPath: string;
}

const MAX_DAEMON_LOG_BYTES = 5 * 1024 * 1024;

export function getStrataDaemonPaths(env: NodeJS.ProcessEnv = process.env): StrataDaemonPaths {
  const customDir = env.STRATA_DAEMON_DIR?.trim();
  const dir = customDir
    ? resolve(customDir)
    : env.XDG_RUNTIME_DIR?.trim()
      ? join(env.XDG_RUNTIME_DIR.trim(), 'strata-mcp')
      : join(homedir(), '.strata', 'run');
  const logDir = customDir ? dir : join(homedir(), '.strata');
  return {
    dir,
    sockPath: join(dir, 'daemon.sock'),
    lockPath: join(dir, 'daemon.lock'),
    pidPath: join(dir, 'daemon.pid'),
    logPath: join(logDir, 'daemon.log'),
  };
}

export function ensureStrataDaemonDir(paths: StrataDaemonPaths): void {
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(paths.dir, 0o700);
  } catch {
    // Best-effort on filesystems that do not support chmod.
  }
  const logParent = resolve(paths.logPath, '..');
  if (logParent !== paths.dir) {
    mkdirSync(logParent, { recursive: true, mode: 0o700 });
  }
}

export function computeStrataBuildHash(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.STRATA_DAEMON_BUILD_HASH?.trim();
  if (override) return override;
  try {
    const entry = process.argv[1] || import.meta.path;
    const st = statSync(entry);
    return `${STRATA_VERSION}:${ANALYSIS_FINGERPRINT}:${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return `${STRATA_VERSION}:${ANALYSIS_FINGERPRINT}`;
  }
}

export function resolveStrataDaemonIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STRATA_DAEMON_IDLE_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 50) return parsed;
  }
  return 15 * 60_000;
}

export function appendStrataDaemonLog(
  paths: StrataDaemonPaths,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  try {
    ensureStrataDaemonDir(paths);
    if (existsSync(paths.logPath)) {
      const st = statSync(paths.logPath);
      if (st.size > MAX_DAEMON_LOG_BYTES) {
        try {
          renameSync(paths.logPath, `${paths.logPath}.1`);
        } catch {
          // ignore rotation race
        }
      }
    }
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      daemonPid: process.pid,
      event,
      ...fields,
    });
    appendFileSync(paths.logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Telemetry logging must never crash daemon or proxy.
  }
}
