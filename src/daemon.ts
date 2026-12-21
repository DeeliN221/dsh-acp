import { createServer, connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { UnifiedManager } from './unified-manager.ts';
import type { HostEvent, EngineConfig } from './unified-manager.ts';
import { parseModelPolicyFile, setModelPolicy } from './engines.ts';
import type {
  DaemonActiveTurn,
  DaemonHostEvent,
  DaemonRpcRequest,
  DaemonServerMessage,
  DaemonTurnReplay,
} from './daemon-protocol.ts';

/** Configuration for an out-of-process ACP daemon process. */
export interface AcpDaemonOptions {
  socketPath: string;
  workspaceRoot: string;
  stateDir: string;
  ownerIdentity?: { userId?: unknown; device?: unknown } | null;
  engines?: Record<string, EngineConfig & { models?: { allow?: string[]; deny?: string[] }; allow?: string[]; deny?: string[] }>;
  policyFile?: string;
  permissionTtlMs?: number;
  rpcTimeoutMs?: number;
  cancelGraceMs?: number;
  maxSessions?: number;
  sessionIdleMs?: number;
  blankSessionIdleMs?: number;
  evictIdle?: boolean;
  killGraceMs?: number;
  /** Maximum buffered events retained per turn (default 20000). */
  maxTurnEvents?: number;
  /** Retention window (ms) for completed unacked turns (default 30 min). */
  completedTurnRetentionMs?: number;
  log?: (message: string) => void;
}

interface SessionTurnJournal {
  readonly id: string;
  dshSessionId: string;
  userId: string;
  device: string;
  engine: string;
  turnId: number;
  running: boolean;
  startedAt: number;
  finishedAt?: number;
  lastSeq: number;
  ackedSeq: number;
  readonly events: Array<{ seq: number; event: DaemonHostEvent }>;
  readonly pendingPermissions: Map<string, DaemonHostEvent>;
}

const DEFAULT_MAX_TURN_EVENTS = 20_000;
const DEFAULT_COMPLETED_RETENTION_MS = 30 * 60_000;

/**
 * Out-of-process ACP daemon owning `UnifiedManager` and live CLI child processes.
 *
 * Because the daemon runs in its own OS process / systemd unit, restarting DSH
 * only disconnects the client socket while active ACP turns continue running
 * uninterrupted and buffer all output/tool events in the per-session turn
 * journal for seamless re-attach on DSH boot.
 */
export class AcpDaemon {
  readonly socketPath: string;
  readonly manager: UnifiedManager;
  readonly options: AcpDaemonOptions;
  private readonly log: (message: string) => void;
  private readonly clients = new Set<Socket>();
  private readonly turns = new Map<string, SessionTurnJournal>();
  private readonly nextTurnIds = new Map<string, number>();
  private readonly maxTurnEvents: number;
  private readonly completedTurnRetentionMs: number;
  private server: Server | null = null;
  private seq = 0;
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: AcpDaemonOptions) {
    this.options = options;
    this.socketPath = options.socketPath;
    this.log = options.log ?? ((msg) => console.error(`[dsh-acp-daemon] ${msg}`));
    this.maxTurnEvents = Math.max(100, Number(options.maxTurnEvents ?? DEFAULT_MAX_TURN_EVENTS));
    this.completedTurnRetentionMs = Math.max(1000, Number(options.completedTurnRetentionMs ?? DEFAULT_COMPLETED_RETENTION_MS));
    this.applyPolicySync();
    this.manager = new UnifiedManager({
      workspaceRoot: options.workspaceRoot,
      stateDir: options.stateDir,
      ownerIdentity: options.ownerIdentity,
      engines: options.engines,
      permissionTtlMs: options.permissionTtlMs ?? 1_800_000,
      rpcTimeoutMs: options.rpcTimeoutMs,
      cancelGraceMs: options.cancelGraceMs ?? 30_000,
      maxSessions: options.maxSessions,
      sessionIdleMs: options.sessionIdleMs ?? 600_000,
      blankSessionIdleMs: options.blankSessionIdleMs ?? 90_000,
      evictIdle: options.evictIdle ?? true,
      killGraceMs: options.killGraceMs ?? 1500,
      onEvent: (event: HostEvent) => this.recordEvent(event),
    });
  }

  private applyPolicySync(): void {
    const engines = this.options.engines;
    const inline: Record<string, { models: { allow?: string[]; deny?: string[] } }> = {};
    if (engines && typeof engines === 'object') {
      for (const [engine, value] of Object.entries(engines)) {
        if (!value || typeof value !== 'object') continue;
        if (value.models === undefined && value.allow === undefined && value.deny === undefined) continue;
        inline[engine] = { models: value.models ?? { allow: value.allow, deny: value.deny } };
      }
    }
    if (Object.keys(inline).length > 0) {
      try { setModelPolicy(inline); } catch (error) { this.log(`inline policy ignored: ${String(error)}`); }
    }
  }

  async reloadPolicy(policyFile?: string): Promise<{ ok: boolean }> {
    const file = policyFile ?? this.options.policyFile;
    if (!file) return { ok: true };
    try {
      const text = await readFile(file, 'utf8');
      const parsed = parseModelPolicyFile(text);
      setModelPolicy(parsed.engines);
      return { ok: true };
    } catch (error) {
      this.log(`policy reload failed (${file}): ${String(error)}`);
      return { ok: false };
    }
  }

  /** Start listening on the Unix domain socket (0600). */
  async start(): Promise<void> {
    await this.reloadPolicy();
    await this.manager.ready;
    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    await this.removeStaleSocket();
    await new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => this.attachClient(socket));
      this.server = server;
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(this.socketPath, 0o600);
    this.sweepTimer = setInterval(() => this.sweepTurns(), 60_000);
    this.sweepTimer.unref?.();
  }

  private async removeStaleSocket(): Promise<void> {
    const alive = await new Promise<boolean>((resolve) => {
      const probe = connect(this.socketPath);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', () => { probe.destroy(); resolve(false); });
    });
    if (alive) throw new Error(`ACP daemon socket already in use: ${this.socketPath}`);
    try { await unlink(this.socketPath); } catch { /* absent */ }
  }

  private attachClient(socket: Socket): void {
    this.clients.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) void this.handleLine(socket, line);
        idx = buffer.indexOf('\n');
      }
    });
    const cleanup = () => { this.clients.delete(socket); };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private send(socket: Socket, message: DaemonServerMessage): void {
    if (socket.destroyed || !socket.writable) return;
    try { socket.write(JSON.stringify(message) + '\n'); } catch { /* client dropped */ }
  }

  private broadcast(message: DaemonServerMessage): void {
    if (this.clients.size === 0) return;
    const line = JSON.stringify(message) + '\n';
    for (const client of this.clients) {
      if (client.destroyed || !client.writable) continue;
      try { client.write(line); } catch { /* client dropped */ }
    }
  }

  private recordEvent(event: HostEvent): void {
    const seq = ++this.seq;
    const turn = this.turns.get(event.id);
    const tagged: DaemonHostEvent = {
      ...event,
      daemonSeq: seq,
      ...(turn ? { daemonTurnId: turn.turnId } : {}),
    };
    if (turn) {
      turn.lastSeq = seq;
      if (event.dshSessionId) turn.dshSessionId = event.dshSessionId;
      turn.events.push({ seq, event: tagged });
      if (turn.events.length > this.maxTurnEvents) {
        turn.events.splice(0, turn.events.length - this.maxTurnEvents);
      }
      if (event.type === 'permission_requested') {
        const reqId = (event.data as { requestId?: unknown })?.requestId;
        if (typeof reqId === 'string') turn.pendingPermissions.set(reqId, tagged);
      } else if (event.type === 'permission_resolved') {
        const reqId = (event.data as { requestId?: unknown })?.requestId;
        if (typeof reqId === 'string') turn.pendingPermissions.delete(reqId);
      } else if (event.type === 'turn_finished' || event.type === 'turn_error' || event.type === 'disconnected') {
        turn.running = false;
        turn.finishedAt = Date.now();
        turn.pendingPermissions.clear();
      }
    }
    this.broadcast({
      kind: 'event',
      seq,
      ...(turn ? { turnId: turn.turnId } : {}),
      event: tagged,
    });
  }

  private sweepTurns(): void {
    const now = Date.now();
    for (const [id, turn] of this.turns) {
      if (turn.running) continue;
      const doneAcked = turn.ackedSeq >= turn.lastSeq;
      const expired = turn.finishedAt !== undefined && now - turn.finishedAt >= this.completedTurnRetentionMs;
      if ((doneAcked && turn.finishedAt !== undefined && now - turn.finishedAt >= 30_000) || expired) {
        this.turns.delete(id);
      }
    }
  }

  activeTurns(filter?: { userId?: string; device?: string }): DaemonActiveTurn[] {
    const out: DaemonActiveTurn[] = [];
    const now = Date.now();
    for (const turn of this.turns.values()) {
      if (filter?.userId && turn.userId !== filter.userId) continue;
      if (filter?.device && turn.device !== filter.device) continue;
      if (!turn.running) {
        if (turn.ackedSeq >= turn.lastSeq) continue;
        if (turn.finishedAt !== undefined && now - turn.finishedAt >= this.completedTurnRetentionMs) continue;
      }
      out.push({
        id: turn.id,
        dshSessionId: turn.dshSessionId,
        userId: turn.userId,
        device: turn.device,
        engine: turn.engine,
        turnId: turn.turnId,
        running: turn.running,
        lastSeq: turn.lastSeq,
        ackedSeq: turn.ackedSeq,
        startedAt: turn.startedAt,
        ...(turn.finishedAt === undefined ? {} : { finishedAt: turn.finishedAt }),
      });
    }
    return out;
  }

  replayTurn(params: { id: string; turnId?: number; afterSeq?: number }): DaemonTurnReplay | null {
    const turn = this.turns.get(params.id);
    if (!turn) return null;
    if (params.turnId !== undefined && turn.turnId !== params.turnId) return null;
    const afterSeq = typeof params.afterSeq === 'number' && Number.isFinite(params.afterSeq) ? params.afterSeq : 0;
    return {
      id: turn.id,
      turnId: turn.turnId,
      running: turn.running,
      lastSeq: turn.lastSeq,
      events: turn.events.filter((entry) => entry.seq > afterSeq),
      pendingPermissions: [...turn.pendingPermissions.values()],
    };
  }

  ackTurn(params: { id: string; turnId?: number; seq: number }): { ok: boolean } {
    const turn = this.turns.get(params.id);
    if (!turn) return { ok: false };
    if (params.turnId !== undefined && turn.turnId !== params.turnId) return { ok: false };
    if (typeof params.seq === 'number' && Number.isFinite(params.seq)) {
      turn.ackedSeq = Math.max(turn.ackedSeq, params.seq);
    }
    return { ok: true };
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    let req: DaemonRpcRequest;
    try {
      req = JSON.parse(line) as DaemonRpcRequest;
    } catch {
      return;
    }
    if (!req || req.kind !== 'rpc' || typeof req.reqId !== 'number' || typeof req.method !== 'string') return;
    try {
      const result = await this.dispatch(req.method, req.params);
      this.send(socket, { kind: 'res', reqId: req.reqId, ok: true, result });
    } catch (error: unknown) {
      const err = error as { message?: unknown; code?: unknown } | null | undefined;
      this.send(socket, {
        kind: 'res',
        reqId: req.reqId,
        ok: false,
        error: {
          message: String(err?.message ?? error),
          ...(err?.code === undefined ? {} : { code: err.code }),
        },
      });
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    const args = (params ?? {}) as Record<string, unknown>;
    const raw = params as never;
    switch (method) {
      case 'ping':
        return { ok: true, pid: process.pid, seq: this.seq };
      case 'reloadPolicy':
        return this.reloadPolicy(typeof args.policyFile === 'string' ? args.policyFile : undefined);
      case 'prepare':
        return this.manager.prepare(raw);
      case 'create':
        return this.manager.create(raw);
      case 'createDeferred':
        return this.manager.createDeferred(raw);
      case 'warm':
        return this.manager.warm(raw);
      case 'isLive':
        return this.manager.isLive(raw);
      case 'setDeferredModel':
        return this.manager.setDeferredModel(raw);
      case 'setMcpServers':
        return this.manager.setMcpServers(raw);
      case 'suspendSession':
        return this.manager.suspendSession(args.input as never, typeof args.reason === 'string' ? args.reason : undefined);
      case 'durableHandles':
        return this.manager.durableHandles(raw);
      case 'snapshot':
        return this.manager.snapshot(raw);
      case 'prompt': {
        const input = args.input as Parameters<UnifiedManager['prompt']>[0];
        const content = args.content as Parameters<UnifiedManager['prompt']>[1];
        const options = (args.options ?? {}) as Parameters<UnifiedManager['prompt']>[2];
        const { b } = await this.manager.bound(input);
        const turnId = (this.nextTurnIds.get(b.id) ?? 0) + 1;
        this.nextTurnIds.set(b.id, turnId);
        const turn: SessionTurnJournal = {
          id: b.id,
          dshSessionId: b.dshSessionId,
          userId: b.userId,
          device: b.device,
          engine: b.engine,
          turnId,
          running: true,
          startedAt: Date.now(),
          lastSeq: this.seq,
          ackedSeq: this.seq,
          events: [],
          pendingPermissions: new Map(),
        };
        this.turns.set(b.id, turn);
        try {
          const result = await this.manager.prompt(input, content, options);
          return { ...result, turnId };
        } catch (error) {
          turn.running = false;
          turn.finishedAt = Date.now();
          this.turns.delete(b.id);
          throw error;
        }
      }
      case 'waitForTurn':
        await this.manager.waitForTurn(raw);
        return { ok: true };
      case 'setModel':
        return this.manager.setModel(raw);
      case 'setEffort':
        return this.manager.setEffort(args.input as never, args.effort as string | undefined);
      case 'approve':
        return this.manager.approve(raw);
      case 'cancel':
        return this.manager.cancel(raw);
      case 'closeSession': {
        const ref = args as unknown as Parameters<UnifiedManager['closeSession']>[0];
        this.turns.delete(ref.id);
        return this.manager.closeSession(ref);
      }
      case 'activeTurns':
        return this.activeTurns(args as { userId?: string; device?: string });
      case 'replayTurn':
        return this.replayTurn(args as { id: string; turnId?: number; afterSeq?: number });
      case 'ackTurn':
        return this.ackTurn(args as { id: string; turnId?: number; seq: number });
      default:
        throw new Error(`Unknown daemon RPC method: ${method}`);
    }
  }

  /** Gracefully shut down the daemon and all managed CLI process groups. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null; }
    for (const client of [...this.clients]) {
      try { client.destroy(); } catch { /* ignore */ }
    }
    this.clients.clear();
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try { await unlink(this.socketPath); } catch { /* ignore */ }
    await this.manager.close();
  }
}
