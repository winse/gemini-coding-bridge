import { MAX_RPC_FRAME_BYTES, PROTOCOL_VERSION, ProtocolError } from '../protocol/schemas';
import { utf8ByteLength } from '../protocol/encoder';

export const NATIVE_HOST_NAME = 'com.geminicoding.bridge';

export interface RpcRequestEnvelope {
  v: 1;
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponseEnvelope {
  v: 1;
  id: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: ProtocolError;
}

export interface HostCommandEnvelope {
  v: 1;
  kind: 'host_command';
  cmdId: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface NativePortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: {
    addListener(cb: (msg: unknown) => void): void;
  };
  onDisconnect: {
    addListener(cb: () => void): void;
  };
}

export type NativePortFactory = (hostName: string) => NativePortLike;

export class NativeRpcError extends Error {
  readonly code: ProtocolError['code'];
  readonly retryable: boolean;
  readonly details?: ProtocolError['details'];

  constructor(err: ProtocolError) {
    super(err.message);
    this.name = 'NativeRpcError';
    this.code = err.code;
    this.retryable = err.retryable;
    this.details = err.details;
  }
}

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: NativeRpcError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NativeTransport {
  private port: NativePortLike | null = null;
  private seq = 0;
  private readonly pending = new Map<string, PendingCall>();
  private readonly disconnectListeners = new Set<(reason: string) => void>();
  private readonly hostCommandListeners = new Set<(cmd: HostCommandEnvelope) => void>();
  private readonly portFactory: NativePortFactory;

  constructor(portFactory?: NativePortFactory) {
    this.portFactory =
      portFactory ??
      ((hostName: string) => {
        if (typeof chrome === 'undefined' || !chrome.runtime?.connectNative) {
          throw new NativeRpcError({
            code: 'HOST_UNAVAILABLE',
            message: 'chrome.runtime.connectNative is unavailable in this context',
            retryable: false,
          });
        }
        return chrome.runtime.connectNative(hostName);
      });
  }

  get isConnected(): boolean {
    return this.port !== null;
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  onHostCommand(listener: (cmd: HostCommandEnvelope) => void): () => void {
    this.hostCommandListeners.add(listener);
    return () => this.hostCommandListeners.delete(listener);
  }

  ensureConnected(): NativePortLike {
    if (this.port) return this.port;

    const port = this.portFactory(NATIVE_HOST_NAME);
    port.onMessage.addListener((raw: unknown) => this.handleIncoming(raw));
    port.onDisconnect.addListener(() => {
      const lastErr =
        (typeof chrome !== 'undefined' && chrome.runtime?.lastError?.message) ||
        'Native host connection closed';
      this.handlePortDisconnect(lastErr);
    });

    this.port = port;
    return port;
  }

  disconnect(): void {
    if (this.port) {
      const p = this.port;
      this.port = null;
      try {
        p.disconnect();
      } catch {
        // Ignore
      }
    }
    this.rejectAllPending('Native port closed by extension', false);
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    const port = this.ensureConnected();
    const id = `rpc-${Date.now()}-${++this.seq}`;
    const envelope: RpcRequestEnvelope = {
      v: PROTOCOL_VERSION,
      id,
      method,
      params,
    };

    const rawBytes = utf8ByteLength(JSON.stringify(envelope));
    if (rawBytes > MAX_RPC_FRAME_BYTES) {
      throw new NativeRpcError({
        code: 'OUTPUT_LIMIT',
        message: `Outgoing RPC request (${rawBytes} bytes) exceeds ${Math.round(MAX_RPC_FRAME_BYTES / 1024)} KiB limit`,
        retryable: false,
      });
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new NativeRpcError({
            code: 'TIMEOUT',
            message: `Native Host RPC '${method}' timed out after ${timeoutMs}ms`,
            retryable: true,
          }),
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      try {
        port.postMessage(envelope);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.handlePortDisconnect(err instanceof Error ? err.message : String(err));
        reject(
          new NativeRpcError({
            code: 'HOST_UNAVAILABLE',
            message: `Failed posting message to Native Host: ${err instanceof Error ? err.message : String(err)}`,
            retryable: true,
          }),
        );
      }
    });
  }

  private handleIncoming(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const obj = raw as Record<string, unknown>;
    if (obj.v !== PROTOCOL_VERSION) return;

    // V8 bidirectional reverse control frame (`Host -> Extension`)
    if (
      obj.kind === 'host_command' &&
      typeof obj.cmdId === 'string' &&
      typeof obj.method === 'string'
    ) {
      const cmd: HostCommandEnvelope = {
        v: PROTOCOL_VERSION,
        kind: 'host_command',
        cmdId: obj.cmdId,
        method: obj.method,
        params:
          obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
            ? (obj.params as Record<string, unknown>)
            : {},
      };
      for (const listener of this.hostCommandListeners) {
        try {
          listener(cmd);
        } catch {
          // Isolate listener errors from forward RPC multiplexing
        }
      }
      return;
    }

    const msg = raw as Partial<RpcResponseEnvelope>;
    if (typeof msg.id !== 'string') return;

    const entry = this.pending.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(msg.id);

    if (msg.ok) {
      entry.resolve(msg.result ?? {});
    } else {
      entry.reject(
        new NativeRpcError(
          msg.error ?? {
            code: 'INVALID_PROTOCOL',
            message: 'Host returned error without structured error payload',
            retryable: false,
          },
        ),
      );
    }
  }

  private handlePortDisconnect(reason: string): void {
    this.port = null;
    this.rejectAllPending(reason, true);
    for (const cb of this.disconnectListeners) {
      cb(reason);
    }
  }

  private rejectAllPending(reason: string, retryable: boolean): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(
        new NativeRpcError({
          code: 'HOST_UNAVAILABLE',
          message: `Native Host disconnected while awaiting response: ${reason}`,
          retryable,
        }),
      );
    }
  }
}
