import { connect } from 'node:net';
import type { Socket } from 'node:net';
import type {
  DurableSessionHandle,
  SessionView,
  UnifiedManager,
} from './unified-manager.ts';
import type {
  DaemonActiveTurn,
  DaemonHostEvent,
  DaemonServerMessage,
  DaemonTurnReplay,
} from './daemon-protocol.ts';

export interface DaemonClientOptions {
  socketPath: string;
  onEvent?: (event: DaemonHostEvent) => void;
  onReconnect?: () => void;
  rpcTimeoutMs?: number;
  connectRetries?: number;
  connectRetryMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * Thin Unix-socket client matching `UnifiedManager`'s public interface while
 * keeping CLI processes alive in the external `AcpDaemon` across DSH restarts.
 */
export class DaemonManagerClient {
  readonly persistentDaemon = true;
  readonly socketPath: string;
  readonly ready: Promise<void>;
  private readonly onEvent?: (event: DaemonHostEvent) => void;
  private readonly onReconnect?: () => void;
  private readonly rpcTimeoutMs: number;
  private readonly pending = new Map<number, PendingRpc>();
  private socket: Socket | null = null;
  private connecting: Promise<Socket> | null = null;
  private nextReqId = 1;
  private closed = false;
  private hasConnectedOnce = false;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(options: DaemonClientOptions) {
    this.socketPath = options.socketPath;
    this.onEvent = options.onEvent;
    this.onReconnect = options.onReconnect;
    this.rpcTimeoutMs = Math.max(5_000, Number(options.rpcTimeoutMs ?? 120_000));
    const retries = Math.max(1, Number(options.connectRetries ?? 15));
    const retryMs = Math.max(50, Number(options.connectRetryMs ?? 200));
    this.ready = this.connectWithRetry(retries, retryMs);
  }

