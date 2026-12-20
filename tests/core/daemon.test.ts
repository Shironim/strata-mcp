import { afterEach, describe, expect, it } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cliEntry = resolve(import.meta.dir, '../../src/cli.ts');
const tempDirs: string[] = [];
const spawnedDaemonPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSampleRepo(root: string, fnName: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: fnName, version: '1.0.0' }));
  writeFileSync(join(root, 'src', 'index.ts'), `export function ${fnName}() { return 1; }\n`);
}

class StdioStrataClient {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = '';
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;

  constructor(cwd: string, env: Record<string, string | undefined>) {
    this.proc = spawn(process.execPath, [cliEntry, 'serve'], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      while (true) {
        const nl = this.buffer.indexOf('\n');
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number };
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            entry.resolve(msg);
          }
        }
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 10000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`Request ${method} (id=${id}) timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolvePromise(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async close(): Promise<number | null> {
    return await new Promise((resolveClose) => {
      const timer = setTimeout(() => {
        this.proc.kill('SIGKILL');
        resolveClose(this.proc.exitCode);
      }, 4000);
      this.proc.once('exit', (code) => {
        clearTimeout(timer);
        resolveClose(code);
      });
      this.proc.stdin.end();
    });
  }
}

async function waitForCondition(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('Condition timed out');
}

afterEach(() => {
  for (const pid of spawnedDaemonPids) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  spawnedDaemonPids.clear();
  for (const dir of tempDirs.splice(0)) {
    try {
      const pidFile = join(dir, 'daemon.pid');
      if (existsSync(pidFile)) {
        const meta = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid?: number };
        if (typeof meta.pid === 'number') {
          try { process.kill(meta.pid, 'SIGKILL'); } catch {}
        }
      }
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('strata-mcp shared daemon multiplexer', () => {
  it('handles thundering herd (6 concurrent clients -> 1 daemonPid) and 0600 socket permissions', async () => {
    const daemonDir = makeTempDir('strata-daemon-herd-');
    const env = {
      STRATA_DAEMON_DIR: daemonDir,
      STRATA_DAEMON_IDLE_MS: '4000',
    };

    const clients = Array.from({ length: 6 }, () => new StdioStrataClient(daemonDir, env));
    try {
      const res = await Promise.all(
        clients.map((c) =>
          c.request('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'herd', version: '1.0' },
          })
        )
      );
      for (const r of res) {
        expect(r.result?.serverInfo?.name).toBe('strata');
      }

      const pidMeta = JSON.parse(readFileSync(join(daemonDir, 'daemon.pid'), 'utf8')) as { pid: number };
      spawnedDaemonPids.add(pidMeta.pid);
      expect(typeof pidMeta.pid).toBe('number');
      expect(statSync(join(daemonDir, 'daemon.sock')).mode & 0o777).toBe(0o600);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  });

  it('isolates roots per connection and writes separate per-project .strata DBs', async () => {
    const daemonDir = makeTempDir('strata-daemon-iso-');
    const repoA = makeTempDir('strata-repo-a-');
    const repoB = makeTempDir('strata-repo-b-');
    createSampleRepo(repoA, 'alphaStrata');
    createSampleRepo(repoB, 'betaStrata');

    const clientA = new StdioStrataClient(repoA, {
      STRATA_DAEMON_DIR: daemonDir,
      STRATA_DAEMON_IDLE_MS: '5000',
      STRATA_ALLOWED_ROOT: repoA,
    });
    const clientB = new StdioStrataClient(repoB, {
      STRATA_DAEMON_DIR: daemonDir,
      STRATA_DAEMON_IDLE_MS: '5000',
      STRATA_ALLOWED_ROOT: repoB,
    });

    try {
      await clientA.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'A', version: '1' } });
      await clientB.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'B', version: '1' } });
      const pidMeta = JSON.parse(readFileSync(join(daemonDir, 'daemon.pid'), 'utf8')) as { pid: number };
      spawnedDaemonPids.add(pidMeta.pid);

      const okA = await clientA.request('tools/call', {
        name: 'map_workspace',
        arguments: { workspace_path: repoA },
      });
      expect(okA.result?.isError).toBeFalsy();
      expect(existsSync(join(repoA, '.strata'))).toBe(true);

      const okB = await clientB.request('tools/call', {
        name: 'map_workspace',
        arguments: { workspace_path: repoB },
      });
      expect(okB.result?.isError).toBeFalsy();
      expect(existsSync(join(repoB, '.strata'))).toBe(true);

      const denied = await clientA.request('tools/call', {
        name: 'map_workspace',
        arguments: { workspace_path: repoB },
      });
      expect(denied.result?.isError).toBe(true);
      expect(JSON.stringify(denied.result)).toContain('PATH_TRAVERSAL_DENIED');
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  it('replaces stale daemon on version mismatch and auto-respawns on SIGKILL', async () => {
    const daemonDir = makeTempDir('strata-daemon-life-');

    const c1 = new StdioStrataClient(daemonDir, {
      STRATA_DAEMON_DIR: daemonDir,
      STRATA_DAEMON_IDLE_MS: '5000',
      STRATA_DAEMON_BUILD_HASH: 'strata-v1',
    });
    await c1.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'v1', version: '1' } });
    const pid1 = (JSON.parse(readFileSync(join(daemonDir, 'daemon.pid'), 'utf8')) as { pid: number }).pid;
    spawnedDaemonPids.add(pid1);
    await c1.close();

    const c2 = new StdioStrataClient(daemonDir, {
      STRATA_DAEMON_DIR: daemonDir,
      STRATA_DAEMON_IDLE_MS: '5000',
      STRATA_DAEMON_BUILD_HASH: 'strata-v2',
    });
    const init2 = await c2.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'v2', version: '1' } });
    c2.notify('notifications/initialized');
    expect(init2.result?.serverInfo?.name).toBe('strata');
    const pid2Meta = JSON.parse(readFileSync(join(daemonDir, 'daemon.pid'), 'utf8')) as { pid: number; buildHash: string };
    spawnedDaemonPids.add(pid2Meta.pid);
    expect(pid2Meta.pid).not.toBe(pid1);
    expect(pid2Meta.buildHash).toBe('strata-v2');

    // Verify a v3 client replaces a draining v2 daemon with an active session immediately (no 6.5s drain stall).
    const t0 = performance.now();
    const c3 = new StdioStrataClient(daemonDir, {
      STRATA_DAEMON_DIR: daemonDir,
      STRATA_DAEMON_IDLE_MS: '5000',
      STRATA_DAEMON_BUILD_HASH: 'strata-v3',
    });
    const init3 = await c3.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'v3', version: '1' } });
    const replaceMs = performance.now() - t0;
    c3.notify('notifications/initialized');
    expect(init3.result?.serverInfo?.name).toBe('strata');
    expect(replaceMs).toBeLessThan(3000);
    const pid3Meta = JSON.parse(readFileSync(join(daemonDir, 'daemon.pid'), 'utf8')) as { pid: number; buildHash: string };
    spawnedDaemonPids.add(pid3Meta.pid);
    expect(pid3Meta.pid).not.toBe(pid2Meta.pid);
    expect(pid3Meta.buildHash).toBe('strata-v3');
    await c2.close();

    process.kill(pid3Meta.pid, 'SIGKILL');
    await waitForCondition(() => {
      try { process.kill(pid3Meta.pid, 0); return false; } catch { return true; }
    });

    const listRes = await c3.request('tools/list', {});
    expect(Array.isArray(listRes.result?.tools)).toBe(true);
    const pid4 = (JSON.parse(readFileSync(join(daemonDir, 'daemon.pid'), 'utf8')) as { pid: number }).pid;
    spawnedDaemonPids.add(pid4);
    expect(pid4).not.toBe(pid3Meta.pid);
    await c3.close();
  }, 15_000);

  it('shuts down cleanly after idle timeout when all clients disconnect', async () => {
    const daemonDir = makeTempDir('strata-daemon-idle-');
    const c = new StdioStrataClient(daemonDir, {
      STRATA_DAEMON_DIR: daemonDir,
      STRATA_DAEMON_IDLE_MS: '250',
    });
    await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'idle', version: '1' } });
    const pid = (JSON.parse(readFileSync(join(daemonDir, 'daemon.pid'), 'utf8')) as { pid: number }).pid;
    spawnedDaemonPids.add(pid);
    expect(await c.close()).toBe(0);

    await waitForCondition(() => !existsSync(join(daemonDir, 'daemon.pid')), 4000);
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  });
});
