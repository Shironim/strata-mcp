import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { unlinkOwnedDaemonFiles } from '../../src/daemon/daemon-server';
import { readSlice } from '../../src/engine/v2/source-slice-service';
import { resolvePathWithinWorkspace } from '../../src/engine/v2/source-ref';
import { resolveMonorepoScope } from '../../src/engine/v2/workspace-packages';
import { createMcpServer } from '../../src/mcp';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.STRATA_ALLOWED_ROOT;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('strata-mcp P0 security & daemon regressions', () => {
  test('resolvePathWithinWorkspace and readSlice block symlink escapes outside workspace root', async () => {
    const outsideDir = createTempDir('strata-outside-');
    const workspaceDir = createTempDir('strata-ws-');
    const secretFile = join(outsideDir, 'secret.txt');
    writeFileSync(secretFile, 'SECRET_TOKEN=12345\n');
    const linkPath = join(workspaceDir, 'leak.ts');
    symlinkSync(secretFile, linkPath);

    expect(() => resolvePathWithinWorkspace(workspaceDir, 'leak.ts')).toThrow(/outside workspace root/);
    await expect(readSlice({ workspaceRoot: workspaceDir, path: 'leak.ts', lines: [1, 1] })).rejects.toThrow(/outside workspace root/);
  });

  test('enforces STRATA_ALLOWED_ROOT across resources, prompts, tools, and monorepo scope without options.allowedRoot', async () => {
    const monorepo = createTempDir('strata-mono-');
    const webApp = join(monorepo, 'apps/web');
    const otherApp = join(monorepo, 'apps/admin');
    mkdirSync(join(webApp, 'src'), { recursive: true });
    mkdirSync(join(otherApp, 'src'), { recursive: true });
    writeFileSync(join(monorepo, 'package.json'), JSON.stringify({ name: 'mono', workspaces: ['apps/*'] }));
    writeFileSync(join(webApp, 'package.json'), JSON.stringify({ name: 'web' }));
    writeFileSync(join(otherApp, 'package.json'), JSON.stringify({ name: 'admin' }));
    writeFileSync(join(webApp, 'src/index.ts'), 'export const web = 1;\n');
    writeFileSync(join(otherApp, 'src/secret.ts'), 'export const secret = 2;\n');

    process.env.STRATA_ALLOWED_ROOT = webApp;
    expect(resolveMonorepoScope(webApp).workspaceRoot).toBe(webApp);

    const server = createMcpServer({ clientCwd: webApp });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'strata-p0-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await expect(
        client.readResource({ uri: `strata://project/overview?workspace=${encodeURIComponent(otherApp)}` }),
      ).rejects.toThrow(/PATH_TRAVERSAL_DENIED/);

      await expect(
        client.getPrompt({ name: 'trace-bug', arguments: { target: 'x', workspace_path: otherApp } }),
      ).rejects.toThrow(/PATH_TRAVERSAL_DENIED/);

      const badSlice = await client.callTool({
        name: 'read_slice',
        arguments: { root: webApp, path: '../admin/src/secret.ts', lines: [1, 1] },
      });
      expect(badSlice.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('unlinkOwnedDaemonFiles refuses to delete replacement daemon socket or PID file', () => {
    const dir = createTempDir('strata-daemon-own-');
    const sockPath = join(dir, 'daemon.sock');
    const pidPath = join(dir, 'daemon.pid');
    writeFileSync(sockPath, 'new-daemon-sock');
    writeFileSync(pidPath, JSON.stringify({ pid: 999999 }));

    unlinkOwnedDaemonFiles({ sockPath, pidPath }, true, 111111);
    expect(existsSync(sockPath)).toBe(true);
    expect(existsSync(pidPath)).toBe(true);

    // Even with skipSock=false (normal shutdown), must not delete socket owned by replacement PID
    unlinkOwnedDaemonFiles({ sockPath, pidPath }, false, 111111);
    expect(existsSync(sockPath)).toBe(true);
    expect(existsSync(pidPath)).toBe(true);

    writeFileSync(pidPath, JSON.stringify({ pid: 111111 }));
    unlinkOwnedDaemonFiles({ sockPath, pidPath }, false, 111111);
    expect(existsSync(sockPath)).toBe(false);
    expect(existsSync(pidPath)).toBe(false);
  });
});
