import { Service } from '@deepseek-ai/cordis';
import type { Context } from '@deepseek-ai/cordis';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import { buildForkSeed } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { transplantEvents } from './history.ts';
import {
  AssistantStreamAccumulator, BlockAssembler, LlmAdapter, createAssistantMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm';
import type { LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import { UnifiedManager } from './unified-manager.ts';
import type { Binding, HostEvent, SessionView } from './unified-manager.ts';
import { effortIds, setModelPolicy, parseModelPolicyFile, activeModelPolicy } from './engines.ts';
import { createAcpDriverProvider } from './acp-driver.ts';
import type { AcpDriverDependencies } from './acp-driver.ts';
import { validatePromptContent } from './acp-driver.ts';
import { causeExcerpt, diagnosticMessage, subscriptionFailure } from './subscription-messages.ts';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/* ------------------------------------------------------------------ */
/* Host surface (mirrored locally: these services are merged into the  */
/* Host's cordis Context at runtime, not shipped by this package).     */
/* ------------------------------------------------------------------ */

type EngineName = 'agy' | 'copilot';

interface EngineConfig {
  executable?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
  models?: { allow?: string[]; deny?: string[] };
  allow?: string[];
  deny?: string[];
}

export interface AcpConfig {
  workspaceRoot: string;
  stateDir: string;
  ownerIdentity?: { userId?: unknown; device?: unknown };
  engines?: Record<string, EngineConfig>;
  policyFile?: string;
  catalogTtlMs?: number;
  closeDiscoveryAfterRead?: boolean;
  discoveryIdleMs?: number;
  permissionTtlMs?: number;
  cancelGraceMs?: number;
  [key: string]: unknown;
}

interface OwnerIdentity { userId: string; device: string }

interface PermissionKnobs { approval: 'ask' | 'never' | null; sandbox: string | null }

interface ModelSelection {
  execution: 'acp';
  provider: string;
  model: string | null;
  displayName: string | null | undefined;
  reasoningEffort?: string;
}

interface HostSession {
  header: { cwd?: string };
  append(type: string, data: unknown, options?: unknown): unknown;
  snapshotEvents?(): readonly SessionEvent[];
}

interface HostAgentModel {
  current(): { model?: string; displayName?: string } | null;
}

interface HostAgent {
  id: string;
  status: string;
  session: HostSession;
  model: HostAgentModel;
  runMaintenance<T>(fn: () => Promise<T>): Promise<T>;
}

interface CreatedAgent { session: HostSession; dispose(): Promise<void> }

interface AgentsService {
  registerDriver(kind: string, provider: unknown): unknown;
  executionOf(session: HostSession): string | undefined;
  get(sessionId: string): HostAgent | undefined;
  create(options: {
    sessionId: string;
    meta: { cwd: string; parentSession: string; isSeeded: boolean };
    inheritedEventCount: number;
    seed: SessionEvent[];
    agentOptions: Record<string, unknown>;
    setup?: (ctx: unknown, external: { session: HostSession }) => void | Promise<void>;
  }): Promise<CreatedAgent>;
}

interface ApprovalService { request(request: unknown): Promise<unknown> }

interface ProjectionSpec<S> {
  key: string;
  stateVersion: number;
  stateSchema: unknown;
  init: () => S;
  apply: (state: S, event: { type: string; data: { policy?: unknown; mode?: unknown } }) => S;
}

interface SessionProjections {
  register<S>(spec: ProjectionSpec<S>): Promise<{ stateOf(session: HostSession): S }>;
}

interface WorkspaceEntry { sessionIds: string[]; attachSession(id: string): Promise<void> }

interface WorkspaceRegistry { list(): WorkspaceEntry[]; readonly archivedSessionIds?: readonly string[] }

interface LlmService {
  registerAdapter(providers: readonly string[], adapter: LlmAdapter): unknown;
}

interface AttachmentStore {
  readImage(attachment: { attachmentId: string }): Promise<{ data: Uint8Array; ref: { mediaType: string } }>;
}

interface HostContext {
  agents: AgentsService;
  approval: ApprovalService;
  sessionProjections: SessionProjections;
  workspaceRegistry: WorkspaceRegistry;
  llm?: LlmService;
  logger: { error(message: string): void };
  get(name: string): unknown;
  effect(fn: () => unknown): unknown;
  on(event: string, cb: (...args: unknown[]) => unknown): unknown;
  emit(event: string, ...args: unknown[]): void;
}

/** A durable binding plus the snapshot fields merged onto it at runtime. */
interface HostBinding extends Omit<Binding, 'cwd'> {
  cwd?: string;
  initialize?: unknown;
  acpSessionId?: string;
}

interface ModelEntry { id: string; name: string; description: string }

interface CatalogGroup { id: string; name: string; models: ModelEntry[] }

interface CatalogFailure { id: string; name: string; message: string }

interface CatalogResult { groups: CatalogGroup[]; failures: CatalogFailure[] }

interface CatalogCache { groups: CatalogGroup[]; failures: CatalogFailure[]; fetchedAt: number }

interface ImageReference { attachmentId: string }

const engineFor = (provider: string): EngineName | undefined =>
  ({ 'acp:agy': 'agy', 'acp:copilot': 'copilot' } as Record<string, EngineName | undefined>)[provider];
const labels: Record<EngineName, string> = { agy: 'Google Antigravity', copilot: 'GitHub Copilot' };
const providers: readonly string[] = Object.freeze(['acp:agy', 'acp:copilot']);

/** Inline visibility entries: only `models`/`allow`/`deny` make an engine count. */
function inlineModelPolicy(config: AcpConfig | undefined): Record<string, { models: { allow?: string[]; deny?: string[] } }> {
  const engines = config?.engines;
  if (!engines || typeof engines !== 'object') return {};
  const out: Record<string, { models: { allow?: string[]; deny?: string[] } }> = {};
  for (const [engine, value] of Object.entries(engines)) {
    if (!value || typeof value !== 'object') continue;
    if (value.models === undefined && value.allow === undefined && value.deny === undefined) continue;
    out[engine] = { models: value.models ?? { allow: value.allow, deny: value.deny } };
  }
  return out;
}

/**
 * Resolve the active visibility policy.
 *
 * Precedence: `policyFile` (a shared JSON file, so one edit reaches every
 * instance) > inline `engines.<engine>.models` > the bundled baseline filter.
 * A broken file never empties the picker: the last good policy stays active.
 */
export function resolveModelPolicy(
  config: AcpConfig | undefined,
  { log = () => {} }: { log?: (message: string) => void } = {},
): { source: string; engines: string[] } {
  const inline = inlineModelPolicy(config);
  let engines: Record<string, unknown> | undefined = inline;
  let source = Object.keys(inline).length > 0 ? 'inline' : 'baseline';
  if (config?.policyFile) {
    try {
      engines = parseModelPolicyFile(readFileSync(config.policyFile, 'utf8')).engines;
      source = `file:${config.policyFile}`;
    } catch (error) {
      const keep = Object.keys(activeModelPolicy()).length > 0;
      source = keep ? `keep:${config.policyFile}` : 'inline-after-file-error';
      engines = keep ? undefined : inline;
      const message = String((error as Error | undefined)?.message ?? error);
      log(`model policy file unusable (${causeExcerpt(message)}); ${keep ? 'keeping the previous policy' : 'falling back to inline lists'}`);
    }
  }
  if (engines !== undefined) {
    try { setModelPolicy(engines); }
    catch (error) {
      source = 'invalid';
      const message = String((error as Error | undefined)?.message ?? error);
      log(`model policy rejected (${causeExcerpt(message)}); keeping the previous policy`);
    }
  }
  return { source, engines: Object.keys(activeModelPolicy()) };
}

/**
 * Exact-model metadata for subscription routes, without an LLM adapter.
 *
 * The Host's image admission asks `ctx.llm.resolveModelInfo(provider, model)`
 * for the route's declared modalities, and that call throws for a provider with
 * no registered adapter. These routes advertise no models — so the native model
 * catalog is unchanged — and only answer metadata for a subscription Session
 * that already owns its own execution. No request is ever generated here.
 */
export class AcpModelMetadata extends LlmAdapter {
  readonly windows: Map<string, number>;
  readonly efforts: Map<string, string[]>;
  constructor(windows: Map<string, number>, efforts: Map<string, string[]> = new Map()) {
    super();
    this.windows = windows;
    this.efforts = efforts;
  }
  providerInfo(provider: string): { id: string; name: string } {
    const engine = engineFor(provider);
    return { id: provider, name: engine === undefined ? provider : labels[engine] };
  }
  async listModels(): Promise<readonly LlmModelInfo[]> { return []; }
  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const engine = engineFor(provider);
    const contextWindow = (engine === undefined ? undefined : this.windows.get(engine)) ?? 0;
    // Effort tiers are whatever the engine advertised on its last probe, so the
    // picker offers exactly the levels this subscription can switch between.
    const efforts = (engine === undefined ? undefined : this.efforts.get(engine)) ?? [];
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
      ...(contextWindow > 0 ? { context: { contextWindow } } : {}),
      ...(efforts.length > 0 ? { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } } : {}),
    } as unknown as LlmResolvedModelInfo;
  }
  async *stream(): AsyncGenerator<StreamChunk> {
    throw new Error('订阅模型通过外部 CLI 执行，请从订阅模型的对话继续。');
  }
}