  private async connectWithRetry(retries: number, retryMs: number): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < retries; attempt++) {
      if (this.closed) throw new Error('ACP daemon client closed');
      try {
        await this.ensureConnected();
        return;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < retries) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, retryMs);
            t.unref?.();
          });
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`Failed to connect to ACP daemon at ${this.socketPath}`);
  }

  private ensureConnected(): Promise<Socket> {
    if (this.closed) return Promise.reject(new Error('ACP daemon client closed'));
    if (this.socket && !this.socket.destroyed && this.socket.writable) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    const work = new Promise<Socket>((resolve, reject) => {
      const socket = connect(this.socketPath);
      socket.setEncoding('utf8');
      let settled = false;
      let buffer = '';
      socket.once('connect', () => {
        settled = true;
        this.socket = socket;
        const wasReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        if (wasReconnect) {
          queueMicrotask(() => { try { this.onReconnect?.(); } catch { /* ignore */ } });
        }
        resolve(socket);
      });
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.length > 0) this.handleMessage(line);
          idx = buffer.indexOf('\n');
        }
      });
      const onDisconnect = (error?: Error) => {
        if (!settled) {
          settled = true;
          reject(error ?? new Error('ACP daemon socket closed before connect'));
        }
        if (this.socket === socket) this.socket = null;
        for (const [reqId, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(error ?? new Error('ACP daemon connection disconnected'));
          this.pending.delete(reqId);
        }
        if (!this.closed && this.hasConnectedOnce && !this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.closed) void this.ensureConnected().catch(() => {});
          }, 500);
          this.reconnectTimer.unref?.();
        }
      };
      socket.on('error', (error) => onDisconnect(error));
      socket.on('close', () => onDisconnect());
    }).finally(() => {
      if (this.connecting === work) this.connecting = null;
    });
    this.connecting = work;
    return work;
  }

  private handleMessage(line: string): void {
    let msg: DaemonServerMessage;
    try { msg = JSON.parse(line) as DaemonServerMessage; } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'event') {
      try { this.onEvent?.(msg.event); } catch { /* listener error isolated */ }
      return;
    }
    if (msg.kind === 'res') {
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.reqId);
      if (msg.ok) entry.resolve(msg.result);
      else if ('error' in msg) {
        const err = new Error(msg.error?.message || 'ACP daemon RPC failed') as Error & { code?: unknown };
        if (msg.error?.code !== undefined) err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.reject(new Error('ACP daemon RPC failed'));
      }
    }
  }

  private async rpc<T>(method: string, params?: unknown, timeoutMs = this.rpcTimeoutMs): Promise<T> {
    if (this.closed) throw new Error('ACP daemon client closed');
    const socket = await this.ensureConnected();
    const reqId = this.nextReqId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`ACP daemon RPC timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        socket.write(JSON.stringify({ kind: 'rpc', reqId, method, params }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(error);
      }
    });
  }

  ping(): Promise<{ ok: boolean; pid: number; seq: number }> { return this.rpc('ping'); }
  reloadPolicy(policyFile?: string): Promise<{ ok: boolean }> { return this.rpc('reloadPolicy', policyFile === undefined ? {} : { policyFile }); }
  prepare(input: Parameters<UnifiedManager['prepare']>[0]): Promise<SessionView> { return this.rpc('prepare', input); }
  create(input: Parameters<UnifiedManager['create']>[0]): Promise<SessionView> { return this.rpc('create', input); }
  createDeferred(input: Parameters<UnifiedManager['createDeferred']>[0]): Promise<SessionView> { return this.rpc('createDeferred', input); }
  warm(input: Parameters<UnifiedManager['warm']>[0]): Promise<SessionView> { return this.rpc('warm', input); }
  isLive(input: Parameters<UnifiedManager['isLive']>[0]): Promise<boolean> { return this.rpc('isLive', input); }
  setDeferredModel(input: Parameters<UnifiedManager['setDeferredModel']>[0]): Promise<SessionView> { return this.rpc('setDeferredModel', input); }
  setMcpServers(input: Parameters<UnifiedManager['setMcpServers']>[0]): ReturnType<UnifiedManager['setMcpServers']> { return this.rpc('setMcpServers', input); }
  suspendSession(input: Parameters<UnifiedManager['suspendSession']>[0], reason?: string): Promise<{ ok: boolean; closed: boolean }> {
    return this.rpc('suspendSession', { input, ...(reason === undefined ? {} : { reason }) });
  }
  durableHandles(who: Parameters<UnifiedManager['durableHandles']>[0]): Promise<DurableSessionHandle[]> { return this.rpc('durableHandles', who); }
  snapshot(input: { userId?: unknown; device?: unknown; id: string; dshSessionId?: string }): Promise<SessionView> { return this.rpc('snapshot', input); }
  prompt(
    input: Parameters<UnifiedManager['prompt']>[0],
    content?: Parameters<UnifiedManager['prompt']>[1],
    options?: Parameters<UnifiedManager['prompt']>[2],
  ): Promise<{ turnId: number; resumed?: 'load' | 'new' }> {
    return this.rpc('prompt', { input, content, options });
  }
  async waitForTurn(input: Parameters<UnifiedManager['waitForTurn']>[0]): Promise<void> {
    await this.rpc('waitForTurn', input, Math.max(this.rpcTimeoutMs, 3_600_000));
  }
  setModel(input: Parameters<UnifiedManager['setModel']>[0]): Promise<SessionView> { return this.rpc('setModel', input); }
  setEffort(input: Parameters<UnifiedManager['setEffort']>[0], effort?: string): Promise<SessionView> {
    return this.rpc('setEffort', { input, ...(effort === undefined ? {} : { effort }) });
  }
  approve(input: Parameters<UnifiedManager['approve']>[0]): Promise<{ ok: boolean }> { return this.rpc('approve', input); }
  cancel(input: Parameters<UnifiedManager['cancel']>[0]): Promise<{ ok: boolean }> { return this.rpc('cancel', input); }
  closeSession(input: Parameters<UnifiedManager['closeSession']>[0]): Promise<{ ok: boolean }> { return this.rpc('closeSession', input); }
  activeTurns(filter?: { userId?: string; device?: string }): Promise<DaemonActiveTurn[]> { return this.rpc('activeTurns', filter ?? {}); }
  replayTurn(params: { id: string; turnId?: number; afterSeq?: number }): Promise<DaemonTurnReplay | null> { return this.rpc('replayTurn', params); }
  ackTurn(params: { id: string; turnId?: number; seq: number }): Promise<{ ok: boolean }> { return this.rpc('ackTurn', params); }

  /**
   * Disconnect only this client socket — NEVER shuts down the daemon or its
   * running CLI turns so DSH restarts leave active ACP conversations intact.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    for (const [reqId, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('ACP daemon client disconnected'));
      this.pending.delete(reqId);
    }
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      sock.destroy();
    }
  }
}
