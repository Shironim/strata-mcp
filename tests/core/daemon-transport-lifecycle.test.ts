import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { readHandshakeLine } from '../../src/daemon/daemon-server';
import { SocketServerTransport } from '../../src/daemon/socket-transport';

const cleanupDirs: string[] = [];
const cleanupServers: Server[] = [];
const cleanupSockets: Socket[] = [];
const cleanupChildren: ChildProcessWithoutNullStreams[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

class MockBackpressureSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  writeCalls = 0;
  returnOnWrite = true;
  written: string[] = [];

  write(chunk: string): boolean {
    this.writeCalls += 1;
    this.written.push(chunk);
    return this.returnOnWrite;
  }

  end(): void {
    this.destroyed = true;
    this.writable = false;
    this.emit('close');
  }
}

async function listenUnixServer(onConn: (socket: Socket) => void): Promise<{ server: Server; sockPath: string; dir: string }> {
  const dir = makeTempDir('strata-p1-sock-');
  const sockPath = join(dir, 'daemon.sock');
  const server = createServer(onConn);
  cleanupServers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(sockPath, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  return { server, sockPath, dir };
}

function spawnProxyProcess(daemonDir: string): {
  proc: ChildProcessWithoutNullStreams;
  lines: () => Record<string, unknown>[];
  waitForLine: (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  waitForExit: (timeoutMs?: number) => Promise<number | null>;
} {
  const proxyModulePath = resolve(import.meta.dir, '../../src/daemon/daemon-proxy.ts');
  const script = `import { runStrataDaemonProxy } from ${JSON.stringify(proxyModulePath)}; await runStrataDaemonProxy({ fallbackServe: async () => { process.exit(99); } });`;
  const proc = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, STRATA_DAEMON_DIR: daemonDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  cleanupChildren.push(proc);

  const parsedLines: Record<string, unknown>[] = [];
  const waiters: Array<{ predicate: (msg: Record<string, unknown>) => boolean; resolve: (msg: Record<string, unknown>) => void }> = [];
  const decoder = new StringDecoder('utf8');
  let buf = '';

  proc.stdout.on('data', (chunk: Buffer) => {
    buf += decoder.write(chunk);
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const raw = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw) as Record<string, unknown>;
      parsedLines.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.predicate(msg)) {
          const w = waiters.splice(i, 1)[0]!;
          w.resolve(msg);
        }
      }
    }
  });

  const waitForLine = (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 4000) => {
    const existing = parsedLines.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<Record<string, unknown>>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        rejectWait(new Error(`Timed out waiting for proxy stdout line. Received: ${JSON.stringify(parsedLines)}`));
      }, timeoutMs);
      const entry = {
        predicate,
        resolve: (msg: Record<string, unknown>) => {
          clearTimeout(timer);
          resolveWait(msg);
        },
      };
      waiters.push(entry);
    });
  };

  const waitForExit = (timeoutMs = 4000) => {
    if (proc.exitCode !== null) return Promise.resolve(proc.exitCode);
    return new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('Timed out waiting for proxy exit')), timeoutMs);
      proc.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
  };

  return { proc, lines: () => parsedLines, waitForLine, waitForExit };
}

function attachLineReader(socket: Socket, initial: Buffer = Buffer.alloc(0)): {
  nextLine: (timeoutMs?: number) => Promise<Record<string, unknown>>;
} {
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  const decoder = new StringDecoder('utf8');
  let buf = initial.length > 0 ? decoder.write(initial) : '';

  const pushLines = () => {
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const raw = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw) as Record<string, unknown>;
      const w = waiters.shift();
      if (w) w(msg);
      else queue.push(msg);
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buf += decoder.write(chunk);
    pushLines();
  });
  pushLines();

  return {
    nextLine: (timeoutMs = 4000) => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise<Record<string, unknown>>((resolveLine, rejectLine) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onLine);
          if (idx !== -1) waiters.splice(idx, 1);
          rejectLine(new Error('Timed out waiting for daemon socket line'));
        }, timeoutMs);
        const onLine = (msg: Record<string, unknown>) => {
          clearTimeout(timer);
          resolveLine(msg);
        };
        waiters.push(onLine);
      });
    },
  };
}

