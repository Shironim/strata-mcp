import type { Socket } from 'node:net';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/**
 * MCP SDK Transport backed by a Unix Domain Socket (NDJSON line framing).
 */
export class SocketServerTransport implements Transport {
  private buffer: string;
  private started = false;
  private closed = false;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(
    private readonly socket: Socket,
    initialBuffer = ''
  ) {
    this.buffer = initialBuffer;
  }

  private readonly handleData = (chunk: Buffer | string) => {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    this.drainBuffer();
  };

  private readonly handleError = (err: Error) => {
    this.onerror?.(err);
  };

  private readonly handleClose = () => {
    if (this.closed) return;
    this.closed = true;
    this.cleanupListeners();
    this.onclose?.();
  };

  private drainBuffer(): void {
    while (!this.closed) {
      const idx = this.buffer.indexOf('\n');
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const parsed = JSONRPCMessageSchema.parse(JSON.parse(line));
        this.onmessage?.(parsed);
      } catch (err) {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private cleanupListeners(): void {
    this.socket.off('data', this.handleData);
    this.socket.off('error', this.handleError);
    this.socket.off('close', this.handleClose);
  }

  async start(): Promise<void> {
    if (this.started) {
      throw new Error('SocketServerTransport already started');
    }
    this.started = true;
    this.socket.on('data', this.handleData);
    this.socket.on('error', this.handleError);
    this.socket.on('close', this.handleClose);
    if (this.buffer.length > 0) {
      queueMicrotask(() => this.drainBuffer());
    }
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (this.closed || this.socket.destroyed) return;
    const payload = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      if (this.socket.write(payload)) {
        resolve();
        return;
      }
      this.socket.once('drain', resolve);
      this.socket.once('error', reject);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cleanupListeners();
    if (!this.socket.destroyed) {
      this.socket.end();
    }
    this.onclose?.();
  }
}
