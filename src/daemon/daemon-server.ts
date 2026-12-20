import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import '../plugins';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createEngineRuntimeContainer, type EngineRuntimeContainer } from '../engine/v2';
import { STRATA_VERSION } from '../contracts/version';
import {
  appendStrataDaemonLog,
  computeStrataBuildHash,
  ensureStrataDaemonDir,
  getStrataDaemonPaths,
  resolveStrataDaemonIdleMs,
  type StrataDaemonPaths,
} from './paths';
import { SocketServerTransport } from './socket-transport';

export interface StrataHelloMessage {
  type: 'hello';
  protocol: number;
  version: string;
  buildHash: string;
  clientPid: number;
  clientCwd: string;
  allowedRoot?: string;
  sessionId?: string;
}

export interface StrataHelloResponse {
  type: 'hello_ack' | 'hello_mismatch';
  daemonPid: number;
  version: string;
  buildHash: string;
}

export function readHandshakeLine(
  socket: Socket,
  timeoutMs = 5000
): Promise<{ rawLine: string; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Daemon handshake timeout'));
    }, timeoutMs);

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      reject(new Error('Socket closed during handshake'));
    };

    const onData = (chunk: Buffer | string) => {
      const bufChunk = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const nl = bufChunk.indexOf(0x0a);
      if (nl !== -1) {
        if (totalBytes + nl > 65_536) {
          cleanup();
          reject(new Error('Handshake frame too large'));
          return;
        }
        chunks.push(bufChunk.subarray(0, nl));
        const rawLine = Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
        const leftover = bufChunk.subarray(nl + 1);
        cleanup();
        resolve({ rawLine, leftover });
      } else {
        totalBytes += bufChunk.length;
        if (totalBytes > 65_536) {
          cleanup();
          reject(new Error('Handshake frame too large'));
          return;
        }
        chunks.push(bufChunk);
      }
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

export function unlinkOwnedDaemonFiles(
  paths: Pick<StrataDaemonPaths, 'sockPath' | 'pidPath'>,
  skipSock: boolean,
  ownerPid: number = process.pid,
): void {
  let ownsPidFile = false;
  try {
    if (existsSync(paths.pidPath)) {
      const parsed = JSON.parse(readFileSync(paths.pidPath, 'utf8')) as { pid?: unknown };
      ownsPidFile = parsed.pid === ownerPid;
      if (ownsPidFile) {
        unlinkSync(paths.pidPath);
      }
    }
  } catch {
    // ignore
  }
  try {
    if (!skipSock && ownsPidFile && existsSync(paths.sockPath)) {
      unlinkSync(paths.sockPath);
    }
  } catch {
    // ignore
  }
}

export interface DaemonSupervisorLike {
  close(): Promise<void>;
}

export interface StrataDaemonSessionOptions<TSupervisor extends DaemonSupervisorLike = DaemonSupervisorLike> {
  supervisor: TSupervisor;
  runtime: EngineRuntimeContainer;
  syncCoordinator: EngineRuntimeContainer['syncCoordinator'];
  daemonSession: boolean;
  sessionId: string;
  clientCwd: string;
  allowedRoot?: string;
}

export async function runStrataDaemonServer<TSupervisor extends DaemonSupervisorLike = DaemonSupervisorLike>(options: {
  paths?: StrataDaemonPaths;
  idleMs?: number;
  buildHash?: string;
  createSupervisor: (runtime: EngineRuntimeContainer) => TSupervisor;
  createServer: (sessionOptions: StrataDaemonSessionOptions<TSupervisor>) => Server;
}): Promise<void> {
  const paths = options.paths ?? getStrataDaemonPaths();
  const idleMs = options.idleMs ?? resolveStrataDaemonIdleMs();
  const buildHash = options.buildHash ?? computeStrataBuildHash();
  ensureStrataDaemonDir(paths);

  if (existsSync(paths.sockPath)) {
    try {
      unlinkSync(paths.sockPath);
    } catch {
      // ignore if already removed
    }
  }

  const daemonRuntime = createEngineRuntimeContainer();
  const sharedSupervisor = options.createSupervisor(daemonRuntime);
  const activeSessions = new Set<{ sessionId: string; close: () => Promise<void> }>();
  let draining = false;
  let shuttingDown = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let server: ReturnType<typeof createServer>;

  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    appendStrataDaemonLog(paths, 'daemon_stopping', {
      reason,
      activeSessions: activeSessions.size,
    });
    const deadline = setTimeout(() => {
      unlinkOwnedDaemonFiles(paths, draining);
      process.exit(1);
    }, 5000);
    deadline.unref();

    try {
      await new Promise<void>((resolve) => {
        const closeTimer = activeSessions.size === 0 ? setTimeout(resolve, 500) : undefined;
        closeTimer?.unref?.();
        server.close(() => {
          if (closeTimer) clearTimeout(closeTimer);
          resolve();
        });
      });
      await Promise.allSettled([...activeSessions].map((s) => s.close()));
      await sharedSupervisor.close();
      daemonRuntime.dispose();
    } finally {
      unlinkOwnedDaemonFiles(paths, draining);
      clearTimeout(deadline);
      appendStrataDaemonLog(paths, 'daemon_stopped', { reason });
      process.exit(0);
    }
  };

  const resetIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (shuttingDown || activeSessions.size > 0) return;
    idleTimer = setTimeout(() => {
      void shutdown('idle_timeout');
    }, idleMs);
  };

  const triggerVersionMismatchDrain = () => {
    if (draining || shuttingDown) return;
    draining = true;
    appendStrataDaemonLog(paths, 'daemon_drain_version_mismatch', {
      activeSessions: activeSessions.size,
      buildHash,
    });
    try {
      if (existsSync(paths.pidPath)) {
        const parsed = JSON.parse(readFileSync(paths.pidPath, 'utf8')) as Record<string, unknown>;
        if (parsed.pid === process.pid) {
          writeFileSync(
            paths.pidPath,
            JSON.stringify({ ...parsed, draining: true }),
            { encoding: 'utf8', mode: 0o600 }
          );
        }
      }
    } catch {
      // best-effort drain marker
    }
    try {
      if (existsSync(paths.sockPath)) unlinkSync(paths.sockPath);
    } catch {
      // ignore
    }
    if (activeSessions.size === 0) {
      void shutdown('version_mismatch_idle');
      return;
    }
    const forceTimer = setTimeout(() => {
      void shutdown('version_mismatch_drain_timeout');
    }, 5000);
    forceTimer.unref();
  };

  const onUnhandledError = (kind: string, err: unknown) => {
    appendStrataDaemonLog(paths, 'daemon_unhandled_error', {
      kind,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 512),
    });
  };
  process.on('uncaughtException', (err) => {
    onUnhandledError('uncaughtException', err);
    void shutdown('uncaught_exception');
  });
  process.on('unhandledRejection', (err) => {
    onUnhandledError('unhandledRejection', err);
    void shutdown('unhandled_rejection');
  });
  process.once('SIGINT', () => void shutdown('sigint'));
  process.once('SIGTERM', () => void shutdown('sigterm'));

  server = createServer((socket) => {
    void (async () => {
      let sessionId = randomBytes(6).toString('hex');
      try {
        if (draining || shuttingDown) {
          const mismatch: StrataHelloResponse = {
            type: 'hello_mismatch',
            daemonPid: process.pid,
            version: STRATA_VERSION,
            buildHash,
          };
          socket.end(`${JSON.stringify(mismatch)}\n`);
          return;
        }

        const { rawLine, leftover } = await readHandshakeLine(socket);
        const hello = JSON.parse(rawLine) as Partial<StrataHelloMessage>;
        if (hello?.type !== 'hello' || hello.protocol !== 1) {
          socket.destroy();
          return;
        }
        if (hello.sessionId) sessionId = String(hello.sessionId);

        if (hello.buildHash !== buildHash || hello.version !== STRATA_VERSION) {
          const mismatch: StrataHelloResponse = {
            type: 'hello_mismatch',
            daemonPid: process.pid,
            version: STRATA_VERSION,
            buildHash,
          };
          socket.end(`${JSON.stringify(mismatch)}\n`);
          triggerVersionMismatchDrain();
          return;
        }

        const ack: StrataHelloResponse = {
          type: 'hello_ack',
          daemonPid: process.pid,
          version: STRATA_VERSION,
          buildHash,
        };
        socket.write(`${JSON.stringify(ack)}\n`);

        const clientCwd =
          typeof hello.clientCwd === 'string' && hello.clientCwd ? hello.clientCwd : process.cwd();
        const allowedRoot =
          typeof hello.allowedRoot === 'string' && hello.allowedRoot ? hello.allowedRoot : undefined;

        const mcpServer = options.createServer({
          supervisor: sharedSupervisor,
          runtime: daemonRuntime,
          syncCoordinator: daemonRuntime.syncCoordinator,
          daemonSession: true,
          sessionId,
          clientCwd,
          allowedRoot,
        });
        const transport = new SocketServerTransport(socket, leftover);
        let closedSession = false;
        const entry = {
          sessionId,
          close: async () => {
            if (closedSession) return;
            closedSession = true;
            activeSessions.delete(entry);
            try {
              await mcpServer.close();
            } catch {
              // ignore
            }
            if (!socket.destroyed) socket.destroy();
          },
        };

        activeSessions.add(entry);
        resetIdleTimer();
        appendStrataDaemonLog(paths, 'session_connected', {
          sessionId,
          clientPid: hello.clientPid,
          clientCwd,
          allowedRoot,
          activeSessions: activeSessions.size,
        });

        const cleanupSession = () => {
          if (closedSession) return;
          closedSession = true;
          activeSessions.delete(entry);
          void mcpServer.close().catch(() => {});
          appendStrataDaemonLog(paths, 'session_disconnected', {
            sessionId,
            activeSessions: activeSessions.size,
          });
          if (draining && activeSessions.size === 0) {
            void shutdown('version_mismatch_drained');
          } else {
            resetIdleTimer();
          }
        };

        socket.once('close', cleanupSession);
        mcpServer.onclose = cleanupSession;
        await mcpServer.connect(transport);
      } catch (err) {
        appendStrataDaemonLog(paths, 'session_error', {
          sessionId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 256),
        });
        if (!socket.destroyed) socket.destroy();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(paths.sockPath, () => {
      server.off('error', reject);
      server.on('error', (err) => {
        onUnhandledError('server_error', err);
        void shutdown('server_error');
      });
      try {
        chmodSync(paths.sockPath, 0o600);
      } catch {
        // best-effort
      }
      writeFileSync(
        paths.pidPath,
        JSON.stringify({
          pid: process.pid,
          version: STRATA_VERSION,
          buildHash,
          startedAt: Date.now(),
        }),
        { encoding: 'utf8', mode: 0o600 }
      );
      appendStrataDaemonLog(paths, 'daemon_started', {
        version: STRATA_VERSION,
        buildHash,
        idleMs,
        sockPath: paths.sockPath,
      });
      resolve();
    });
  });

  resetIdleTimer();
}
