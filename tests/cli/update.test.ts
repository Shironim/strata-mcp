import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  detectInstallChannel,
  handleStrataUpdate,
  parseChecksumForAsset,
  resolveReleaseAssetName,
} from '../../src/cli/commands/update';

describe('strata self-update', () => {
  it('detects standalone, bun-global, and npm-global channels', () => {
    expect(detectInstallChannel('/home/user/.local/bin/strata', '/$bunfs/root/strata')).toBe('standalone');
    expect(detectInstallChannel('/usr/local/bin/bun', '/home/user/.bun/install/global/node_modules/@dimassetoid/strata-mcp/dist/cli.js')).toBe('bun-global');
    expect(detectInstallChannel('/usr/bin/node', '/usr/lib/node_modules/@dimassetoid/strata-mcp/dist/cli.js')).toBe('npm-global');
  });

  it('resolves release asset names and parses checksums', () => {
    expect(resolveReleaseAssetName('strata', 'darwin', 'arm64')).toBe('strata-darwin-arm64');
    const sum = 'c'.repeat(64);
    expect(parseChecksumForAsset(`${sum}  strata-darwin-arm64\n`, 'strata-darwin-arm64')).toBe(sum);
  });

  it('checks npm registry without mutating when --check is set', async () => {
    const mockFetch = (async () =>
      new Response(JSON.stringify({ version: '9.9.9' }), { status: 200 })) as typeof fetch;

    const res = await handleStrataUpdate(
      { check: true },
      {
        execPath: '/usr/bin/node',
        entryPath: '/usr/lib/node_modules/@dimassetoid/strata-mcp/dist/cli.js',
        fetchFn: mockFetch,
      }
    );

    expect(res.update_available).toBe(true);
    expect(res.updated).toBe(false);
    expect(res.target_version).toBe('9.9.9');
  });

  it('performs verified standalone binary replacement', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-update-test-'));
    const binPath = path.join(tmpDir, 'strata');
    fs.writeFileSync(binPath, 'old-strata');

    const newBytes = Buffer.from('new-strata-v9.9.9');
    const hash = createHash('sha256').update(newBytes).digest('hex');
    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith('/checksums.txt')) return new Response(`${hash}  strata-linux-x64\n`, { status: 200 });
      if (u.endsWith('/strata-linux-x64')) return new Response(newBytes, { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const res = await handleStrataUpdate(
      { version: '9.9.9' },
      {
        execPath: binPath,
        entryPath: '/$bunfs/root/strata',
        platform: 'linux',
        arch: 'x64',
        fetchFn: mockFetch,
      }
    );

    expect(res.updated).toBe(true);
    expect(fs.readFileSync(binPath, 'utf8')).toBe('new-strata-v9.9.9');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stops daemon only when updated === true and ignores daemon-stop errors', async () => {
    let stopCalls = 0;
    const mockFetch = (async () =>
      new Response(JSON.stringify({ version: '9.9.9' }), { status: 200 })) as typeof fetch;

    const checkRes = await handleStrataUpdate(
      { check: true },
      {
        execPath: '/usr/bin/node',
        entryPath: '/usr/lib/node_modules/@dimassetoid/strata-mcp/dist/cli.js',
        fetchFn: mockFetch,
        stopDaemonFn: () => {
          stopCalls++;
          return { stopped: true, pid: 1234 };
        },
      }
    );
    expect(checkRes.updated).toBe(false);
    expect(stopCalls).toBe(0);

    const updatedRes = await handleStrataUpdate(
      { version: '9.9.9' },
      {
        execPath: '/usr/local/bin/bun',
        entryPath: '/home/user/.bun/install/global/node_modules/@dimassetoid/strata-mcp/dist/cli.js',
        runCommandFn: () => ({ status: 0 }),
        stopDaemonFn: () => {
          stopCalls++;
          return { stopped: true, pid: 1234 };
        },
      }
    );
    expect(updatedRes.updated).toBe(true);
    expect(updatedRes.daemon_restarted).toBe(true);
    expect(updatedRes.restart_required).toBe(true);
    expect(updatedRes.message).toContain('stopped running daemon');
    expect(stopCalls).toBe(1);

    const failingStopRes = await handleStrataUpdate(
      { version: '9.9.9' },
      {
        execPath: '/usr/local/bin/bun',
        entryPath: '/home/user/.bun/install/global/node_modules/@dimassetoid/strata-mcp/dist/cli.js',
        runCommandFn: () => ({ status: 0 }),
        stopDaemonFn: () => {
          stopCalls++;
          throw new Error('daemon socket unavailable');
        },
      }
    );
    expect(failingStopRes.updated).toBe(true);
    expect(failingStopRes.daemon_restarted).toBe(false);
    expect(failingStopRes.restart_required).toBe(true);
    expect(failingStopRes.message).toContain('restart your MCP client');
    expect(stopCalls).toBe(2);
  });

  it('rolls back win32 backup binary if second rename fails and passes AbortSignal to fetch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata-update-rollback-'));
    const binPath = path.join(tmpDir, 'strata.exe');
    fs.writeFileSync(binPath, 'original-win-strata');

    const newBytes = Buffer.from('new-win-strata');
    const hash = createHash('sha256').update(newBytes).digest('hex');
    const seenSignals: boolean[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenSignals.push(Boolean(init?.signal));
      const u = String(url);
      if (u.endsWith('/checksums.txt')) return new Response(`${hash}  strata-windows-x64.exe\n`, { status: 200 });
      if (u.endsWith('/strata-windows-x64.exe')) return new Response(newBytes, { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    let renameCount = 0;
    const customFs: typeof fs = {
      ...fs,
      renameSync(oldPath: fs.PathLike, newPath: fs.PathLike) {
        renameCount++;
        if (renameCount === 2) throw new Error('EACCES simulated');
        return fs.renameSync(oldPath, newPath);
      },
    };

    await expect(
      handleStrataUpdate(
        { version: '9.9.9' },
        {
          execPath: binPath,
          entryPath: '/$bunfs/root/strata.exe',
          platform: 'win32',
          arch: 'x64',
          fetchFn: mockFetch,
          fsOps: customFs,
        }
      )
    ).rejects.toThrow('EACCES simulated');

    expect(seenSignals).toEqual([true, true]);
    expect(fs.readFileSync(binPath, 'utf8')).toBe('original-win-strata');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