/** Installed as a Host service, with no independent chat panel or LLM adapter. */
export class MainChatAcp extends Service {
  static inject = ['agents', 'sessionProjections', 'sessionPersistence', 'workspaceRegistry', 'approval', 'llm'];

  declare identity: Readonly<OwnerIdentity>;
  declare config: AcpConfig;
  declare modelPolicy: { source: string; engines: string[] };
  declare listeners: Map<string, Set<(event: HostEvent) => void>>;
  declare bindings: Map<string, HostBinding>;
  /** Sessions whose handle is being released right now: their terminal events are cleanup, not failures. */
  declare releasing: Set<string>;
  declare handles: Map<string, CreatedAgent>;
  declare probes: Map<EngineName, SessionView>;
  declare catalogWork: Promise<CatalogResult> | null;
  declare catalogTtlMs: number;
  declare closeDiscoveryAfterRead: boolean;
  declare catalogCacheFile: string | null;
  declare catalogRefreshFile: string | null;
  declare catalogCache: CatalogCache | null;
  declare discoveryTimers: Map<EngineName, NodeJS.Timeout>;
  declare discoveryIdleMs: number;
  declare pluginRecordFailure: Error | null;
  declare windows: Map<EngineName, number>;
  declare efforts: Map<EngineName, string[]>;
  declare permissionState: { stateOf(session: HostSession): PermissionKnobs };
  declare manager: UnifiedManager;