afterEach(async () => {
  while (cleanupChildren.length > 0) {
    const child = cleanupChildren.pop()!;
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise<void>((r) => child.once('exit', () => r()));
    }
  }
  while (cleanupSockets.length > 0) {
    const sock = cleanupSockets.pop()!;
    if (!sock.destroyed) sock.destroy();
  }
  while (cleanupServers.length > 0) {
    const srv = cleanupServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe('strata-mcp P1 daemon & transport regressions', () => {
  test('SocketServerTransport decodes split multi-byte UTF-8 across 1-byte chunks and initialBuffer without U+FFFD', async () => {
    const mockSock = new MockBackpressureSocket();
    const initialMsg: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { text: '€100 🚀 日本語' },
    };
    const secondMsg: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { text: 'αβγ € 🚀 東京' },
    };

    const fullPayload = Buffer.from(`${JSON.stringify(initialMsg)}\n${JSON.stringify(secondMsg)}\n`, 'utf8');
    const splitPoint = fullPayload.indexOf(Buffer.from('€', 'utf8')) + 1;
    const initialBuf = fullPayload.subarray(0, splitPoint);
    const restBuf = fullPayload.subarray(splitPoint);

    const transport = new SocketServerTransport(mockSock as unknown as Socket, initialBuf);
    const received: JSONRPCMessage[] = [];
    const errors: Error[] = [];
    transport.onmessage = (msg) => received.push(msg);
    transport.onerror = (err) => errors.push(err);
    await transport.start();

    for (let i = 0; i < restBuf.length; i++) {
      mockSock.emit('data', restBuf.subarray(i, i + 1));
    }

    expect(errors).toEqual([]);
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual(initialMsg);
    expect(received[1]).toEqual(secondMsg);
    expect(JSON.stringify(received)).not.toContain('\uFFFD');
    await transport.close();
  });

  test('readHandshakeLine preserves split UTF-8 across handshake \\n boundary into SocketServerTransport and enforces 65536-byte limit', async () => {
    let serverHandshakePromise: Promise<{ rawLine: string; leftover: Buffer }> | undefined;
    let serverSocketRef: Socket | undefined;
    const { sockPath } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      serverSocketRef = sock;
      serverHandshakePromise = readHandshakeLine(sock, 3000);
    });

    const client = createConnection(sockPath);
    cleanupSockets.push(client);
    await new Promise<void>((r) => client.once('connect', () => r()));

    const handshakeObj = { type: 'hello', protocol: 1, clientCwd: '/tmp/€-🚀-日本語' };
    const postMsg: JSONRPCMessage = { jsonrpc: '2.0', id: 42, method: 'ping', params: { label: '€-after-nl-🚀' } };

    const handshakeBytes = Buffer.from(`${JSON.stringify(handshakeObj)}\n`, 'utf8');
    const postBytes = Buffer.from(`${JSON.stringify(postMsg)}\n`, 'utf8');
    const handshakeEuroIdx = handshakeBytes.indexOf(Buffer.from('€', 'utf8'));
    const postEuroIdx = postBytes.indexOf(Buffer.from('€', 'utf8'));

    client.write(handshakeBytes.subarray(0, handshakeEuroIdx + 1));
    await new Promise((r) => setTimeout(r, 10));
    client.write(Buffer.concat([handshakeBytes.subarray(handshakeEuroIdx + 1), postBytes.subarray(0, postEuroIdx + 1)]));

    const { rawLine, leftover } = await serverHandshakePromise!;
    expect(JSON.parse(rawLine)).toEqual(handshakeObj);
    expect(Buffer.isBuffer(leftover)).toBe(true);

    const transport = new SocketServerTransport(serverSocketRef!, leftover);
    const received: JSONRPCMessage[] = [];
    const receivedDone = new Promise<void>((r) => {
      transport.onmessage = (msg) => {
        received.push(msg);
        r();
      };
    });
    await transport.start();
    client.write(postBytes.subarray(postEuroIdx + 1));
    await receivedDone;

    expect(received).toEqual([postMsg]);
    expect(JSON.stringify(received)).not.toContain('\uFFFD');
    await transport.close();

    let oversizedPromise: Promise<{ rawLine: string; leftover: Buffer }> | undefined;
    let serverReadyResolve!: () => void;
    const serverReady = new Promise<void>((r) => {
      serverReadyResolve = r;
    });
    const { sockPath: sockPath2 } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      oversizedPromise = readHandshakeLine(sock, 3000);
      serverReadyResolve();
    });
    const client2 = createConnection(sockPath2);
    cleanupSockets.push(client2);
    await Promise.all([
      new Promise<void>((r) => client2.once('connect', () => r())),
      serverReady,
    ]);
    client2.write(Buffer.alloc(65_537, 0x61));
    await expect(oversizedPromise!).rejects.toThrow('Handshake frame too large');
  });

  test('SocketServerTransport.send() cleans up drain/error/close listeners under backpressure and resolves on close', async () => {
    const mockSock = new MockBackpressureSocket();
    mockSock.returnOnWrite = false;
    const transport = new SocketServerTransport(mockSock as unknown as Socket);
    await transport.start();

    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(`${w.name}:${w.message}`);
    process.on('warning', onWarning);

    const baseErrorCount = mockSock.listenerCount('error');
    const baseCloseCount = mockSock.listenerCount('close');

    try {
      for (let i = 0; i < 20; i++) {
        const sendPromise = transport.send({ jsonrpc: '2.0', id: i, result: { ok: true } });
        expect(mockSock.listenerCount('drain')).toBe(1);
        expect(mockSock.listenerCount('error')).toBe(baseErrorCount + 1);
        expect(mockSock.listenerCount('close')).toBe(baseCloseCount + 1);
        queueMicrotask(() => mockSock.emit('drain'));
        await sendPromise;
        expect(mockSock.listenerCount('drain')).toBe(0);
        expect(mockSock.listenerCount('error')).toBe(baseErrorCount);
        expect(mockSock.listenerCount('close')).toBe(baseCloseCount);
      }
      expect(warnings.filter((w) => w.includes('MaxListenersExceededWarning'))).toEqual([]);

      const hungSend = transport.send({ jsonrpc: '2.0', id: 99, result: { ok: true } });
      queueMicrotask(() => {
        mockSock.destroyed = true;
        mockSock.writable = false;
        mockSock.emit('close');
      });
      await hungSend;
      expect(mockSock.listenerCount('drain')).toBe(0);
      expect(mockSock.listenerCount('error')).toBe(0);
      expect(mockSock.listenerCount('close')).toBe(0);

      const errSock = new MockBackpressureSocket();
      errSock.returnOnWrite = false;
      const errTransport = new SocketServerTransport(errSock as unknown as Socket);
      await errTransport.start();
      const errBaseError = errSock.listenerCount('error');
      const errBaseClose = errSock.listenerCount('close');
      const errSend = errTransport.send({ jsonrpc: '2.0', id: 100, result: { ok: true } });
      queueMicrotask(() => errSock.emit('error', new Error('EPIPE')));
      await expect(errSend).rejects.toThrow('EPIPE');
      expect(errSock.listenerCount('drain')).toBe(0);
      expect(errSock.listenerCount('error')).toBe(errBaseError);
      expect(errSock.listenerCount('close')).toBe(errBaseClose);
      await errTransport.close();
    } finally {
      process.off('warning', onWarning);
    }
  });

  test('daemon proxy distinguishes server requests from responses across inFlight and replayInitId, and preserves split UTF-8 across hello_ack \\n', async () => {
    let connCount = 0;
    const { dir } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      const idx = ++connCount;

      void (async () => {
        const { rawLine, leftover } = await readHandshakeLine(sock, 3000);
        const hello = JSON.parse(rawLine) as { version: string; buildHash: string };
        const ack = JSON.stringify({
          type: 'hello_ack',
          daemonPid: process.pid,
          version: hello.version,
          buildHash: hello.buildHash,
        });
        const reader = attachLineReader(sock, leftover);

        if (idx === 1) {
          const notif = `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { label: '€-boundary' } })}\n`;
          const notifBuf = Buffer.from(notif, 'utf8');
          const euroIdx = notifBuf.indexOf(Buffer.from('€', 'utf8'));
          sock.write(Buffer.concat([Buffer.from(`${ack}\n`, 'utf8'), notifBuf.subarray(0, euroIdx + 1)]));
          await new Promise((r) => setTimeout(r, 15));
          sock.write(notifBuf.subarray(euroIdx + 1));

          const initReq = await reader.nextLine();
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: initReq.id, result: { ok: 'init-1' } })}\n`);
          await reader.nextLine(); // notifications/initialized

          // Client sends non-idempotent request id: 7
          const callReq = await reader.nextLine();
          expect(callReq.id).toBe(7);

          // Server sends server-to-client request sharing id: 7 -> must NOT delete inFlight[7]
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'roots/list', params: {} })}\n`);
          await new Promise((r) => setTimeout(r, 30));
          sock.destroy();
          return;
        }

        if (idx === 2) {
          sock.write(`${ack}\n`);
          const replayedInit = await reader.nextLine();
          expect(replayedInit.method).toBe('initialize');
          expect(replayedInit.id).toBe(1);
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { swallowed: true } })}\n`);
          await reader.nextLine(); // notifications/initialized

          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'roots/list', params: { seq: 2 } })}\n`);
          await new Promise((r) => setTimeout(r, 20));
          const pingReq = await reader.nextLine();
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: pingReq.id, result: { pong: true } })}\n`);
        }
      })();
    });

    const proxy = spawnProxyProcess(dir);

    const notifMsg = await proxy.waitForLine((m) => m.method === 'notifications/progress');
    expect((notifMsg.params as { label: string }).label).toBe('€-boundary');

    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const initResp = await proxy.waitForLine((m) => m.id === 1 && 'result' in m);
    expect((initResp.result as { ok: string }).ok).toBe('init-1');

    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    proxy.proc.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'non_idempotent_tool', arguments: {} } })}\n`
    );

    const srvReq7 = await proxy.waitForLine((m) => m.id === 7 && m.method === 'roots/list');
    expect(srvReq7.method).toBe('roots/list');

    const errResp7 = await proxy.waitForLine((m) => m.id === 7 && 'error' in m);
    expect((errResp7.error as { code: number }).code).toBe(-32000);

    const srvReq1 = await proxy.waitForLine((m) => m.id === 1 && m.method === 'roots/list');
    expect((srvReq1.params as { seq: number }).seq).toBe(2);

    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    await proxy.waitForLine((m) => m.id === 2 && 'result' in m);

    const swallowed = proxy.lines().filter((m) => m.id === 1 && 'result' in m && (m.result as { swallowed?: boolean }).swallowed);
    expect(swallowed).toEqual([]);
  });

  test('daemon proxy pauses/queues stdin during reconnect, replays in-flight initialize to client, and emits -32000 for queued requests if reconnect fails', async () => {
    let connCount = 0;
    const receivedOnConn2: Record<string, unknown>[] = [];
    const { dir } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      const idx = ++connCount;

      void (async () => {
        const { rawLine, leftover } = await readHandshakeLine(sock, 3000);
        const hello = JSON.parse(rawLine) as { version: string; buildHash: string };
        const ack = JSON.stringify({
          type: 'hello_ack',
          daemonPid: process.pid,
          version: hello.version,
          buildHash: hello.buildHash,
        });
        const reader = attachLineReader(sock, leftover);

        if (idx === 1) {
          sock.write(`${ack}\n`);
          const initReq = await reader.nextLine();
          expect(initReq.id).toBe(1);
          sock.destroy();
          return;
        }

        if (idx === 2) {
          await new Promise((r) => setTimeout(r, 120));
          sock.write(`${ack}\n`);
          const m1 = await reader.nextLine();
          const m2 = await reader.nextLine();
          const m3 = await reader.nextLine();
          receivedOnConn2.push(m1, m2, m3);
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: m1.id, result: { ok: 'replayed-init' } })}\n`);
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: m3.id, result: { tools: ['a'] } })}\n`);
        }
      })();
    });

    const proxy = spawnProxyProcess(dir);

    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 40));

    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);

    const initResp = await proxy.waitForLine((m) => m.id === 1);
    expect('error' in initResp).toBe(false);
    expect((initResp.result as { ok: string }).ok).toBe('replayed-init');

    const toolsResp = await proxy.waitForLine((m) => m.id === 2);
    expect((toolsResp.result as { tools: string[] }).tools).toEqual(['a']);
    expect(receivedOnConn2.map((m) => m.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ]);

    let failConnCount = 0;
    const { dir: failDir } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      const idx = ++failConnCount;
      void (async () => {
        const { rawLine, leftover } = await readHandshakeLine(sock, 3000);
        const hello = JSON.parse(rawLine) as { version: string; buildHash: string };
        const reader = attachLineReader(sock, leftover);
        if (idx === 1) {
          sock.write(
            `${JSON.stringify({ type: 'hello_ack', daemonPid: process.pid, version: hello.version, buildHash: hello.buildHash })}\n`
          );
          await reader.nextLine();
          sock.destroy();
          return;
        }
        await new Promise((r) => setTimeout(r, 40));
        sock.end(
          `${JSON.stringify({ type: 'hello_mismatch', daemonPid: process.pid, version: '0.0.0', buildHash: 'bad' })}\n`
        );
      })();
    });

    const proxyModulePath = resolve(import.meta.dir, '../../src/daemon/daemon-proxy.ts');
    const failScript = [
      `import { runStrataDaemonProxy } from ${JSON.stringify(proxyModulePath)};`,
      `const origPause = process.stdin.pause.bind(process.stdin);`,
      `process.stdin.pause = () => {`,
      `  const res = origPause();`,
      `  process.stdin.emit('data', ${JSON.stringify(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' })}\n`
      )});`,
      `  return res;`,
      `};`,
      `await runStrataDaemonProxy({ fallbackServe: async () => { process.exit(99); } });`,
    ].join(' ');
    const failProc = spawn(process.execPath, ['-e', failScript], {
      env: { ...process.env, STRATA_DAEMON_DIR: failDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanupChildren.push(failProc);
    const failLines: Record<string, unknown>[] = [];
    const failDecoder = new StringDecoder('utf8');
    let failBuf = '';
    failProc.stdout.on('data', (chunk: Buffer) => {
      failBuf += failDecoder.write(chunk);
      while (true) {
        const nl = failBuf.indexOf('\n');
        if (nl === -1) break;
        const raw = failBuf.slice(0, nl).replace(/\r$/, '');
        failBuf = failBuf.slice(nl + 1);
        if (raw.trim()) failLines.push(JSON.parse(raw) as Record<string, unknown>);
      }
    });
    failProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' })}\n`);
    const failExitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('Timed out waiting for failProxy exit')), 9000);
      failProc.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    expect(failExitCode).toBe(1);
    const err10 = failLines.find((m) => m.id === 10 && 'error' in m);
    const err11 = failLines.find((m) => m.id === 11 && 'error' in m);
    expect((err10?.error as { code: number } | undefined)?.code).toBe(-32000);
    expect((err11?.error as { code: number } | undefined)?.code).toBe(-32000);
    expect(failLines.every((m) => m.id === 10 || m.id === 11)).toBe(true);
  }, 15_000);

  test('daemon proxy preserves client-visible initialize response across double-disconnect and emits -32000 if final reconnect fails', async () => {
    let connCount = 0;
    const { dir } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      const idx = ++connCount;

      void (async () => {
        const { rawLine, leftover } = await readHandshakeLine(sock, 3000);
        const hello = JSON.parse(rawLine) as { version: string; buildHash: string };
        const ack = JSON.stringify({
          type: 'hello_ack',
          daemonPid: process.pid,
          version: hello.version,
          buildHash: hello.buildHash,
        });
        const reader = attachLineReader(sock, leftover);
        sock.write(`${ack}\n`);

        if (idx === 1 || idx === 2) {
          const initReq = await reader.nextLine();
          expect(initReq.method).toBe('initialize');
          expect(initReq.id).toBe(1);
          sock.destroy();
          return;
        }

        if (idx === 3) {
          const initReq = await reader.nextLine();
          expect(initReq.method).toBe('initialize');
          expect(initReq.id).toBe(1);
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: 'init-3' } })}\n`);
          await reader.nextLine(); // notifications/initialized
          const ping1 = await reader.nextLine();
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: ping1.id, result: { step: 3 } })}\n`);
          sock.destroy();
          return;
        }

        if (idx === 4) {
          const replayInit = await reader.nextLine();
          expect(replayInit.method).toBe('initialize');
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { swallowedAfterInit: true } })}\n`);
          await reader.nextLine(); // notifications/initialized
          const ping2 = await reader.nextLine();
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: ping2.id, result: { step: 4 } })}\n`);
        }
      })();
    });

    const proxy = spawnProxyProcess(dir);
    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);

    const initResp = await proxy.waitForLine((m) => m.id === 1 && 'result' in m);
    expect((initResp.result as { ok: string }).ok).toBe('init-3');

    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    await proxy.waitForLine((m) => m.id === 2 && 'result' in m);

    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n`);
    await proxy.waitForLine((m) => m.id === 3 && 'result' in m);

    const swallowed = proxy.lines().filter((m) => m.id === 1 && (m.result as { swallowedAfterInit?: boolean } | undefined)?.swallowedAfterInit);
    expect(swallowed).toEqual([]);

    let failConnCount = 0;
    const { dir: failDir } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      const idx = ++failConnCount;
      void (async () => {
        const { rawLine, leftover } = await readHandshakeLine(sock, 3000);
        const hello = JSON.parse(rawLine) as { version: string; buildHash: string };
        const reader = attachLineReader(sock, leftover);
        if (idx === 1 || idx === 2) {
          sock.write(
            `${JSON.stringify({ type: 'hello_ack', daemonPid: process.pid, version: hello.version, buildHash: hello.buildHash })}\n`
          );
          await reader.nextLine();
          sock.destroy();
          return;
        }
        sock.end(
          `${JSON.stringify({ type: 'hello_mismatch', daemonPid: process.pid, version: '0.0.0', buildHash: 'bad' })}\n`
        );
      })();
    });

    const failProxy = spawnProxyProcess(failDir);
    failProxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const initErr = await failProxy.waitForLine((m) => m.id === 1 && 'error' in m, 9000);
    expect((initErr.error as { code: number }).code).toBe(-32000);
    expect(await failProxy.waitForExit(9000)).toBe(1);
    expect(failProxy.lines().filter((m) => m.id === 1)).toHaveLength(1);
  }, 15_000);

  test('daemon proxy waits for initialize ack before replaying notifications/initialized and idempotent tools/call', async () => {
    let connCount = 0;
    const conn2Methods: string[] = [];
    const { dir } = await listenUnixServer((sock) => {
      cleanupSockets.push(sock);
      const idx = ++connCount;

      void (async () => {
        const { rawLine, leftover } = await readHandshakeLine(sock, 3000);
        const hello = JSON.parse(rawLine) as { version: string; buildHash: string };
        const ack = JSON.stringify({
          type: 'hello_ack',
          daemonPid: process.pid,
          version: hello.version,
          buildHash: hello.buildHash,
        });
        sock.write(`${ack}\n`);
        const reader = attachLineReader(sock, leftover);

        if (idx === 1) {
          const initReq = await reader.nextLine();
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: initReq.id, result: { ok: 'init-1' } })}\n`);
          await reader.nextLine(); // notifications/initialized
          const callReq = await reader.nextLine();
          expect(callReq.method).toBe('tools/call');
          // Kill daemon mid-request
          sock.destroy();
          return;
        }

        if (idx === 2) {
          const replayInit = await reader.nextLine();
          conn2Methods.push(String(replayInit.method));
          // Hold initialize ack briefly; proxy must NOT send notifications/initialized or tools/call yet
          await new Promise((r) => setTimeout(r, 40));
          expect(conn2Methods).toEqual(['initialize']);
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: replayInit.id, result: { ok: 'init-2' } })}\n`);

          const notif = await reader.nextLine();
          conn2Methods.push(String(notif.method));
          const replayedCall = await reader.nextLine();
          conn2Methods.push(String(replayedCall.method));
          sock.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: replayedCall.id,
              result: { content: [{ type: 'text', text: 'replayed-ok' }] },
            })}\n`
          );
        }
      })();
    });

    const proxy = spawnProxyProcess(dir);
    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    await proxy.waitForLine((m) => m.id === 1 && 'result' in m);
    proxy.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    proxy.proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: { name: 'search_code', arguments: { root: '/tmp/x', query: 'foo' } },
      })}\n`
    );

    const callResp = await proxy.waitForLine((m) => m.id === 42 && 'result' in m);
    expect((callResp.result as { content: Array<{ text: string }> }).content[0]?.text).toBe('replayed-ok');
    expect(conn2Methods).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
  });
});
