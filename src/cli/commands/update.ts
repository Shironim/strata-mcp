import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STRATA_VERSION } from '../../version';

export type InstallChannel = 'standalone' | 'bun-global' | 'npm-global';

export interface SelfUpdateOptions {
  check?: boolean;
  version?: string;
  json?: boolean;
}

export interface SelfUpdateResult {
  package_name: string;
  github_repo: string;
  channel: InstallChannel;
  current_version: string;
  target_version: string | null;
  update_available: boolean;
  updated: boolean;
  daemon_restarted?: boolean;
  restart_required?: boolean;
  message: string;
}

export interface SelfUpdateDeps {
  execPath?: string;
  entryPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchFn?: typeof fetch;
  runCommandFn?: (bin: string, args: string[]) => { status: number; stderr?: string; stdout?: string };
  stopDaemonFn?: () => { stopped: boolean; pid?: number } | Promise<{ stopped: boolean; pid?: number }>;
  fsOps?: Pick<typeof fs, 'writeFileSync' | 'chmodSync' | 'renameSync' | 'unlinkSync' | 'existsSync'> &
    Partial<Pick<typeof fs, 'readdirSync'>>;
  timeoutMs?: number;
}

async function stopDaemonBestEffort(
  stopDaemonFn?: SelfUpdateDeps['stopDaemonFn']
): Promise<boolean> {
  try {
    const fn =
      stopDaemonFn ??
      (async () => {
        const { stopStrataDaemon } = await import('../../daemon/daemon-proxy');
        return stopStrataDaemon();
      });
    const res = await fn();
    return Boolean(res && res.stopped);
  } catch {
    return false;
  }
}

function formatPostUpdateRestartHint(daemonStopped: boolean): string {
  return daemonStopped
    ? ' (stopped running daemon; restart your MCP client to load the new version)'
    : ' (restart your MCP client to load the new version)';
}

const PACKAGE_NAME = '@dimassetoid/strata-mcp';
const GITHUB_REPO = 'Shironim/strata-mcp';
const BINARY_PREFIX = 'strata';

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/, '');
}

export function parseSemver(v: string): [number, number, number] {
  const clean = normalizeVersion(v).split('-')[0]!.split('+')[0]!;
  const parts = clean.split('.').map((n) => parseInt(n, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0,
  ];
}

export function isNewerVersion(current: string, latest: string): boolean {
  const [cMaj, cMin, cPatch] = parseSemver(current);
  const [lMaj, lMin, lPatch] = parseSemver(latest);
  if (lMaj !== cMaj) return lMaj > cMaj;
  if (lMin !== cMin) return lMin > cMin;
  return lPatch > cPatch;
}

export function detectInstallChannel(
  execPath: string = process.execPath,
  entryPath: string = process.argv[1] ?? ''
): InstallChannel {
  const execBase = path.basename(execPath).toLowerCase();
  const isRuntime =
    execBase === 'bun' ||
    execBase === 'bun.exe' ||
    execBase === 'node' ||
    execBase === 'node.exe';

  if (!isRuntime || entryPath.startsWith('/$bunfs/') || entryPath.startsWith('B:/~BUN/')) {
    return 'standalone';
  }

  const normalizedEntry = entryPath.replace(/\\/g, '/');
  if (execBase.startsWith('bun') || normalizedEntry.includes('/.bun/install/global/')) {
    return 'bun-global';
  }

  return 'npm-global';
}

export function resolveReleaseAssetName(
  binaryPrefix: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const osMap: Partial<Record<NodeJS.Platform, string>> = {
    linux: 'linux',
    darwin: 'darwin',
    win32: 'windows',
  };
  const archMap: Record<string, string> = { x64: 'x64', arm64: 'arm64' };
  const targetOs = osMap[platform];
  const targetArch = archMap[arch];
  if (!targetOs || !targetArch) {
    throw new Error(`Unsupported platform for standalone binary update: ${platform}/${arch}`);
  }
  if (platform === 'win32' && targetArch !== 'x64') {
    throw new Error(`Unsupported Windows architecture: ${arch}`);
  }
  const ext = platform === 'win32' ? '.exe' : '';
  return `${binaryPrefix}-${targetOs}-${targetArch}${ext}`;
}

export function parseChecksumForAsset(checksumsText: string, assetName: string): string | null {
  for (const line of checksumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match && path.basename(match[2]!.trim()) === assetName) {
      return match[1]!.toLowerCase();
    }
  }
  return null;
}