  private get host(): HostContext { return this.ctx as unknown as HostContext; }

  constructor(ctx: Context, config: AcpConfig) {
    super(ctx, 'externalAgents');
    if (!config?.ownerIdentity?.userId || !config.ownerIdentity.device) throw new Error('Explicit ownerIdentity required');
    this.identity = Object.freeze({ userId: String(config.ownerIdentity.userId), device: String(config.ownerIdentity.device) });
    this.config = config;
    // Visibility policy lives in the profile config (never in this package), so a
    // new build of the plugin cannot silently reset it.
    this.modelPolicy = resolveModelPolicy(config, { log: (message) => this.host.logger.error(message) });
    this.listeners = new Map(); this.bindings = new Map(); this.releasing = new Set(); this.handles = new Map(); this.probes = new Map(); this.catalogWork = null;
    // 模型目录缓存：轮询只读缓存，只有缓存过期（或显式刷新）才重读 ACP 探测。
    this.catalogTtlMs = Number(config?.catalogTtlMs ?? 0);
    this.closeDiscoveryAfterRead = Boolean(config?.closeDiscoveryAfterRead ?? false);
    this.catalogCacheFile = config?.stateDir ? join(config.stateDir, 'catalog.json') : null;
    this.catalogRefreshFile = config?.stateDir ? join(config.stateDir, 'catalog-refresh') : null;
    this.catalogCache = this.loadCatalogCache();
    this.discoveryTimers = new Map(); this.discoveryIdleMs = Number(config?.discoveryIdleMs ?? 0);
    // First cross-copy plugin-record failure, reported once instead of per record.
    this.pluginRecordFailure = null;
    // Engine-reported context capacity, per engine, learned from `usage_update.size`.
    this.windows = new Map();
    // Reasoning-effort tiers each engine advertised on its last probe.
    this.efforts = new Map();
    // Approval holds as long as a person may plausibly be away from the page;
    // a short TTL used to turn an unanswered prompt into a cancelled turn.
    this.manager = new UnifiedManager({
      ...config,
      permissionTtlMs: config.permissionTtlMs ?? 1800000,
      cancelGraceMs: config.cancelGraceMs ?? 30000,
      onEvent: (event: HostEvent) => {
        // ACP reports the live context capacity instead of a model request header;
        // remember it for exact-model metadata as soon as the engine advertises it.
        if (event.type === 'session_update' && event.data.sessionUpdate === 'usage_update') {
          const size = Number(event.data.size);
          if (Number.isFinite(size) && size > 0 && event.engine) this.windows.set(event.engine as EngineName, Math.round(size));
        }
        for (const listener of this.listeners.get(event.dshSessionId ?? '') ?? []) listener(event);
        if ((event.type === 'session_update' && event.data.sessionUpdate === 'config_option_update') || ['turn_error', 'disconnected'].includes(event.type)) {
          queueMicrotask(() => { void this.configurationChanged(event).catch((error: unknown) => { this.host.logger.error(String(error)); }); });
        }
      },
    });
  }
  async [Service.init](): Promise<void> {
    if (typeof this.host.agents.registerDriver !== 'function' || typeof this.host.agents.executionOf !== 'function') throw new Error('ACP requires the maintained DSH 0.2.3 core with external Agent driver support');
    // Fold the same permission knobs the core preset writes, so a subscription
    // CLI's own tool approvals follow the session preset (never / danger-full-access).
    this.permissionState = await this.host.sessionProjections.register<PermissionKnobs>({
      key: 'acp-permission',
      stateVersion: 1,
      stateSchema: z.object({ approval: z.enum(['ask', 'never']).nullable(), sandbox: z.string().nullable() }),
      init: () => ({ approval: null, sandbox: null }),
      apply: (state, event) => {
        if (event.type === 'approval/policy') return { ...state, approval: event.data.policy as 'ask' | 'never' };
        if (event.type === 'sandbox/mode') return { ...state, sandbox: event.data.mode as string };
        return state;
      },
    });
    await this.manager.ready;
    // Persisted engine sessions are resumable, not read-only: re-attach the Host
    // handles before any driver is built, so a conversation that survived a
    // restart can still be prompted (and `session/load`ed) on the same Session.
    await this.restoreBindings();
    const provider = createAcpDriverProvider({
      manager: this.manager,
      lookupBinding: (id: string) => this.bindings.get(id),
      permissionKnobs: (session: HostSession) => this.permissionState.stateOf(session),
      releaseBinding: (binding: Binding) => this.releaseBinding(binding),
      // Driver scope belongs to AgentLoop, whose dependencies do not include approval.
      // Keep service access in this Host's declared context; pass the actual agent unchanged.
      requestApproval: (request: unknown) => this.host.approval.request(request),
      // The driver has no attachment service of its own; the Host resolves the
      // image bytes it already admitted for this Session.
      readImage: (attachment: ImageReference) => this.readImage(attachment),
      subscribe: (binding: Binding, listener: (event: HostEvent) => void) => {
        const id = binding.dshSessionId; const set = this.listeners.get(id) ?? new Set<(event: HostEvent) => void>(); this.listeners.set(id, set); set.add(listener);
        return () => { set.delete(listener); if (!set.size) this.listeners.delete(id); };
      },
      // Diagnostics are appended through this Host's own Session class: a
      // plugin installed beside its own core copy would otherwise reject the Host
      // Session instance and fail the operation the record merely describes.
      runtime: {
        AssistantStreamAccumulator, BlockAssembler, createAssistantMessage, createToolResultMessage,
        appendPluginRecord: this.recordPluginRecord.bind(this),
      },
    } as unknown as AcpDriverDependencies);
    this.host.effect(() => this.host.agents.registerDriver('acp', provider));
    // Exact-model metadata only: the Host resolves declared modalities through
    // `ctx.llm` before admitting an image, and an unregistered provider throws.
    // These routes advertise no models, so the native catalog is unchanged.
    if (typeof this.host.llm?.registerAdapter === 'function') {
      try {
        const metadata = new AcpModelMetadata(this.windows, this.efforts);
        this.host.effect(() => this.host.llm!.registerAdapter([...providers], metadata));
      } catch (error) { await this.recordFailure('register-adapter', error); }
    }
    this.host.on('workspace/session-archived', async (...args: unknown[]) => {
      const { sessionId } = args[0] as { sessionId: string };
      // Only this Host's exact owned handle; detach/tab close is not archival.
      await this.handles.get(sessionId)?.dispose();
    });
    this.host.effect(() => async () => {
      const results = await Promise.allSettled([...this.handles.values()].map((h) => h.dispose()));
      try { await this.manager.close(); } finally {
        const failed = results.filter((r) => r.status === 'rejected');
        if (failed.length) throw new AggregateError(failed.map((r) => (r as PromiseRejectedResult).reason), 'External Agent cleanup failed');
      }
    });
  }
  /**
   * Re-attach Host handles to every persisted engine binding.
   *
   * Archiving is the one explicit end of a conversation: those sessions stay
   * out of the map and therefore stay read-only in the UI. Everything else gets
   * its handle back, because the engine session can be reopened.
   */
  async restoreBindings(): Promise<void> {
    const archived = new Set(this.host.workspaceRegistry?.archivedSessionIds ?? []);
    let handles;
    try { handles = await this.manager.durableHandles({ userId: this.identity.userId, device: this.identity.device }); }
    catch (error) { await this.recordFailure('restore-bindings', error); return; }
    for (const handle of handles) {
      if (!handle || typeof handle.dshSessionId !== 'string' || !handle.dshSessionId) continue;
      if (archived.has(handle.dshSessionId)) continue;
      this.bindings.set(handle.dshSessionId, { ...handle } as unknown as HostBinding);
    }
  }
  async releaseBinding(binding: Binding): Promise<void> {
    if (this.bindings.get(binding.dshSessionId)?.id !== binding.id) return;
    this.releasing.add(binding.dshSessionId);
    try {
      // Dispose every live handle, but only archiving drops the durable mapping:
      // a host restart or any other disposal must not turn the session read-only.
      this.handles.delete(binding.dshSessionId);
      this.listeners.delete(binding.dshSessionId);
      if (new Set(this.host.workspaceRegistry?.archivedSessionIds ?? []).has(binding.dshSessionId)) this.bindings.delete(binding.dshSessionId);
      await this.manager.closeSession({ ...this.identity, id: binding.id });
    } finally { this.releasing.delete(binding.dshSessionId); }
  }
  async configurationChanged(event: HostEvent): Promise<void> {
    const binding = this.bindings.get(event.dshSessionId ?? '');
    // Discovery failures/close must not invalidate their own catalog request.
    // Explicit catalog refresh remains the retry path after official login.
    // A binding being released is disposing its CLI on purpose; its terminal
    // events are cleanup, not an engine failure.
    if (!binding || this.releasing.has(binding.dshSessionId)) return;
    {
      const snapshot = await this.manager.snapshot({ ...this.identity, id: binding.id });
      if (this.bindings.get(event.dshSessionId ?? '') !== binding) return;
      Object.assign(binding, snapshot);
      const agent = this.host.agents.get(binding.dshSessionId);
      if (agent && snapshot.models.currentModelId) {
        const selected: ModelSelection = { execution: 'acp', provider: 'acp:' + binding.engine, model: snapshot.modelId, displayName: snapshot.displayName };
        const current = agent.model.current();
        if (current?.model !== selected.model || current?.displayName !== selected.displayName) agent.session.append('execution/model-confirmed', selected);
      }
    }
    if (['turn_error', 'disconnected'].includes(event.type)) {
      // Only the probe's own failure invalidates the catalogue. Any other
      // conversation dying says nothing about the engine's advertised models,
      // and dropping the probe would spend an extra CLI just to list them again.
      const probe = this.probes.get(event.engine as EngineName);
      if (probe && probe.id === binding.id) { this.probes.delete(event.engine as EngineName); await this.manager.closeSession({ ...this.identity, id: probe.id }); }
    }
    this.host.emit('external-agents/catalog-updated');
  }
  loadCatalogCache(): CatalogCache | null {
    if (!this.catalogCacheFile) return null;
    try {
      const d = JSON.parse(readFileSync(this.catalogCacheFile, 'utf8')) as CatalogCache;
      return d && Array.isArray(d.groups) && Number.isFinite(d.fetchedAt) ? d : null;
    } catch { return null; }
  }
  saveCatalogCache(result: CatalogResult): void {
    if (!this.catalogCacheFile) return;
    const d: CatalogCache = { groups: result.groups, failures: result.failures, fetchedAt: Date.now() };
    this.catalogCache = d;
    try { writeFileSync(this.catalogCacheFile, JSON.stringify(d)); } catch { /* 缓存写入失败不影响目录 */ }
  }
  catalogCacheFresh(): boolean { return this.catalogTtlMs > 0 && this.catalogCache !== null && Date.now() - this.catalogCache.fetchedAt < this.catalogTtlMs; }
  async catalog(): Promise<CatalogResult> {
    // 显式刷新：存在 catalog-refresh 文件时跳过缓存并删除该文件（运维/用户手动触发）。
    let force = false;
    if (this.catalogRefreshFile) { try { if (existsSync(this.catalogRefreshFile)) { unlinkSync(this.catalogRefreshFile); force = true; } } catch { /* 忽略刷新标记读写失败 */ } }
    if (!force && this.catalogCacheFresh() && this.catalogCache) return { groups: this.catalogCache.groups, failures: this.catalogCache.failures };
    if (this.catalogWork) return this.catalogWork;
    this.catalogWork = this.readCatalog().then((result) => { this.saveCatalogCache(result); return result; }).finally(() => { this.catalogWork = null; });
    return this.catalogWork;
  }
  async readCatalog(): Promise<CatalogResult> {
    // Re-read on every catalog refresh: editing the shared policy file then
    // "refresh model list" applies it without restarting the instance.
    this.modelPolicy = resolveModelPolicy(this.config, { log: (message) => this.host.logger.error(message) });
    const groups: CatalogGroup[] = [], failures: CatalogFailure[] = [];
    for (const engine of ['agy', 'copilot'] as const) {
      try {
        let probe = this.probes.get(engine);
        if (!probe) {
          const cwd = resolve(join(this.config.workspaceRoot, 'discovery', engine)); await mkdir(cwd, { recursive: true, mode: 0o700 });
          probe = await this.manager.prepare({ ...this.identity, dshSessionId: 'discovery-' + randomUUID(), engine, cwd });
          if (probe.id) this.probes.set(engine, probe);
        } else probe = await this.manager.snapshot({ ...this.identity, id: probe.id });
        if (probe.state !== 'idle') {
          this.probes.delete(engine);
          await this.manager.closeSession({ ...this.identity, id: probe.id });
          if (probe.state === 'login_required') throw new Error('待登录：请完成此订阅的登录后重新加载模型列表');
          throw new Error('订阅连接已结束，请重新加载模型列表');
        }
        const tiers = effortIds(probe.configOptions ?? []);
        if (tiers.length > 0) this.efforts.set(engine, tiers);
        const models = (probe.models.availableModels ?? []).map((m) => ({ id: m.modelId, name: m.name ?? m.modelId, description: labels[engine] + ' 订阅；切换引擎时新建会话，仅保留可见历史，新引擎不继承上下文' }));
        if (!models.length) throw new Error('此订阅暂无可用模型，请检查登录与订阅状态');
        groups.push({ id: 'acp:' + engine, name: labels[engine], models });
      } catch (error) { await this.recordFailure('catalog:' + engine, error); failures.push({ id: 'acp:' + engine, name: labels[engine], message: subscriptionFailure(error) }); }
    }
    // 探测会话默认保留（与既有预算语义一致）；discoveryIdleMs>0 时在空闲超时后关闭，
    // 释放两个 ACP 子进程（各 200–300MB）；下次刷新模型列表时按需重开。
    if (this.closeDiscoveryAfterRead) {
      for (const timer of this.discoveryTimers.values()) clearTimeout(timer);
      this.discoveryTimers.clear();
      for (const [engine, probe] of [...this.probes]) {
        this.probes.delete(engine);
        try { await this.manager.closeSession({ ...this.identity, id: probe.id }); } catch { /* 关闭失败不影响目录返回 */ }
      }
    } else if (this.discoveryIdleMs > 0) {
      for (const [engine, probe] of [...this.probes]) {
        const timer = this.discoveryTimers.get(engine);
        if (timer) clearTimeout(timer);
        const t = setTimeout(async () => {
          this.discoveryTimers.delete(engine);
          if (this.probes.get(engine)?.id !== probe.id) return;
          this.probes.delete(engine);
          try { await this.manager.closeSession({ ...this.identity, id: probe.id }); } catch { /* 空闲关闭失败忽略 */ }
        }, this.discoveryIdleMs);
        if (typeof t.unref === 'function') t.unref();
        this.discoveryTimers.set(engine, t);
      }
    }
    return { groups, failures };
  }
  handlesSelection(agent: HostAgent, request: { provider: string }): boolean {
    return !!engineFor(request.provider) || this.host.agents.executionOf(agent.session) === 'acp';
  }
  /** Whether the bound engine declared image prompt input for this Session. */
  imageCapable(binding: { initialize?: unknown } | undefined): boolean {
    const initialize = binding?.initialize as { agentCapabilities?: { promptCapabilities?: { image?: boolean } } } | undefined;
    return initialize?.agentCapabilities?.promptCapabilities?.image === true;
  }
  /**
   * Read one durable image as base64 for an ACP prompt.
   *
   * The driver runs outside the attachment service, so the Host resolves the
   * bytes it already admitted; nothing is cached or written to a diagnostic.
   */
  async readImage(attachment: { attachmentId: string }): Promise<{ data: string; mimeType: string }> {
    const store = this.host.get('attachments') as Partial<AttachmentStore> | undefined;
    if (typeof store?.readImage !== 'function') throw new Error('图片附件读取不可用，请仅发送文字内容。');
    const stored = await store.readImage(attachment);
    return { data: Buffer.from(stored.data).toString('base64'), mimeType: stored.ref.mediaType };
  }
  validatePrompt(agent: HostAgent, request: { content: readonly unknown[] }): void {
    if (this.host.agents.executionOf(agent.session) !== 'acp') return;
    const binding = this.bindings.get(agent.id);
    if (!binding) throw new Error('此对话已结束连接，历史记录仍保留，请新建对话继续');
    // Text and image content are accepted. `steer` is accepted too: the driver
    // cancels the active subscription turn and resends the interruption merged
    // with the instruction it interrupted, which is this engine's steering.
    // The web composer uploads images first and sends `{ type: 'file', receiptId }`;
    // the core resolves receipts only after this check, so resolve them here.
    // An unknown receipt is left for the core to reject as FILE_NOT_STAGED.
    const uploads = this.host.get('fileUploads') as { resolve?(agent: HostAgent, receiptId: string): unknown } | undefined;
    const content: unknown[] = [];
    for (const part of request.content) {
      const receiptId = (part as { type?: unknown; receiptId?: unknown } | null)?.type === 'file' ? (part as { receiptId?: unknown }).receiptId : undefined;
      if (typeof receiptId !== 'string' || typeof uploads?.resolve !== 'function') { content.push(part); continue; }
      const staged = uploads.resolve(agent, receiptId);
      if (staged === undefined) return;
      content.push(staged);
    }
    validatePromptContent(content as Parameters<typeof validatePromptContent>[0], { images: this.imageCapable(binding) });
  }
  /**
   * Visible history for a Session that continues this conversation elsewhere.
   */
  inheritedSeed(agent: HostAgent): { length: number; seed: SessionEvent[] } {
    const source = agent.session.snapshotEvents?.() ?? [];
    const { events, inherited } = transplantEvents(source);
    return { length: inherited, seed: inherited === 0 ? [] : buildForkSeed(events, (inherited - 1) as unknown as Parameters<typeof buildForkSeed>[1]) };
  }
  /**
   * Continue one subscription conversation on a native model in a new Session.
   */
  async continueOnNative(agent: HostAgent, request: { provider: string; model: string; reasoningEffort?: string }): Promise<{ selected: Record<string, unknown>; sessionId: string }> {
    const sessionId = 'session-' + randomUUID();
    const cwd = agent.session.header.cwd;
    if (!cwd) throw new Error('会话缺少工作目录');
    const inherited = this.inheritedSeed(agent);
    let created: CreatedAgent | undefined;
    try {
      created = await this.host.agents.create({
        sessionId,
        meta: { cwd, parentSession: agent.id, isSeeded: true },
        inheritedEventCount: inherited.length,
        seed: inherited.seed,
        agentOptions: { provider: request.provider, model: request.model, ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }) },
        setup: async (_ctx, external) => {
          external.session.append('model/selection', { provider: request.provider, model: request.model, ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }) });
        },
      });
      this.handles.set(sessionId, created);
      const workspace = this.host.workspaceRegistry.list().find((w) => w.sessionIds.includes(agent.id));
      if (workspace) await workspace.attachSession(sessionId);
      return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }) }, sessionId };
    } catch (error) {
      if (created) await Promise.resolve().then(() => created!.dispose()).catch(() => { /* dispose 失败不掩盖原始错误 */ });
      this.handles.delete(sessionId);
      await this.recordFailure('select:native:continue', error);
      throw new Error(subscriptionFailure(error));
    }
  }

  /**
   * Append one ACP bookkeeping record through the Host Session it belongs to.
   *
   * A plugin package ships its own peer dependencies, so `appendPluginRecord`
   * may come from a different @deepseek-ai/dsh-session copy than the one that
   * built this Session. That copy reaches a private method of its own class and
   * rejects the Host instance outright ("Receiver must be an instance of class
   * Session"). Such a record describes state; it is never the state itself, so a
   * copy mismatch drops the record and records the reason once.
   */
  recordPluginRecord(session: HostSession, type: string, data: unknown): unknown {
    const append = appendPluginRecord as unknown as (target: unknown, eventType: string, payload: unknown) => unknown;
    try { return append(session, type, data); }
    catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!this.pluginRecordFailure) { this.pluginRecordFailure = failure; void this.recordFailure('plugin-record', failure); }
      return undefined;
    }
  }
  /**
   * Record one failed subscription operation with its redacted first cause.
   *
   * The selector copy is deliberately first-party only, and a Cordis logger
   * exporter is not guaranteed in a deployment, so an opaque failure used to
   * leave no trace at all: `setEffort is not a function` and a real engine
   * outage looked identical and neither was recoverable from the device. One
   * JSONL line per failure keeps the exact stage and cause queryable.
   */
  async recordFailure(stage: string, error: unknown): Promise<void> {
    const message = diagnosticMessage(error);
    this.host.logger.error(`${stage}: ${message}`);
    // A JSON-RPC failure often carries only a code ("Internal error"), so the
    // record keeps the code too: it is the only stable handle on some engines.
    const code = (error as { code?: unknown } | null | undefined)?.code;
    const record = { at: new Date().toISOString(), stage, cause: causeExcerpt(message), ...(code === undefined ? {} : { code: String(code).slice(0, 40) }) };
    try { await appendFile(join(this.config.stateDir, 'diagnostics.jsonl'), JSON.stringify(record) + String.fromCharCode(10), { mode: 0o600 }); }
    catch (writeError) { this.host.logger.error(`diagnostics.jsonl unwritable: ${diagnosticMessage(writeError)}`); }
  }
  /**
   * Apply one reasoning tier without failing the model switch it follows.
   */
  async applyEffort(id: string, effort: string | undefined | null): Promise<string | undefined> {
    if (effort === undefined || effort === null || effort === '') return undefined;
    try { await this.manager.setEffort({ ...this.identity, id }, effort); return effort; }
    catch (error) { await this.recordFailure('apply-effort', error); return undefined; }
  }
  async selectModel(agent: HostAgent, request: { provider: string; model: string; reasoningEffort?: string }): Promise<{ selected?: Record<string, unknown>; sessionId?: string }> {
    if (agent.status !== 'idle') throw new Error('请先停止当前回合再切换模型');
    const engine = engineFor(request.provider);
    if (!engine) {
      // Native target: the durable binding cannot change inside one Session, so a
      // fresh native Session inherits the conversation and the client switches to
      // it silently. A native Session selecting a native model keeps using the
      // core path.
      if (this.host.agents.executionOf(agent.session) !== 'acp') throw new Error('切换到其他订阅请新建对话；当前对话及上下文仍保留');
      return this.continueOnNative(agent, request);
    }
    let binding = this.bindings.get(agent.id);
    if (binding && binding.engine === engine) {
      const current = binding;
      return agent.runMaintenance(async () => {
        let stage = 'switch-model';
        try {
          const previousModel = current.modelId;
          const confirmed = await this.manager.setModel({ ...this.identity, id: current.id, modelId: request.model });
          Object.assign(current, confirmed);
          // 思考档位是独立 config option（agy: thought_level / copilot: reasoning_effort），
          // 与模型切换分开下发；max 引擎不支持时降级到 xhigh。
          stage = 'apply-effort';
          const effort = await this.applyEffort(current.id, request.reasoningEffort);
          // A tier the engine refused must not be reported as confirmed. It only
          // fails the whole operation when the model itself did not change.
          if (request.reasoningEffort !== undefined && effort === undefined && confirmed.modelId === previousModel) throw new Error(`Reasoning effort "${request.reasoningEffort}" was not applied by this engine`);
          const selected: ModelSelection = { execution: 'acp', provider: request.provider, model: confirmed.modelId, displayName: confirmed.displayName, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
          agent.session.append('execution/model-confirmed', selected);
          return { selected: selected as unknown as Record<string, unknown> };
        } catch (error) { await this.recordFailure('select:' + engine + ':' + stage, error); throw new Error(subscriptionFailure(error)); }
      });
    }
    // A new full Agent owns the chosen engine. The preceding conversation is
    // inherited as visible history rather than copied as hidden context.
    const sessionId = 'session-' + randomUUID();
    const cwd = agent.session.header.cwd;
    if (!cwd) throw new Error('会话缺少工作目录');
    const inherited = this.inheritedSeed(agent);
    let created: CreatedAgent | undefined;
    let newPreparedId: string | undefined;
    let stage = 'create-engine-session';
    try {
      const prepared = await this.manager.create({ ...this.identity, dshSessionId: sessionId, engine, cwd });
      newPreparedId = prepared.id;
      stage = 'switch-model';
      binding = await this.manager.setModel({ ...this.identity, id: prepared.id, modelId: request.model });
      stage = 'apply-effort';
      const effort = await this.applyEffort(prepared.id, request.reasoningEffort);
      stage = 'bind-host-session';
      this.bindings.set(sessionId, binding);
      const selected: ModelSelection = { execution: 'acp', provider: request.provider, model: binding.modelId, displayName: binding.displayName, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      created = await this.host.agents.create({
        sessionId,
        meta: { cwd, parentSession: agent.id, isSeeded: true },
        inheritedEventCount: inherited.length,
        seed: inherited.seed,
        agentOptions: { execution: 'acp', provider: request.provider, model: binding.modelId },
        setup: async (_ctx, external) => {
          this.recordPluginRecord(external.session, 'plugin:acp/session-bound', { engine, externalSessionId: binding!.acpSessionId, userId: this.identity.userId, device: this.identity.device, cwd, sourceSessionId: agent.id, recovery: 'resumable' });
          external.session.append('execution/model-confirmed', selected);
        },
      });
      this.handles.set(sessionId, created);
      stage = 'attach-workspace';
      const workspace = this.host.workspaceRegistry.list().find((w) => w.sessionIds.includes(agent.id));
      if (workspace) await workspace.attachSession(sessionId);
      return { selected: selected as unknown as Record<string, unknown>, sessionId };
    } catch (error) {
      const cleanup: Promise<unknown>[] = [];
      if (created) cleanup.push(Promise.resolve().then(() => created!.dispose()));
      if (newPreparedId) cleanup.push(Promise.resolve().then(() => this.manager.closeSession({ ...this.identity, id: newPreparedId! })));
      await Promise.allSettled(cleanup);
      this.handles.delete(sessionId);
      this.bindings.delete(sessionId);
      this.listeners.delete(sessionId);
      await this.recordFailure('select:' + engine + ':' + stage, error);
      throw new Error(subscriptionFailure(error));
    }
  }
}
export const name = 'dsh-acp';
export const inject = MainChatAcp.inject;
export function apply(ctx: Context, config: AcpConfig): void {
  (ctx as unknown as { plugin(plugin: unknown, config?: unknown): void }).plugin(MainChatAcp, config);
}
