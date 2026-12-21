import { randomUUID } from 'node:crypto';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { autoAllows, type PermissionKnobs } from './permission-policy.ts';
import type { UnifiedManager } from './unified-manager.ts';
import type { HostEvent, SessionView } from './unified-manager.ts';
import { ENGINES } from './engines.ts';

/** One text model exposed by an ACP-backed subagent provider. */
export interface AcpWorkerModelInfo {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

/** Provider-facing request accepted by the native subagent service. */
export interface AcpWorkerStartRequest {
  readonly cwd: string;
  readonly model?: string;
  readonly prompt: readonly { readonly type: string; readonly text?: string }[];
  readonly parent: { readonly id: string };
  readonly signal: AbortSignal;
}

/** Text result returned to the DSH subagent activation. */
export interface AcpWorkerResult {
  readonly output: readonly { readonly type: 'text'; readonly text: string }[];
  readonly stopReason: 'completed' | 'aborted' | 'error';
  readonly diagnostic?: string;
}

/** The owned ACP run handle expected by the native subagent registry. */
export interface AcpWorkerRun {
  readonly id: SessionId;
  readonly result: Promise<AcpWorkerResult>;
  dispose(): Promise<void>;
}

/** Host-owned ACP identity used for every independent worker binding. */
export interface AcpWorkerIdentity {
  readonly userId: string;
  readonly device: string;
}

/** Minimum manager surface used by an ACP worker. */
export type AcpWorkerManager = Pick<UnifiedManager,
  'approve' | 'prepare' | 'setModel' | 'prompt' | 'waitForTurn' | 'snapshot' | 'cancel' | 'closeSession'>;

/** Per-session event subscription supplied by the mainchat Host. */
export type AcpWorkerSubscribe = (dshSessionId: string, listener: (event: HostEvent) => void) => () => void;

/** Dependencies owned by the ACP mainchat Host. */
export interface AcpWorkerOptions {
  readonly manager: AcpWorkerManager;
  readonly identity: AcpWorkerIdentity;
  readonly authorize: (parentAgent: { readonly id: string }, parentSessionId: string, model?: string) => void | Promise<void>;
  readonly subscribe: AcpWorkerSubscribe;
  readonly workspaceRoot: string;
  readonly permissionKnobs: (parent: AcpWorkerStartRequest['parent']) => PermissionKnobs | undefined;
  readonly requestApproval: (request: {
    agent: AcpWorkerStartRequest['parent']; toolName: string; reason: string; signal: AbortSignal;
  }) => Promise<unknown>;
}

/** Native subagent registration seam, kept structural so the plugin can load with older peers. */
export interface AcpWorkerRegistryContext {
  readonly subagents: {
    registerProvider(provider: AcpWorkerProvider): () => void;
  };
}

/** Provider extension used by the current native model-discovery seam. */
export interface AcpWorkerProvider {
  readonly name: string;
  readonly capabilities: {
    readonly agentOptions: false;
    readonly agentPreset: false;
    readonly outputSchema: false;
    readonly depthLimit: false;
    readonly modelSelection: true;
  };
  readonly inheritsParentContext: false;
  listModels(signal?: AbortSignal): Promise<readonly AcpWorkerModelInfo[]>;
  resolveModel(model: string, signal?: AbortSignal): Promise<void>;
  start(request: AcpWorkerStartRequest): Promise<AcpWorkerRun>;
}

async function modelCatalog(options: AcpWorkerOptions, engine: string, signal?: AbortSignal): Promise<AcpWorkerModelInfo[]> {
  signal?.throwIfAborted();
  const { manager, identity } = options;
  const cwd = resolve(options.workspaceRoot, 'discovery', engine);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  signal?.throwIfAborted();
  const dshSessionId = `acp-worker-discovery-${randomUUID()}`;
  const session = await manager.prepare({ ...identity, engine, cwd, dshSessionId, pinned: true, mcpServers: [] });
  try {
    signal?.throwIfAborted();
    if (session.state !== 'idle') throw new Error(`ACP ${engine} is not ready or authenticated`);
    return session.models.availableModels.map(({ modelId, name }) => ({ id: modelId, name }));
  } finally {
    await manager.closeSession({ ...identity, id: session.id, dshSessionId });
  }
}

type WorkerRef = AcpWorkerIdentity & { id: string; dshSessionId: string };

async function decidePermission(options: AcpWorkerOptions, parent: AcpWorkerStartRequest['parent'], ref: WorkerRef,
  requestId: string, signal: AbortSignal): Promise<void> {
  const { pending } = await options.manager.snapshot(ref);
  const permission = pending.find(entry => entry.requestId === requestId);
  if (!permission || signal.aborted) return;
  const { toolCall, turnId, acpSessionId } = permission;
  let allowed = autoAllows(options.permissionKnobs(parent));
  if (!allowed) {
    const outcome = await options.requestApproval({ agent: parent, signal,
      toolName: toolCall.title ?? 'ACP 工具操作', reason: JSON.stringify(toolCall.rawInput ?? {}).slice(0, 2000) });
    allowed = outcome === 'allowed-once';
  }
  if (signal.aborted) return;
  const kind = allowed ? 'allow_once' : 'reject_once';
  const optionId = permission.options.find(option => option.kind === kind)?.optionId ?? null;
  await options.manager.approve({ ...ref, acpSessionId, requestId, turnId, optionId });
}

/** A worker owns one prompt. The daemon numbers turns independently of the session journal. */
function turnResult(session: SessionView): AcpWorkerResult {
  const start = session.events.findLastIndex(event => event.type === 'user_message');
  const events = start < 0 ? [] : session.events.slice(start + 1);
  const text = events.flatMap(({ type, data }) => type === 'session_update' && data.sessionUpdate === 'agent_message_chunk'
    && data.content?.type === 'text' && typeof data.content.text === 'string' ? [data.content.text] : []).join('');
  const output = text ? [{ type: 'text' as const, text }] : [];
  const terminal = events.findLast(event => ['turn_finished', 'turn_error', 'disconnected'].includes(event.type));
  if (terminal?.type === 'turn_finished') {
    if (terminal.data.stopReason === 'end_turn') return { output, stopReason: 'completed' };
    if (terminal.data.stopReason === 'cancelled') return { output, stopReason: 'aborted' };
  }
  return { output, stopReason: 'error', diagnostic: 'ACP child turn did not complete.' };
}

async function startWorker(options: AcpWorkerOptions, engine: string, request: AcpWorkerStartRequest): Promise<AcpWorkerRun> {
  const { manager, identity } = options;
  const { signal, parent, cwd } = request;
  signal.throwIfAborted();
  if (!cwd.startsWith('/')) throw new Error('ACP worker requires an absolute parent working directory');
  const prompt = request.prompt.map(part => {
    if (part.type !== 'text' || typeof part.text !== 'string') throw new Error('ACP worker accepts text tasks only');
    return { type: 'text' as const, text: part.text };
  });
  if (!prompt.some(part => part.text.trim())) throw new Error('ACP worker task is empty');
  await options.authorize(parent, parent.id, request.model);
  signal.throwIfAborted();
  const id = `acp-worker-${randomUUID()}` as SessionId;
  const session = await manager.prepare({ ...identity, engine, cwd, dshSessionId: id, pinned: true, mcpServers: [] });
  const ref = { ...identity, id: session.id, dshSessionId: id };
  const approvals = new Map<string, AbortController>();
  const decisions = new Set<Promise<void>>();
  let unsubscribe: (() => void) | undefined;
  let cancelled = false;
  let permissionFailed = false;
  let ended = false;
  let cancellation: Promise<void> | undefined;
  function cancel(): void {
    if (ended || cancellation) return;
    for (const controller of approvals.values()) controller.abort();
    cancellation = manager.cancel(ref).then(() => {}, () => manager.closeSession(ref).then(() => {}));
    void cancellation.catch(() => { /* dispose reports unsuccessful shutdown */ });
  }
  function abort(): void { cancelled = true; cancel(); }
  async function detach(): Promise<void> {
    signal.removeEventListener('abort', abort);
    unsubscribe?.();
    for (const controller of approvals.values()) controller.abort();
    approvals.clear();
    await Promise.all(decisions);
  }
  try {
    signal.throwIfAborted();
    if (session.state !== 'idle') throw new Error(`ACP ${engine} is not ready or authenticated`);
    const modelId = request.model ?? session.models.currentModelId;
    if (!modelId || !session.models.availableModels.some(model => model.modelId === modelId)) {
      throw new Error(`ACP ${engine} did not advertise the requested model`);
    }
    const confirmed = session.models.currentModelId === modelId ? session : await manager.setModel({ ...ref, modelId });
    if (confirmed.models.currentModelId !== modelId) throw new Error(`ACP ${engine} did not confirm the requested model`);
    signal.throwIfAborted();
    unsubscribe = options.subscribe(id, event => {
      if (event.id !== ref.id || event.dshSessionId !== id) return;
      const requestId = event.data.requestId;
      if (typeof requestId !== 'string') return;
      if (event.type === 'permission_resolved') {
        approvals.get(requestId)?.abort();
        approvals.delete(requestId);
      } else if (event.type === 'permission_requested' && !approvals.has(requestId) && !signal.aborted) {
        const controller = new AbortController();
        approvals.set(requestId, controller);
        const decision = decidePermission(options, parent, ref, requestId, controller.signal).catch(() => {
          if (!controller.signal.aborted) { permissionFailed = true; cancel(); }
        }).finally(() => decisions.delete(decision));
        decisions.add(decision);
      }
    });
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    await manager.prompt(ref, prompt, { modelId });
    signal.throwIfAborted();
    const result: Promise<AcpWorkerResult> = (async () => {
      try {
        await manager.waitForTurn(ref);
        const latest = await manager.snapshot(ref);
        if (cancelled) return { output: [], stopReason: 'aborted' };
        if (permissionFailed) return { output: [], stopReason: 'error', diagnostic: 'ACP permission check failed.' };
        return turnResult(latest);
      } catch {
        if (cancelled) return { output: [], stopReason: 'aborted' };
        return { output: [], stopReason: 'error', diagnostic: 'ACP child turn failed.' };
      } finally { ended = true; await detach(); }
    })();
    let disposal: Promise<void> | undefined;
    return { id, result, dispose: () => disposal ??= (async () => {
      if (!ended) abort();
      try {
        try { await cancellation; } finally { await manager.closeSession(ref); }
      } finally { await result; }
    })() };
  } catch (error) {
    try {
      if (signal.aborted) cancel();
      await Promise.all([detach(), cancellation]);
    } finally { await manager.closeSession(ref); }
    throw error;
  }
}

/**
 * Register one route per engine. Await shutdown before releasing the manager transport.
 * @param ctx Native provider registry.
 * @param options Host services retained through worker cleanup.
 * @returns Idempotent shutdown that rejects new work and drains accepted operations.
 */
export function registerAcpWorker(ctx: AcpWorkerRegistryContext, options: AcpWorkerOptions): () => Promise<void> {
  const disposers: (() => void)[] = [];
  const lifetime = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const active = new Set<AcpWorkerRun>();
  let disposal: Promise<void> | undefined;

  function admit<T>(signal: AbortSignal | undefined, execute: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (disposal) return Promise.reject(lifetime.signal.reason ?? new DOMException('ACP worker unloading', 'AbortError'));
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    // Record ownership before calling a host hook that may trigger unload itself.
    const operation = Promise.resolve().then(() => execute(combined)).finally(() => pending.delete(operation));
    pending.add(operation);
    return operation;
  }

  function dispose(): Promise<void> {
    if (disposal) return disposal;
    let settle!: (value: Promise<void>) => void;
    disposal = new Promise<void>(resolve => { settle = resolve; });
    const failures: unknown[] = [];
    for (const unregister of disposers.reverse()) {
      try { unregister(); } catch (error) { failures.push(error); }
    }
    lifetime.abort();
    const draining = [...active].map(run => run.dispose());
    settle(Promise.allSettled([...draining, ...pending]).then(results => {
      for (const result of results) {
        if (result.status === 'rejected' && result.reason !== lifetime.signal.reason) failures.push(result.reason);
      }
      if (failures.length) throw new AggregateError(failures, 'ACP worker cleanup failed');
    }));
    return disposal;
  }
  try {
    for (const engine of Object.keys(ENGINES)) {
      const provider: AcpWorkerProvider = {
        name: `acp:${engine}`,
        capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false, modelSelection: true },
        inheritsParentContext: false,
        listModels: signal => admit(signal, combined => modelCatalog(options, engine, combined)),
        resolveModel: (model, signal) => admit(signal, async combined => {
          const models = await modelCatalog(options, engine, combined);
          if (!models.some(entry => entry.id === model)) throw new Error(`ACP ${engine} did not advertise model "${model}"`);
        }),
        start: request => admit(request.signal, async signal => {
          const run = await startWorker(options, engine, { ...request, signal });
          if (signal.aborted) {
            await run.dispose();
            signal.throwIfAborted();
          }
          let closing: Promise<void> | undefined;
          const owned = { ...run, dispose: () => closing ??= run.dispose().finally(() => active.delete(owned)) };
          active.add(owned);
          return owned;
        }),
      };
      disposers.push(ctx.subagents.registerProvider(provider));
    }
  } catch (error) {
    void dispose().catch(() => { /* preserve the original registration failure */ });
    throw error;
  }
  return dispose;
}