async function fetchLatestNpmVersion(
  pkgName: string,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<string | null> {
  const encoded = pkgName.startsWith('@')
    ? `@${encodeURIComponent(pkgName.slice(1))}`
    : encodeURIComponent(pkgName);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`https://registry.npmjs.org/${encoded}/latest`, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': `${BINARY_PREFIX}-self-update` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === 'string' && data.version.trim()
      ? normalizeVersion(data.version)
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLatestGithubReleaseVersion(
  repo: string,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `${BINARY_PREFIX}-self-update` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { tag_name?: unknown };
    return typeof data.tag_name === 'string' && data.tag_name.trim()
      ? normalizeVersion(data.tag_name)
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleStrataUpdate(
  options: SelfUpdateOptions = {},
  deps: SelfUpdateDeps = {}
): Promise<SelfUpdateResult> {
  const execPath = deps.execPath ?? process.execPath;
  const entryPath = deps.entryPath ?? process.argv[1] ?? '';
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const fetchFn = deps.fetchFn ?? fetch;
  const fsOps = deps.fsOps ?? fs;
  const timeoutMs = deps.timeoutMs ?? 15000;
  const channel = detectInstallChannel(execPath, entryPath);

  const requestedVersion = options.version ? normalizeVersion(options.version) : null;
  if (requestedVersion && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(requestedVersion)) {
    throw new Error(`Invalid target version "${options.version}". Expected semver (e.g. 0.15.0).`);
  }
  const targetVersion =
    requestedVersion ??
    (channel === 'standalone'
      ? await fetchLatestGithubReleaseVersion(GITHUB_REPO, fetchFn, timeoutMs)
      : await fetchLatestNpmVersion(PACKAGE_NAME, fetchFn, timeoutMs));

  if (!targetVersion) {
    throw new Error(`Unable to resolve latest version for ${PACKAGE_NAME} (${channel}).`);
  }

  const updateAvailable = requestedVersion
    ? requestedVersion !== normalizeVersion(STRATA_VERSION)
    : isNewerVersion(STRATA_VERSION, targetVersion);

  if (options.check || !updateAvailable) {
    return {
      package_name: PACKAGE_NAME,
      github_repo: GITHUB_REPO,
      channel,
      current_version: STRATA_VERSION,
      target_version: targetVersion,
      update_available: updateAvailable,
      updated: false,
      message: updateAvailable
        ? `Update available: v${STRATA_VERSION} -> v${targetVersion} (${channel})`
        : `Already up to date (v${STRATA_VERSION})`,
    };
  }

  if (channel === 'standalone') {
    const assetName = resolveReleaseAssetName(BINARY_PREFIX, platform, arch);
    const baseUrl = `https://github.com/${GITHUB_REPO}/releases/download/v${targetVersion}`;

    const fetchWithTimeout = async (url: string): Promise<Response> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetchFn(url, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    };

    const checksumRes = await fetchWithTimeout(`${baseUrl}/checksums.txt`);
    if (!checksumRes.ok) {
      throw new Error(`Failed to fetch checksums.txt for v${targetVersion} (HTTP ${checksumRes.status}).`);
    }
    const expectedHash = parseChecksumForAsset(await checksumRes.text(), assetName);
    if (!expectedHash) {
      throw new Error(`Checksum entry for ${assetName} not found in v${targetVersion} checksums.txt.`);
    }

    const binRes = await fetchWithTimeout(`${baseUrl}/${assetName}`);
    if (!binRes.ok) {
      throw new Error(`Failed to download ${assetName} for v${targetVersion} (HTTP ${binRes.status}).`);
    }
    const bytes = Buffer.from(await binRes.arrayBuffer());
    const actualHash = createHash('sha256').update(bytes).digest('hex').toLowerCase();
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 checksum mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}.`);
    }

    const tmpPath = `${execPath}.tmp-${process.pid}`;
    let movedOldPath: string | null = null;
    try {
      fsOps.writeFileSync(tmpPath, bytes);
      if (platform !== 'win32') {
        fsOps.chmodSync(tmpPath, 0o755);
      } else if (fsOps.existsSync(execPath)) {
        if (typeof fsOps.readdirSync === 'function') {
          const dir = path.dirname(execPath);
          const base = path.basename(execPath);
          try {
            for (const entry of fsOps.readdirSync(dir)) {
              const name = typeof entry === 'string' ? entry : String(entry);
              if (name === `${base}.old` || name.startsWith(`${base}.old-`)) {
                try {
                  fsOps.unlinkSync(path.join(dir, name));
                } catch {
                  // Ignore still-locked backup from a running process.
                }
              }
            }
          } catch {
            // Best-effort cleanup only.
          }
        }
        let oldPath = `${execPath}.old`;
        if (fsOps.existsSync(oldPath)) {
          try {
            fsOps.unlinkSync(oldPath);
          } catch {
            oldPath = `${execPath}.old-${process.pid}`;
          }
        }
        fsOps.renameSync(execPath, oldPath);
        movedOldPath = oldPath;
      }
      fsOps.renameSync(tmpPath, execPath);
    } catch (err) {
      if (movedOldPath && !fsOps.existsSync(execPath) && fsOps.existsSync(movedOldPath)) {
        try {
          fsOps.renameSync(movedOldPath, execPath);
        } catch {
          // Best-effort rollback; preserve original error.
        }
      }
      if (fsOps.existsSync(tmpPath)) {
        try {
          fsOps.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }

    const daemonStopped = await stopDaemonBestEffort(deps.stopDaemonFn);
    return {
      package_name: PACKAGE_NAME,
      github_repo: GITHUB_REPO,
      channel,
      current_version: STRATA_VERSION,
      target_version: targetVersion,
      update_available: true,
      updated: true,
      daemon_restarted: daemonStopped,
      restart_required: true,
      message: `Updated ${BINARY_PREFIX} standalone binary to v${targetVersion}${formatPostUpdateRestartHint(daemonStopped)}`,
    };
  }

  const pmBin = channel === 'bun-global' ? 'bun' : 'npm';
  const pmArgs =
    channel === 'bun-global'
      ? ['add', '-g', `${PACKAGE_NAME}@${targetVersion}`]
      : ['install', '-g', `${PACKAGE_NAME}@${targetVersion}`];

  const cmdTimeoutMs = Math.max(timeoutMs, 60_000);
  const runCmd =
    deps.runCommandFn ??
    ((bin: string, args: string[]) => {
      const res = spawnSync(bin, args, { encoding: 'utf8', timeout: cmdTimeoutMs });
      if (res.error) {
        return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr || res.error.message };
      }
      return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
    });

  const proc = runCmd(pmBin, pmArgs);
  if (proc.status !== 0) {
    throw new Error(
      `Failed to update via '${pmBin} ${pmArgs.join(' ')}': ${proc.stderr || proc.stdout || `exit code ${proc.status}`}`
    );
  }

  const daemonStopped = await stopDaemonBestEffort(deps.stopDaemonFn);
  return {
    package_name: PACKAGE_NAME,
    github_repo: GITHUB_REPO,
    channel,
    current_version: STRATA_VERSION,
    target_version: targetVersion,
    update_available: true,
    updated: true,
    daemon_restarted: daemonStopped,
    restart_required: true,
    message: `Updated ${PACKAGE_NAME} to v${targetVersion} via ${pmBin}${formatPostUpdateRestartHint(daemonStopped)}`,
  };
}
