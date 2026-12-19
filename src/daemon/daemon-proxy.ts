import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { V2_TOOL_CATALOG } from '../tools/v2/catalog';
import { STRATA_VERSION } from '../version';
import type { StrataHelloMessage, StrataHelloResponse } from './daemon-server';
import {
  appendStrataDaemonLog,
  computeStrataBuildHash,
  ensureStrataDaemonDir,
  getStrataDaemonPaths,
  type StrataDaemonPaths,
} from './paths';

const LOCK_STALE_MS = 10_000;
const CONNECT_TIMEOUT_MS = 4000;

interface ConnectedDaemonSocket {
  socket: Socket;
  leftover: Buffer;
  ack: StrataHelloResponse;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== 'ESRCH';
  }
}

function tryAcquireDaemonLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') return false;
      let removedStale = false;
      try {
        const raw = readFileSync(lockPath, 'utf8');
        const parsed = JSON.parse(raw) as { pid?: number; startedAt?: number };
        const staleByPid = typeof parsed.pid === 'number' && !isPidAlive(parsed.pid);
        const staleByAge = typeof parsed.startedAt === 'number' && Date.now() - parsed.startedAt > LOCK_STALE_MS;
        if (staleByPid || staleByAge) {
          unlinkSync(lockPath);
          removedStale = true;
        }
      } catch {
        // Lock might be mid-write or already released.
      }
      if (!removedStale) return false;
    }
  }
  return false;
}

function releaseLock(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // ignore
  }
}

function spawnDetachedDaemonWorker(paths: StrataDaemonPaths): void {
  const arg1 = process.argv[1];
  const isCompiledSelf = !arg1 || arg1.startsWith('/$bunfs/') || arg1 === process.execPath;
  const args = isCompiledSelf ? ['--daemon-worker'] : [arg1, '--daemon-worker'];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      STRATA_DAEMON_DIR: paths.dir,
    },
  });
  child.unref();
}

async function connectAndHandshake(
  paths: StrataDaemonPaths,
  hello: StrataHelloMessage
): Promise<
  | { ok: true; conn: ConnectedDaemonSocket }
  | { ok: false; mismatch: boolean; reason: string }
> {
  return await new Promise((resolvePromise) => {
    const socket = createConnection(paths.sockPath);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      finish({ ok: false, mismatch: false, reason: 'handshake_timeout' });
      socket.destroy();
    }, 3000);

    const finish = (res: { ok: true; conn: ConnectedDaemonSocket } | { ok: false; mismatch: boolean; reason: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      resolvePromise(res);
    };

    const onConnect = () => {
      if (settled) return;
      socket.write(`${JSON.stringify(hello)}\n`);
    };
    const onError = (err: any) => {
      finish({ ok: false, mismatch: false, reason: err?.code || err?.message || 'connect_error' });
    };
    const onClose = () => {
      finish({ ok: false, mismatch: false, reason: 'closed_before_ack' });
    };
    const onData = (chunk: Buffer | string) => {
      const bufChunk = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const nl = bufChunk.indexOf(0x0a);
      if (nl === -1) {
        totalBytes += bufChunk.length;
        if (totalBytes > 65_536) {
          finish({ ok: false, mismatch: false, reason: 'invalid_hello_response' });
          socket.destroy();
          return;
        }
        chunks.push(bufChunk);
        return;
      }
      if (totalBytes + nl > 65_536) {
        finish({ ok: false, mismatch: false, reason: 'invalid_hello_response' });
        socket.destroy();
        return;
      }
      chunks.push(bufChunk.subarray(0, nl));
      const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
      const leftover = bufChunk.subarray(nl + 1);
      try {
        const resp = JSON.parse(line) as StrataHelloResponse;
        if (resp.type === 'hello_mismatch') {
          finish({ ok: false, mismatch: true, reason: 'version_mismatch' });
          socket.destroy();
          return;
        }
        if (resp.type === 'hello_ack') {
          finish({ ok: true, conn: { socket, leftover, ack: resp } });
          return;
        }
      } catch {
        // invalid response
      }
      finish({ ok: false, mismatch: false, reason: 'invalid_hello_response' });
      socket.destroy();
    };

    socket.once('connect', onConnect);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

const MAX_PROXY_LINE_BUFFER_BYTES = 4 * 1024 * 1024;

function isDaemonDraining(pidPath: string): boolean {
  try {
    if (!existsSync(pidPath)) return false;
    const parsed = JSON.parse(readFileSync(pidPath, 'utf8')) as { pid?: unknown; draining?: unknown };
    return parsed.draining === true && typeof parsed.pid === 'number' && isPidAlive(parsed.pid);
  } catch {
    return false;
  }
}

async function acquireConnectedDaemon(
  paths: StrataDaemonPaths,
  hello: StrataHelloMessage
): Promise<ConnectedDaemonSocket> {
  ensureStrataDaemonDir(paths);

  // Match daemon-server.ts version-mismatch drain window (5000ms) with headroom.
  const mismatchDeadline = Date.now() + 6_500;
  for (let mismatchAttempt = 0; mismatchAttempt < 40 && Date.now() < mismatchDeadline; mismatchAttempt++) {
    if (existsSync(paths.sockPath)) {
      const attempt = await connectAndHandshake(paths, hello);
      if (attempt.ok) return attempt.conn;
      if (attempt.mismatch) {
        await sleepMs(150 + Math.floor(Math.random() * 100));
        continue;
      }
    } else if (isDaemonDraining(paths.pidPath)) {
      await sleepMs(150 + Math.floor(Math.random() * 100));
      continue;
    }

    const acquired = tryAcquireDaemonLock(paths.lockPath);
    if (acquired) {
      try {
        if (existsSync(paths.sockPath)) {
          const check = await connectAndHandshake(paths, hello);
          if (check.ok) return check.conn;
          if (!check.mismatch) {
            try { unlinkSync(paths.sockPath); } catch {}
          }
        }
        spawnDetachedDaemonWorker(paths);
        const deadline = Date.now() + CONNECT_TIMEOUT_MS;
        let backoff = 25;
        while (Date.now() < deadline) {
          if (existsSync(paths.sockPath)) {
            const conn = await connectAndHandshake(paths, hello);
            if (conn.ok) return conn.conn;
            if (conn.mismatch) break;
          }
          await sleepMs(backoff);
          backoff = Math.min(200, backoff * 2);
        }
      } finally {
        releaseLock(paths.lockPath);
      }
    } else {
      const deadline = Date.now() + CONNECT_TIMEOUT_MS;
      let backoff = 25;
      while (Date.now() < deadline) {
        if (existsSync(paths.sockPath)) {
          const conn = await connectAndHandshake(paths, hello);
          if (conn.ok) return conn.conn;
          if (conn.mismatch) break;
        }
        await sleepMs(backoff + Math.floor(Math.random() * 25));
        backoff = Math.min(200, backoff * 2);
      }
    }
  }

  throw new Error('Unable to connect or spawn Strata shared daemon.');
}

const IDEMPOTENT_TOOL_NAMES = new Set<string>(
  V2_TOOL_CATALOG.filter(
    (spec) => spec.annotations?.readOnlyHint === true || spec.annotations?.idempotentHint === true
  ).map((spec) => spec.name)
);

function isIdempotentMethodOrTool(msg: Record<string, unknown>): boolean {
  const method = msg.method;
  if (
    method === 'tools/list' ||
    method === 'resources/list' ||
    method === 'resources/read' ||
    method === 'prompts/list' ||
    method === 'prompts/get' ||
    method === 'ping'
  ) {
    return true;
  }
  if (method === 'tools/call') {
    const params = msg.params as Record<string, unknown> | undefined;
    const toolName = params?.name;
    return typeof toolName === 'string' && IDEMPOTENT_TOOL_NAMES.has(toolName);
  }
  return false;
}

export async function runStrataDaemonProxy(options: {
  fallbackServe: () => Promise<void>;
  paths?: StrataDaemonPaths;
}): Promise<void> {
  const paths = options.paths ?? getStrataDaemonPaths();
  const buildHash = computeStrataBuildHash();
  const sessionId = randomBytes(8).toString('hex');
  const clientCwd = process.cwd();
  const rawAllowed = process.env.STRATA_ALLOWED_ROOT?.trim();
  const allowedRoot = rawAllowed ? resolve(clientCwd, rawAllowed) : undefined;

  const hello: StrataHelloMessage = {
    type: 'hello',
    protocol: 1,
    version: STRATA_VERSION,
    buildHash,
    clientPid: process.pid,
    clientCwd,
    ...(allowedRoot ? { allowedRoot } : {}),
    sessionId,
  };

  let conn: ConnectedDaemonSocket;
  try {
    conn = await acquireConnectedDaemon(paths, hello);
  } catch (err) {
    appendStrataDaemonLog(paths, 'proxy_fallback_stdio', {
      sessionId,
      reason: err instanceof Error ? err.message : String(err),
    });
    await options.fallbackServe();
    return;
  }

  let activeSocket = conn.socket;
  let socketBuffer = '';
  let stdinBuffer = '';
  let stdinEnded = false;
  let stopping = false;
  let reconnecting = false;
  let cachedInitLine: string | undefined;
  let cachedInitializedLine: string | undefined;
  let replayInitId: string | number | null | undefined = undefined;
  let awaitingReplayInitAck = false;
  let replayInitAckResolve: (() => void) | undefined;
  let replayInitAckReject: ((err: Error) => void) | undefined;
  let pendingClientInitId: string | number | undefined = undefined;

  const inFlight = new Map<string | number, { rawLine: string; idempotent: boolean; retried: boolean }>();
  const pendingWhileReconnecting: string[] = [];

  const forwardStdinLine = (line: string) => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.method === 'initialize') {
        cachedInitLine = line;
        pendingClientInitId = undefined;
      } else if (parsed.method === 'notifications/initialized') {
        cachedInitializedLine = line;
      }
      if (parsed.id !== undefined && parsed.id !== null && typeof parsed.method === 'string') {
        inFlight.set(parsed.id as string | number, {
          rawLine: line,
          idempotent: isIdempotentMethodOrTool(parsed),
          retried: false,
        });
      }
    } catch {
      // Forward verbatim
    }
    if (!activeSocket.destroyed) {
      activeSocket.write(`${line}\n`);
    }
  };

  const shutdown = (code = 0) => {
    if (stopping) return;
    stopping = true;
    if (awaitingReplayInitAck) {
      awaitingReplayInitAck = false;
      const rejectAck = replayInitAckReject;
      replayInitAckResolve = undefined;
      replayInitAckReject = undefined;
      rejectAck?.(new Error('Proxy shutting down before replay initialize ack.'));
    }
    process.stdin.off('data', onStdinData);
    process.stdin.off('end', onStdinEnd);
    process.stdin.off('close', onStdinEnd);
    if (!activeSocket.destroyed) activeSocket.destroy();
    process.exit(code);
  };

  const onSig = () => shutdown(0);
  process.on('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  const attachSocketHandlers = (sock: Socket, initialLeftover: Buffer | string) => {
    const socketDecoder = new StringDecoder('utf8');
    socketBuffer = typeof initialLeftover === 'string' ? initialLeftover : socketDecoder.write(initialLeftover);

    const drainSocket = () => {
      while (!stopping) {
        const idx = socketBuffer.indexOf('\n');
        if (idx === -1) break;
        const line = socketBuffer.slice(0, idx).replace(/\r$/, '');
        socketBuffer = socketBuffer.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const isResponse =
            typeof parsed.method !== 'string' &&
            ('result' in parsed || 'error' in parsed) &&
            parsed.id !== undefined &&
            parsed.id !== null;
          if (isResponse) {
            const respId = parsed.id as string | number;
            if (replayInitId !== undefined && respId === replayInitId) {
              replayInitId = undefined;
              if (awaitingReplayInitAck) {
                awaitingReplayInitAck = false;
                const resolveAck = replayInitAckResolve;
                replayInitAckResolve = undefined;
                replayInitAckReject = undefined;
                resolveAck?.();
              }
              continue;
            }
            if (pendingClientInitId !== undefined && respId === pendingClientInitId) {
              pendingClientInitId = undefined;
            }
            inFlight.delete(respId);
          }
        } catch {
          // Forward verbatim
        }
        process.stdout.write(`${line}\n`);
      }
    };

    sock.on('data', (chunk: Buffer | string) => {
      if (sock !== activeSocket) return;
      socketBuffer += typeof chunk === 'string' ? chunk : socketDecoder.write(chunk);
      if (Buffer.byteLength(socketBuffer, 'utf8') > MAX_PROXY_LINE_BUFFER_BYTES) {
        socketBuffer = '';
        sock.destroy(new Error('Daemon socket line buffer limit exceeded'));
        return;
      }
      drainSocket();
    });

    const onDisconnect = () => {
      if (sock !== activeSocket) return;
      const tail = socketDecoder.end();
      if (tail) {
        socketBuffer += tail;
        drainSocket();
      }
      if (stopping || stdinEnded) {
        shutdown(0);
        return;
      }
      if (awaitingReplayInitAck) {
        awaitingReplayInitAck = false;
        const rejectAck = replayInitAckReject;
        replayInitAckResolve = undefined;
        replayInitAckReject = undefined;
        rejectAck?.(new Error('Daemon disconnected before replay initialize ack.'));
      }
      triggerReconnect();
    };

    sock.once('close', onDisconnect);
    sock.on('error', () => {});

    if (socketBuffer.length > 0) {
      queueMicrotask(drainSocket);
    }
  };

  const triggerReconnect = () => {
    if (stopping || stdinEnded) {
      shutdown(0);
      return;
    }
    if (reconnecting) return;
    reconnecting = true;
    process.stdin.pause();
    void (async () => {
      try {
        appendStrataDaemonLog(paths, 'proxy_auto_respawn', {
          sessionId,
          inFlightCount: inFlight.size,
        });
        const nextConn = await acquireConnectedDaemon(paths, hello);
        if (stopping || stdinEnded) {
          if (!nextConn.socket.destroyed) nextConn.socket.destroy();
          shutdown(0);
          return;
        }
        activeSocket = nextConn.socket;
        attachSocketHandlers(activeSocket, nextConn.leftover);

        if (cachedInitLine) {
          let cachedInitId: string | number | undefined;
          try {
            const initObj = JSON.parse(cachedInitLine) as { id?: unknown };
            if (typeof initObj.id === 'string' || typeof initObj.id === 'number') {
              cachedInitId = initObj.id;
            }
          } catch {
            cachedInitId = undefined;
          }
          if (cachedInitId !== undefined && (inFlight.has(cachedInitId) || pendingClientInitId === cachedInitId)) {
            pendingClientInitId = cachedInitId;
            inFlight.delete(cachedInitId);
            replayInitId = undefined;
            activeSocket.write(`${cachedInitLine}\n`);
            if (cachedInitializedLine) {
              activeSocket.write(`${cachedInitializedLine}\n`);
            }
          } else {
            replayInitId = cachedInitId;
            let ackPromise: Promise<void> | undefined;
            if (replayInitId !== undefined) {
              awaitingReplayInitAck = true;
              ackPromise = new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                  if (awaitingReplayInitAck) {
                    awaitingReplayInitAck = false;
                    replayInitAckResolve = undefined;
                    replayInitAckReject = undefined;
                    reject(new Error('Timed out waiting for daemon initialize ack on reconnect.'));
                  }
                }, 5000);
                replayInitAckResolve = () => {
                  clearTimeout(timer);
                  resolve();
                };
                replayInitAckReject = (err: Error) => {
                  clearTimeout(timer);
                  reject(err);
                };
              });
            }
            activeSocket.write(`${cachedInitLine}\n`);
            if (ackPromise) {
              try {
                await ackPromise;
              } catch (ackErr) {
                replayInitId = undefined;
                awaitingReplayInitAck = false;
                for (const [reqId] of [...inFlight.entries()]) {
                  inFlight.delete(reqId);
                  process.stdout.write(
                    `${JSON.stringify({
                      jsonrpc: '2.0',
                      id: reqId,
                      error: {
                        code: -32000,
                        message: ackErr instanceof Error ? ackErr.message : 'Strata daemon reconnect handshake failed.',
                      },
                    })}\n`
                  );
                }
                pendingWhileReconnecting.length = 0;
                reconnecting = false;
                if (!stopping && !stdinEnded) {
                  process.stdin.resume();
                }
                return;
              }
            }
            if (cachedInitializedLine && !activeSocket.destroyed) {
              activeSocket.write(`${cachedInitializedLine}\n`);
            }
          }
        }

        for (const [reqId, entry] of [...inFlight.entries()]) {
          if (entry.idempotent && !entry.retried) {
            entry.retried = true;
            activeSocket.write(`${entry.rawLine}\n`);
          } else {
            inFlight.delete(reqId);
            process.stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: reqId,
                error: { code: -32000, message: 'Strata daemon restarted mid-request; retry non-idempotent call.' },
              })}\n`
            );
          }
        }

        while (pendingWhileReconnecting.length > 0 && !stopping) {
          if (activeSocket.destroyed) break;
          const queuedLine = pendingWhileReconnecting.shift()!;
          forwardStdinLine(queuedLine);
        }

        reconnecting = false;
        if (!stopping && !stdinEnded) {
          process.stdin.resume();
        }
        if (activeSocket.destroyed && !stopping && !stdinEnded) {
          triggerReconnect();
        }
      } catch {
        if (pendingClientInitId !== undefined && !inFlight.has(pendingClientInitId)) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: pendingClientInitId,
              error: { code: -32000, message: 'Strata daemon connection lost and respawn failed.' },
            })}\n`
          );
          pendingClientInitId = undefined;
        }
        for (const reqId of inFlight.keys()) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: reqId,
              error: { code: -32000, message: 'Strata daemon connection lost and respawn failed.' },
            })}\n`
          );
        }
        while (pendingWhileReconnecting.length > 0) {
          const queuedLine = pendingWhileReconnecting.shift()!;
          try {
            const parsed = JSON.parse(queuedLine) as Record<string, unknown>;
            if (parsed.id !== undefined && parsed.id !== null && typeof parsed.method === 'string') {
              process.stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: parsed.id,
                  error: { code: -32000, message: 'Strata daemon connection lost and respawn failed.' },
                })}\n`
              );
            }
          } catch {
            // ignore unparseable queued line
          }
        }
        reconnecting = false;
        shutdown(1);
      }
    })();
  };

  attachSocketHandlers(activeSocket, conn.leftover);

  const onStdinData = (chunk: string) => {
    stdinBuffer += chunk;
    if (Buffer.byteLength(stdinBuffer, 'utf8') > MAX_PROXY_LINE_BUFFER_BYTES) {
      stdinBuffer = '';
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Input line exceeds proxy buffer limit.' },
        })}\n`
      );
      shutdown(1);
      return;
    }
    while (!stopping) {
      const idx = stdinBuffer.indexOf('\n');
      if (idx === -1) break;
      const line = stdinBuffer.slice(0, idx).replace(/\r$/, '');
      stdinBuffer = stdinBuffer.slice(idx + 1);
      if (!line.trim()) continue;
      if (reconnecting || activeSocket.destroyed) {
        pendingWhileReconnecting.push(line);
        continue;
      }
      forwardStdinLine(line);
    }
  };

  const onStdinEnd = () => {
    stdinEnded = true;
    shutdown(0);
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', onStdinData);
  process.stdin.once('end', onStdinEnd);
  process.stdin.once('close', onStdinEnd);
  process.stdin.resume();

  await new Promise<void>(() => {});
}

export function stopStrataDaemon(paths: StrataDaemonPaths = getStrataDaemonPaths()): { stopped: boolean; pid?: number } {
  try {
    if (!existsSync(paths.pidPath)) return { stopped: false };
    const meta = JSON.parse(readFileSync(paths.pidPath, 'utf8')) as { pid?: number };
    if (typeof meta.pid !== 'number' || !isPidAlive(meta.pid)) {
      try { unlinkSync(paths.pidPath); } catch {}
      try { if (existsSync(paths.sockPath)) unlinkSync(paths.sockPath); } catch {}
      return { stopped: false };
    }
    process.kill(meta.pid, 'SIGTERM');
    return { stopped: true, pid: meta.pid };
  } catch {
    return { stopped: false };
  }
}

export function getStrataDaemonStatus(paths: StrataDaemonPaths = getStrataDaemonPaths()): {
  running: boolean;
  pid?: number;
  version?: string;
  buildHash?: string;
  sockPath: string;
} {
  try {
    if (!existsSync(paths.pidPath)) return { running: false, sockPath: paths.sockPath };
    const meta = JSON.parse(readFileSync(paths.pidPath, 'utf8')) as {
      pid?: number;
      version?: string;
      buildHash?: string;
    };
    const alive = typeof meta.pid === 'number' && isPidAlive(meta.pid);
    return {
      running: alive,
      ...(alive ? { pid: meta.pid, version: meta.version, buildHash: meta.buildHash } : {}),
      sockPath: paths.sockPath,
    };
  } catch {
    return { running: false, sockPath: paths.sockPath };
  }
}
