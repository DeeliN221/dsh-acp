import { Service } from '@deepseek-ai/cordis';
import type { Context } from '@deepseek-ai/cordis';
import * as sessionRuntime from '@deepseek-ai/dsh-session';
import { buildForkSeed } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { transplantEvents, hasConversationHistory, extractSetupEvents } from './history.ts';
import {
  NATIVE_HANDOFF_HEADER, artifactPaths, buildHandoffDigest, handoffFileName, handoffMessages, renderHandoffTranscript,
  transcriptEntries, writeHandoffTranscript,
} from './handoff.ts';
import {
  AssistantStreamAccumulator, BlockAssembler, LlmAdapter, createAssistantMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm';
import type { LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import { UnifiedManager } from './unified-manager.ts';
import type { Binding, HostEvent, SessionView } from './unified-manager.ts';
import { DaemonManagerClient } from './daemon-client.ts';
import type { DaemonActiveTurn } from './daemon-protocol.ts';
import { currentEffort, effortTiers, setModelPolicy, parseModelPolicyFile, activeModelPolicy, allowedModel } from './engines.ts';
import type { EffortTier } from './engines.ts';
import { createAcpDriverProvider } from './acp-driver.ts';
import type { AcpBinding, AcpDriverDependencies, AcpFileAttachmentRef } from './acp-driver.ts';
import { validatePromptContent } from './acp-driver.ts';
import { registerAcpWorker } from './acp-worker.ts';
import type { AcpWorkerRegistryContext } from './acp-worker.ts';
import { createNativeBridge } from './native-bridge.ts';
import type { NativeBridge, NativeBridgeRequest, NativeBridgeToolResult } from './native-bridge.ts';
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
  /** Idle timeout (ms) before suspending a used CLI session (default 10 min; 0 disables). */
  sessionIdleMs?: number;
  /** Idle timeout (ms) before suspending an unused blank CLI session (default 90s; 0 disables). */
  blankSessionIdleMs?: number;
  /** LRU-evict oldest idle CLI session when `maxSessions` is reached (default true). */
  evictIdle?: boolean;
  /** Grace window (ms) between SIGTERM and SIGKILL when reaping CLI process groups. */
  killGraceMs?: number;
  /** Brief yield (ms) after session creation so `api-session/added` flushes before RPC return. */
  publishFlushMs?: number;
  /** Optional Unix domain socket path of an external `dsh-acp` daemon that outlives DSH restarts. */
  daemonSocket?: string;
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
  header: { cwd?: string; isSeeded?: boolean };
  append(type: string, data: unknown, options?: unknown): unknown;
  appendPluginRecord?(type: `plugin:${string}`, data: unknown): unknown;
  eventAt?(seq: number): SessionEvent | undefined;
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
  /** The unpublished/live Agent context; present on real Host Agents, absent in doubles. */
  readonly ctx?: unknown;
  runMaintenance<T>(fn: () => Promise<T>): Promise<T>;
  readonly inbox?: { readonly nextStep: ReadonlyArray<{ readonly id: string }> };
  /** Queue model-facing context for the next prompt without waking the agent. */
  inject?(message: RelayMessage): void;
  reattachTurn?(options?: { readonly turnId?: number; readonly afterSeq?: number }): Promise<boolean>;
}

/** One model-facing context message injected into a native continuation. */
interface RelayMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>;
  readonly source: { readonly kind: 'handoff'; readonly form: 'digest' };
}

/** A native continuation's digest and the information recorded for diagnostics. */
interface RelayNotice {
  readonly message: RelayMessage;
  readonly diagnostic: Readonly<Record<string, unknown>>;
}

interface CreatedAgent { session: HostSession; agent?: HostAgent; dispose(): Promise<void> }

interface AgentsService {
  registerDriver(kind: string, provider: unknown): unknown;
  executionOf(session: HostSession): string | undefined;
  get(sessionId: string): HostAgent | undefined;
  create(options: {
    sessionId: string;
    meta: { cwd: string; parentSession?: string; isSeeded: boolean };
    inheritedEventCount: number;
    seed: SessionEvent[];
    agentOptions: Record<string, unknown>;
    setup?: (ctx: Context, agent: { session: HostSession }) => void | Promise<void>;
  }): Promise<CreatedAgent>;
  resume?(options: {
    resumeSessionId: string;
    agentOptions: Record<string, unknown>;
  }): Promise<CreatedAgent>;
}

interface NativeModelSelection { provider: string; model: string; reasoningEffort?: string }

interface SessionController {
  create(request: { sessionId: string } & ({ workspaceId: string } | { cwd: string })): Promise<{ sessionId: string }>;
  selectModel(request: NativeModelSelection & { sessionId: string }): Promise<{ selected: Record<string, unknown> }>;
  /** Whether this Host materializes a recorded engine choice on the next prompt. */
  readonly externalPromptHandoff?: boolean;
  /** Session summaries the reuse path reads for a switch source's blankness. */
  list?(
    request: Record<string, never>,
    signal?: AbortSignal,
  ): Promise<{ items: ReadonlyArray<{ sessionId: string; blank?: boolean }> }>;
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
  /** Client-visible projection values by key; absent on older Hosts. */
  snapshot?(session: HostSession, keys?: readonly string[]): { readonly values: Readonly<Record<string, unknown>> } | undefined;
}

interface WorkspaceEntry { id: string; sessionIds: string[]; attachSession(id: string): Promise<void> }

interface WorkspaceRegistry {
  list(): WorkspaceEntry[];
  readonly archivedSessionIds?: readonly string[];
  archiveSession?(sessionId: string): Promise<void>;
  unarchiveSession?(sessionId: string): Promise<void>;
}

interface LlmService {
  isModelInCatalog(provider: string, model: string): Promise<boolean>;
  resolveCallConfig(selection: NativeModelSelection): Promise<unknown>;
  registerAdapter(providers: readonly string[], adapter: LlmAdapter): unknown;
}

interface AttachmentStore {
  readImage(attachment: { attachmentId: string }): Promise<{ data: Uint8Array; ref: { mediaType: string } }>;
  fileHostPath?(attachment: AcpFileAttachmentRef): string | undefined;
}

interface AuthorizedActivationResult {
  output: ReadonlyArray<{ type: string; text?: string }>;
  stopReason: string;
}

interface AuthorizedActivation {
  result: Promise<AuthorizedActivationResult>;
  dispose(): Promise<void>;
}

interface NativeSubagentsService {
  startAuthorizedActivation(name: string, request: {
    provider: string;
    model: { provider: string; model: string };
    parent: HostAgent;
    prompt: Array<{ type: 'text'; text: string }>;
    signal: AbortSignal;
    label: string;
  }): Promise<AuthorizedActivation>;
  listAuthorizedModels(name: string, request: {
    parent: HostAgent;
    signal: AbortSignal;
    provider?: string;
    model?: string;
  }): Promise<string>;
}

/** DSH agent preset registry subset used to align an ACP Session with a native one. */
interface AgentPresetService {
  resolve(id?: string): Promise<{ readonly id: string; readonly broken?: string }>;
  mount(ctx: Context, id?: string): Promise<{ readonly id: string }>;
  presetForSession?(session: HostSession): string | null;
  composedPreset?(ctx: Context): string | undefined;
}

/** One DSH tool-result content block as the bridge read model sees it. */
interface ToolContentBlock {
  readonly type?: unknown;
  readonly text?: unknown;
}

/** One settled DSH tool call as the bridge read model sees it. */
interface ToolCallOutcome {
  readonly callId?: string;
  readonly result?: {
    readonly isError?: boolean;
    readonly content?: readonly ToolContentBlock[];
  };
}

/** DSH ToolsService subset used by the native bridge. */
interface ToolsServiceLike {
  get?(name: string, scope?: unknown): unknown;
  execute(input: {
    readonly calls: readonly { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }[];
    readonly signal: AbortSignal;
    readonly agent?: HostAgent;
  }): Promise<{ readonly results?: readonly ToolCallOutcome[] }>;
}

interface HostContext {
  agents: AgentsService;
  approval: ApprovalService;
  sessionProjections: SessionProjections;
  workspaceRegistry: WorkspaceRegistry;
  llm?: LlmService;
  logger: { error(message: string): void };
  get(name: string, strict?: boolean): unknown;
  effect(fn: () => unknown): unknown;
  on(event: string, cb: (...args: unknown[]) => unknown): unknown;
  emit(event: string, ...args: unknown[]): void;
}

/** A durable binding plus the snapshot fields merged onto it at runtime. */
interface HostBinding extends Omit<Binding, 'cwd'> {
  cwd?: string;
  state?: string;
  initialize?: unknown;
  acpSessionId?: string;
}

interface ModelReasoning {
  efforts: EffortTier[];
  defaultEffort?: string;
}

interface ModelEntry {
  id: string;
  name: string;
  description: string;
  /** Tier options the engine advertises for its models, shown in the Host picker. */
  reasoning?: ModelReasoning;
  /** Display tag beside the name; the Host never routes by it. */
  badge?: { text: string | Record<string, string>; tone: 'neutral' | 'info' | 'success' | 'warning' };
}

interface CatalogGroup { id: string; name: string; models: ModelEntry[] }

interface CatalogFailure { id: string; name: string; message: string }

interface CatalogResult { groups: CatalogGroup[]; failures: CatalogFailure[] }

interface CatalogCache {
  version?: number;
  groups: CatalogGroup[];
  failures: CatalogFailure[];
  fetchedAt: number;
  capabilities?: Partial<Record<EngineName, unknown>>;
  efforts?: Partial<Record<EngineName, string[]>>;
}
/** Bumped when the cached catalog gains fields readers must not miss. */
const CATALOG_CACHE_VERSION = 2;

interface ImageReference { attachmentId: string }

const engineFor = (provider: string): EngineName | undefined =>
  ({ 'acp:agy': 'agy', 'acp:copilot': 'copilot' } as Record<string, EngineName | undefined>)[provider];
const labels: Record<EngineName, string> = { agy: 'Google Antigravity', copilot: 'GitHub Copilot' };
const providers: readonly string[] = Object.freeze(['acp:agy', 'acp:copilot']);
/**
 * Display tag every engine model carries in the shared model catalog.
 *
 * One selector lists Magpie routes and engine models together, but an engine
 * model cannot run in the Session that picks it — it opens an engine Session.
 * The tag keeps that visible before the selection, not only after a failure.
 */
const engineBadge: ModelEntry['badge'] = Object.freeze({
  text: Object.freeze({ en: 'ACP engine', zh: 'ACP 引擎' }),
  tone: 'info' as const,
});

/**
 * Stable failure codes for a model selection this Host refuses.
 *
 * A model switch is the single place where an ordinary Session and an engine
 * Session meet: an ACP model cannot be executed by the Session that asked for
 * it, so the selection either opens a replacement Session the caller adopts or
 * it fails. A failure that carries no code reaches the caller as text only, and
 * every channel that maps codes (the browser picker, the IM channel) degrades
 * it to a generic "模型切换失败，请稍后重试。" with nothing to act on.
 *
 * The codes travel as a structurally marked Remote failure (see
 * `@deepseek-ai/dsh-typert-protocol`'s `remoteErrorOf`): the Host core rethrows
 * such a failure unchanged, so the browser renders `code: message` and a
 * channel client can branch on the code instead of the copy.
 */
export const AcpSelectionCode = Object.freeze({
  /** A turn is running, so the engine binding cannot change yet. */
  busy: 'acp/selection-busy',
  /** The Session cannot execute an engine model at all. */
  requiresEngineSession: 'acp/model-requires-engine-session',
  /** The engine does not advertise this model (visibility policy or login). */
  modelUnavailable: 'acp/model-unavailable',
  /** The engine CLI could not be started, bound to, or switched. */
  engineUnavailable: 'acp/engine-unavailable',
  /** A deferred engine switch cannot carry the message's attachments. */
  attachmentBlocked: 'acp/switch-attachment',
});
/** One declared selection failure code. */
export type AcpSelectionFailureCode = typeof AcpSelectionCode[keyof typeof AcpSelectionCode];

/**
 * Build one selection failure the Host core and every client keep verbatim.
 *
 * The message is user-facing on its own: the IM channel renders an unmapped
 * code with its own copy, so the actionable sentence must survive in the text
 * too. Details stay JSON-safe because they cross the wire unchanged.
 * @param code - stable code from {@link AcpSelectionCode}.
 * @param message - actionable copy for a person reading the failure.
 * @param details - route and stage the client may log or map.
 * @returns the marked error, ready to throw.
 */
function acpSelectionFailure(code: AcpSelectionFailureCode, message: string, details: Readonly<Record<string, unknown>>): Error {
  const error = new Error(message);
  // Structural marker, never instanceof: a Host-side plugin and the core may
  // run different copies of the protocol package.
  Object.assign(error, { name: 'RemoteError', isDSHRemoteError: true, code, details });
  return error;
}

/** Whether a caught failure already carries a declared selection code. */
export function isAcpSelectionFailure(error: unknown): boolean {
  const failure = error as { isDSHRemoteError?: unknown; code?: unknown } | null | undefined;
  return failure?.isDSHRemoteError === true && typeof failure.code === 'string';
}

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
  declare nativeBridges: Map<string, NativeBridge>;
  declare workerDisposer: (() => Promise<void>) | undefined;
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
  declare engineCapabilities: Map<EngineName, unknown>;
  declare warmups: Map<string, Promise<void>>;
  /** One in-flight deferred handoff per source Session: concurrent prompts share its target. */
  declare handoffs: Map<string, Promise<{ agent: HostAgent; sessionId: string } | undefined>>;
  declare publishFlushMs: number;
  declare permissionState: { stateOf(session: HostSession): PermissionKnobs };
  declare manager: UnifiedManager & Partial<Pick<DaemonManagerClient, 'persistentDaemon' | 'activeTurns' | 'replayTurn' | 'ackTurn' | 'reloadPolicy' | 'setMcpServers'>>;
  declare reattaching: Set<string>;

  private get host(): HostContext { return this.ctx as unknown as HostContext; }

  constructor(ctx: Context, config: AcpConfig) {
    super(ctx, 'externalAgents');
    if (!config?.ownerIdentity?.userId || !config.ownerIdentity.device) throw new Error('Explicit ownerIdentity required');
    this.identity = Object.freeze({ userId: String(config.ownerIdentity.userId), device: String(config.ownerIdentity.device) });
    this.config = config;
    // Visibility policy lives in the profile config (never in this package), so a
    // new build of the plugin cannot silently reset it.
    this.modelPolicy = resolveModelPolicy(config, { log: (message) => this.host.logger.error(message) });
    this.listeners = new Map(); this.bindings = new Map(); this.releasing = new Set(); this.handles = new Map(); this.nativeBridges = new Map(); this.workerDisposer = undefined; this.probes = new Map(); this.catalogWork = null;
    this.warmups = new Map();
    this.handoffs = new Map();
    this.reattaching = new Set();
    // 模型目录缓存：轮询只读缓存，只有缓存过期（或显式刷新）才重读 ACP 探测。
    this.catalogTtlMs = Number(config?.catalogTtlMs ?? 0);
    this.closeDiscoveryAfterRead = Boolean(config?.closeDiscoveryAfterRead ?? false);
    this.catalogCacheFile = config?.stateDir ? join(config.stateDir, 'catalog.json') : null;
    this.catalogRefreshFile = config?.stateDir ? join(config.stateDir, 'catalog-refresh') : null;
    this.catalogCache = this.loadCatalogCache();
    this.discoveryTimers = new Map(); this.discoveryIdleMs = Number(config?.discoveryIdleMs ?? 0);
    this.publishFlushMs = Math.max(0, Number(config?.publishFlushMs ?? 30));
    // First cross-copy plugin-record failure, reported once instead of per record.
    this.pluginRecordFailure = null;
    // Engine-reported context capacity, per engine, learned from `usage_update.size`.
    this.windows = new Map();
    // Reasoning-effort tiers each engine advertised on its last probe.
    this.efforts = new Map();
    // Negotiated initialize capabilities cached per engine so deferred bindings know image support immediately.
    this.engineCapabilities = new Map();
    if (this.catalogCache?.capabilities) {
      for (const [engine, caps] of Object.entries(this.catalogCache.capabilities)) {
        if (caps !== undefined) this.engineCapabilities.set(engine as EngineName, caps);
      }
    }
    if (this.catalogCache?.efforts) {
      for (const [engine, tiers] of Object.entries(this.catalogCache.efforts)) {
        if (Array.isArray(tiers) && tiers.length > 0) this.efforts.set(engine as EngineName, tiers);
      }
    }
    const onEvent = (event: HostEvent) => {
      // ACP reports the live context capacity instead of a model request header;
      // remember it for exact-model metadata as soon as the engine advertises it.
      if (event.type === 'session_update' && event.data.sessionUpdate === 'usage_update') {
        const size = Number(event.data.size);
        if (Number.isFinite(size) && size > 0 && event.engine) this.windows.set(event.engine as EngineName, Math.round(size));
      }
      if (event.type === 'initialized' && event.engine) {
        this.engineCapabilities.set(event.engine as EngineName, event.data);
        const binding = this.bindings.get(event.dshSessionId ?? '');
        if (binding && binding.id === event.id) binding.initialize = event.data;
      }
      if (event.type === 'session_suspended') {
        const binding = this.bindings.get(event.dshSessionId ?? '');
        if (binding && binding.id === event.id) binding.state = 'suspended';
      }
      if (event.type === 'session_ready' || event.type === 'session_resumed') {
        const binding = this.bindings.get(event.dshSessionId ?? '');
        if (binding && binding.id === event.id) {
          binding.state = 'idle';
          if (typeof event.data.sessionId === 'string') binding.acpSessionId = event.data.sessionId;
        }
      }
      for (const listener of this.listeners.get(event.dshSessionId ?? '') ?? []) listener(event);
      if ((event.type === 'session_update' && event.data.sessionUpdate === 'config_option_update') || ['turn_error', 'disconnected'].includes(event.type)) {
        queueMicrotask(() => { void this.configurationChanged(event).catch((error: unknown) => { this.host.logger.error(String(error)); }); });
      }
    };
    // Approval holds as long as a person may plausibly be away from the page;
    // a short TTL used to turn an unanswered prompt into a cancelled turn.
    this.manager = (typeof config.daemonSocket === 'string' && config.daemonSocket.length > 0
      ? new DaemonManagerClient({
        socketPath: config.daemonSocket,
        onEvent,
        onReconnect: () => { void this.reattachActiveTurns(); },
      })
      : new UnifiedManager({
        ...config,
        permissionTtlMs: config.permissionTtlMs ?? 1800000,
        cancelGraceMs: config.cancelGraceMs ?? 30000,
        sessionIdleMs: config.sessionIdleMs ?? 600000,
        blankSessionIdleMs: config.blankSessionIdleMs ?? 90000,
        evictIdle: config.evictIdle ?? true,
        killGraceMs: config.killGraceMs ?? 1500,
        onEvent,
      })) as MainChatAcp['manager'];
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
      persistentDaemon: Boolean(this.config.daemonSocket),
      lookupBinding: (id: string) => this.bindings.get(id),
      permissionKnobs: (session: HostSession) => this.permissionState.stateOf(session),
      releaseBinding: (binding: Binding) => this.releaseBinding(binding),
      // Driver scope belongs to AgentLoop, whose dependencies do not include approval.
      // Keep service access in this Host's declared context; pass the actual agent unchanged.
      askQuestions: (request: Parameters<NonNullable<AcpDriverDependencies['askQuestions']>>[0]) => {
        const service = this.host.get('userQuestions', false) as { ask: NonNullable<AcpDriverDependencies['askQuestions']> } | undefined;
        return service?.ask(request);
      },
      requestApproval: (request: unknown) => this.host.approval.request(request),
      // The driver has no attachment service of its own; the Host resolves the
      // image bytes and read-only file paths it already admitted for this Session.
      readImage: (attachment: ImageReference) => this.readImage(attachment),
      resolveFilePath: (attachment: AcpFileAttachmentRef) => this.resolveFilePath(attachment),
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
      // A rebuilt engine reads the exported transcript by path when its digest is
      // not enough; diagnostics also land in diagnostics.jsonl because a Session
      // plugin record can be rejected by a peer-copied core (see recordPluginRecord).
      handoffRoot: this.config.stateDir,
      recordDiagnostic: (kind: string, detail: Readonly<Record<string, unknown>>) => this.recordDiagnostic(kind, detail),
      skillTool: (sessionId: string) => this.dshSkillToolName(sessionId),
      beforePrompt: (binding: AcpBinding, signal: AbortSignal) => this.beforeAcpPrompt(binding, signal),
    } as unknown as AcpDriverDependencies);
    this.host.effect(() => this.host.agents.registerDriver('acp', provider));
    if (this.config.daemonSocket) {
      queueMicrotask(() => { void this.reattachActiveTurns(); });
    }
    // Exact-model metadata only: the Host resolves declared modalities through
    // `ctx.llm` before admitting an image, and an unregistered provider throws.
    // These routes advertise no models, so the native catalog is unchanged.
    if (typeof this.host.llm?.registerAdapter === 'function') {
      try {
        const metadata = new AcpModelMetadata(this.windows, this.efforts);
        this.host.effect(() => this.host.llm!.registerAdapter([...providers], metadata));
      } catch (error) { await this.recordFailure('register-adapter', error); }
    }
    this.host.on('agent/created', async (payload: unknown) => {
      const { agent, source } = payload as { agent: HostAgent; source: string };
      if (this.host.agents.executionOf(agent.session) === 'acp') {
        await this.alignEnginePreset(agent);
        return;
      }
      if (source !== 'resume') return;
      try { this.restoreNativeHandoff(agent); }
      catch (error) { await this.recordFailure('continue-on-native:restore-context', error); }
    });
    this.host.on('workspace/session-archived', async (...args: unknown[]) => {
      const { sessionId } = args[0] as { sessionId: string };
      // Release both in-process handles and restored post-restart bindings on archive.
      const handle = this.handles.get(sessionId);
      if (handle) await handle.dispose();
      const binding = this.bindings.get(sessionId);
      if (binding) await this.releaseBinding(binding as unknown as Binding);
    });
    const subagents = this.host.get('subagents', false) as (AcpWorkerRegistryContext['subagents'] & NativeSubagentsService) | undefined;
    if (subagents && typeof subagents.registerProvider === 'function'
      && typeof subagents.startAuthorizedActivation === 'function'
      && typeof subagents.listAuthorizedModels === 'function') {
      this.host.effect(() => {
        const dispose = registerAcpWorker({ subagents }, {
          manager: this.manager,
          identity: this.identity,
          workspaceRoot: this.config.workspaceRoot,
          authorize: (parent, parentSessionId) => {
            if (parent.id !== parentSessionId || this.host.agents.get(parent.id) !== parent) {
              throw new Error('ACP worker parent is not a live Host Agent');
            }
          },
          subscribe: (sessionId, listener) => {
            const set = this.listeners.get(sessionId) ?? new Set<(event: HostEvent) => void>();
            this.listeners.set(sessionId, set);
            set.add(listener);
            return () => { set.delete(listener); if (set.size === 0) this.listeners.delete(sessionId); };
          },
          permissionKnobs: (parent) => {
            const agent = this.host.agents.get(parent.id);
            return agent ? this.permissionState.stateOf(agent.session) : undefined;
          },
          requestApproval: (request) => this.host.approval.request(request),
        });
        this.workerDisposer = dispose;
        return async () => {
          await dispose();
          if (this.workerDisposer === dispose) this.workerDisposer = undefined;
        };
      });
    }
    this.host.effect(() => async () => {
      for (const timer of this.discoveryTimers.values()) clearTimeout(timer);
      this.discoveryTimers.clear();
      const workerResults = await Promise.allSettled(this.workerDisposer ? [this.workerDisposer()] : []);
      const results = await Promise.allSettled([...this.handles.values()].map((h) => h.dispose()));
      const bridgeResults = await Promise.allSettled([...this.nativeBridges.keys()].map((id) => this.disposeNativeBridge(id)));
      try { await this.manager.close(); } finally {
        const failed = [...workerResults, ...results, ...bridgeResults].filter((r) => r.status === 'rejected');
        if (failed.length) throw new AggregateError(failed.map((r) => (r as PromiseRejectedResult).reason), 'External Agent cleanup failed');
      }
    });
  }
  /** Create or reuse the short-lived native delegation endpoint for one ACP Session. */
  private async bridgeFor(sessionId: string, engine: EngineName): Promise<NativeBridge | undefined> {
    const existing = this.nativeBridges.get(sessionId);
    const initialization = this.engineCapabilities.get(engine) as { agentCapabilities?: { mcpCapabilities?: { http?: boolean } } } | undefined;
    if (initialization && initialization.agentCapabilities?.mcpCapabilities?.http !== true) return undefined;
    if (existing) return existing;
    const subagents = this.host.get('subagents', false) as NativeSubagentsService | undefined;
    const tools = this.host.get('tools', false) as ToolsServiceLike | undefined;
    const canSubagents = typeof subagents?.startAuthorizedActivation === 'function'
      && typeof subagents.listAuthorizedModels === 'function';
    const canSkills = typeof tools?.execute === 'function';
    if (typeof this.manager.setMcpServers !== 'function' || (!canSubagents && !canSkills)) return undefined;
    const bridge = await createNativeBridge({
      parent: { agentId: sessionId, sessionId },
      ...(canSubagents ? {
        start: async (request: NativeBridgeRequest) => {
          const parent = this.host.agents.get(sessionId);
          if (!parent || parent.id !== sessionId || this.nativeBridges.get(sessionId) !== bridge) {
            throw new Error('Native bridge parent session is no longer active');
          }
          const activation = await subagents.startAuthorizedActivation('subagent', {
            provider: 'spawn',
            model: { provider: request.provider, model: request.model },
            parent,
            prompt: [{ type: 'text', text: request.task }],
            signal: request.signal,
            label: request.task.trim().slice(0, 80) || 'Native subagent',
          });
          return {
            result: activation.result.then((result) => {
              if (result.stopReason !== 'completed') throw new Error('Native subagent did not complete successfully');
              const text = result.output.filter((block) => block.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text ?? '').join('');
              const truncation = '\n[结果已截断：超过 32,000 字符]';
              return { text: text.length > 32_000 ? text.slice(0, 32_000 - truncation.length) + truncation : text };
            }),
            dispose: () => activation.dispose(),
          };
        },
        listRoutes: (request) => {
          const parent = this.host.agents.get(sessionId);
          if (!parent || parent.id !== sessionId || this.nativeBridges.get(sessionId) !== bridge) {
            throw new Error('Native bridge parent session is no longer active');
          }
          return subagents.listAuthorizedModels('subagent', { parent, ...request });
        },
      } : {}),
      ...(canSkills ? {
        loadSkill: async (request) => {
          const parent = this.host.agents.get(sessionId);
          if (!parent || parent.id !== sessionId || this.nativeBridges.get(sessionId) !== bridge) {
            throw new Error('Native bridge parent session is no longer active');
          }
          return this.loadDshSkill(parent, request.name, request.signal);
        },
      } : {}),
      report: (diagnostic) => this.recordDiagnostic(`native-bridge:${diagnostic.kind}`, {
        sessionId,
        cause: causeExcerpt(diagnosticMessage(diagnostic.cause)),
      }),
    });
    this.nativeBridges.set(sessionId, bridge);
    return bridge;
  }

  /** Execute the session's own DSH `skill` tool for the external engine's MCP bridge. */
  private async loadDshSkill(parent: HostAgent, name: string, signal: AbortSignal): Promise<NativeBridgeToolResult> {
    const tools = this.host.get('tools', false) as ToolsServiceLike | undefined;
    if (typeof tools?.execute !== 'function') return { error: 'DSH skill loading is unavailable.' };
    const callId = `dsh-skill-${randomUUID()}`;
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'skill', arguments: JSON.stringify({ name }) }],
      signal,
      agent: parent,
    });
    const outcome = batch.results?.find(result => result.callId === callId) ?? batch.results?.[0];
    if (outcome === undefined) return { error: 'DSH skill loading returned no result.' };
    const content = Array.isArray(outcome.result?.content) ? outcome.result.content : [];
    const text = content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text as string)
      .join('\n');
    if (outcome.result?.isError === true) return { error: text.trim() || 'DSH skill loading failed.' };
    if (text.trim().length === 0) return { error: 'DSH skill loading returned no instructions.' };
    return { text: text.replaceAll('`skill` tool', '`dsh_skill` tool') };
  }

  /** Name of the DSH skill loader the external engine can actually call for this Session. */
  private dshSkillToolName(sessionId: string): string | undefined {
    const bridge = this.nativeBridges.get(sessionId);
    if (bridge?.skillTool === undefined) return undefined;
    const parent = this.host.agents.get(sessionId);
    if (!parent) return undefined;
    const tools = this.host.get('tools', false) as ToolsServiceLike | undefined;
    if (typeof tools?.get !== 'function') return undefined;
    try {
      return tools.get('skill', parent) === undefined ? undefined : bridge.skillTool;
    } catch {
      return undefined;
    }
  }

  /** Refresh ephemeral MCP credentials before an ACP prompt after Host recovery. */
  private async beforeAcpPrompt(binding: AcpBinding, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (binding.engine !== 'agy' && binding.engine !== 'copilot') return;
    const bridge = await this.bridgeFor(binding.dshSessionId, binding.engine);
    if (!bridge) return;
    const servers = [{
      type: 'http' as const,
      name: 'dsh-native-subagents',
      url: bridge.url,
      headers: [{ name: 'Authorization', value: bridge.authorization }],
    }];
    await this.manager.setMcpServers({
      ...this.identity,
      id: binding.id,
      dshSessionId: binding.dshSessionId,
      mcpServers: servers,
    });
    signal.throwIfAborted();
  }

  private async disposeNativeBridge(sessionId: string): Promise<void> {
    const bridge = this.nativeBridges.get(sessionId);
    if (!bridge) return;
    this.nativeBridges.delete(sessionId);
    await bridge.dispose();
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
      if (handle.dshSessionId.startsWith('acp-worker-')) continue;
      if (archived.has(handle.dshSessionId)) continue;
      if (handle.initialize !== undefined && (handle.engine === 'agy' || handle.engine === 'copilot')) {
        this.engineCapabilities.set(handle.engine, handle.initialize);
      }
      this.bindings.set(handle.dshSessionId, { ...handle } as unknown as HostBinding);
    }
  }
  /**
   * Re-attach live or recently-completed daemon turns after a DSH restart so
   * in-flight ACP conversations continue seamlessly with zero lost output.
   */
  async reattachActiveTurns(): Promise<void> {
    if (!('activeTurns' in this.manager) || typeof this.manager.activeTurns !== 'function') return;
    let turns: DaemonActiveTurn[];
    try { turns = await this.manager.activeTurns(this.identity); }
    catch (error) { await this.recordFailure('reattach-active-turns', error); return; }
    const archived = new Set(this.host.workspaceRegistry?.archivedSessionIds ?? []);
    for (const turn of turns) {
      const sid = turn.dshSessionId;
      if (!sid || archived.has(sid) || this.reattaching.has(sid)) continue;
      const binding = this.bindings.get(sid);
      if (!binding || binding.id !== turn.id) continue;
      this.reattaching.add(sid);
      void (async () => {
        try {
          let agent = this.host.agents.get(sid);
          if (!agent && typeof this.host.agents.resume === 'function') {
            const resumed = await this.host.agents.resume({
              resumeSessionId: sid,
              agentOptions: {
                execution: 'acp',
                provider: 'acp:' + binding.engine,
                ...(binding.modelId ? { model: binding.modelId } : {}),
              },
            });
            this.handles.set(sid, resumed);
            agent = resumed.agent ?? this.host.agents.get(sid);
          }
          await agent?.reattachTurn?.({ turnId: turn.turnId });
        } catch (error) {
          await this.recordFailure('reattach:' + binding.engine, error);
        } finally {
          this.reattaching.delete(sid);
        }
      })();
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
    } finally {
      try { await this.disposeNativeBridge(binding.dshSessionId); }
      finally { this.releasing.delete(binding.dshSessionId); }
    }
  }
  async configurationChanged(event: HostEvent): Promise<void> {
    const binding = this.bindings.get(event.dshSessionId ?? '');
    // Discovery failures/close must not invalidate their own catalog request.
    // Explicit catalog refresh remains the retry path after official login.
    // A binding being released is disposing its CLI on purpose; its terminal
    // events are cleanup, not an engine failure.
    if (!binding || this.releasing.has(binding.dshSessionId)) return;
    {
      const snapshot = await (this.manager as { snapshot(input: { userId: string; device: string; id: string }): Promise<SessionView> }).snapshot({ ...this.identity, id: binding.id });
      if (this.bindings.get(event.dshSessionId ?? '') !== binding) return;
      Object.assign(binding, snapshot);
      const agent = this.host.agents.get(binding.dshSessionId);
      if (agent && snapshot.models.currentModelId) {
        const selected: ModelSelection = { execution: 'acp', provider: 'acp:' + binding.engine, model: snapshot.modelId, displayName: snapshot.displayName };
        const current = agent.model.current();
        if (current?.model !== selected.model || current?.displayName !== selected.displayName) agent.session.append('execution/model-confirmed', selected);
      }
    }
    let catalogAffected = false;
    if (['turn_error', 'disconnected'].includes(event.type)) {
      // Only the probe's own failure invalidates the catalogue. Any other
      // conversation dying says nothing about the engine's advertised models,
      // and dropping the probe would spend an extra CLI just to list them again.
      const probe = this.probes.get(event.engine as EngineName);
      if (probe && probe.id === binding.id) {
        this.probes.delete(event.engine as EngineName);
        await this.manager.closeSession({ ...this.identity, id: probe.id });
        catalogAffected = true;
      }
    }
    // Avoid broadcasting catalog-updated on every routine per-session config echo
    // (which would trigger redundant client catalog reloads mid-switch).
    if (catalogAffected) this.host.emit('external-agents/catalog-updated');
  }
  loadCatalogCache(): CatalogCache | null {
    if (!this.catalogCacheFile) return null;
    try {
      const d = JSON.parse(readFileSync(this.catalogCacheFile, 'utf8')) as CatalogCache;
      return d && d.version === CATALOG_CACHE_VERSION && Array.isArray(d.groups) && Number.isFinite(d.fetchedAt) ? d : null;
    } catch { return null; }
  }
  saveCatalogCache(result: CatalogResult): void {
    const capabilities: Partial<Record<EngineName, unknown>> = {};
    for (const [engine, caps] of this.engineCapabilities) capabilities[engine] = caps;
    const efforts: Partial<Record<EngineName, string[]>> = {};
    for (const [engine, tiers] of this.efforts) efforts[engine] = tiers;
    const d: CatalogCache = { version: CATALOG_CACHE_VERSION, groups: result.groups, failures: result.failures, fetchedAt: Date.now(), capabilities, efforts };
    this.catalogCache = d;
    if (!this.catalogCacheFile) return;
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
    if ('reloadPolicy' in this.manager && typeof this.manager.reloadPolicy === 'function') {
      await this.manager.reloadPolicy(this.config.policyFile).catch(() => {});
    }
    const groups: CatalogGroup[] = [], failures: CatalogFailure[] = [];
    // Only configured engines are probed: removing an engine from the profile must
    // also remove its catalog row, instead of falling back to the bundled defaults.
    const configuredEngines = Object.keys(this.config.engines ?? {}).filter(
      (engine): engine is EngineName => engine === 'agy' || engine === 'copilot',
    );
    const catalogEngines: readonly EngineName[] = configuredEngines.length > 0 ? configuredEngines : ['agy', 'copilot'];
    for (const engine of catalogEngines) {
      try {
        let probe = this.probes.get(engine);
        if (!probe) {
          const cwd = resolve(join(this.config.workspaceRoot, 'discovery', engine)); await mkdir(cwd, { recursive: true, mode: 0o700 });
          probe = await this.manager.prepare({ ...this.identity, dshSessionId: 'discovery-' + randomUUID(), engine, cwd, pinned: true });
          if (probe.id) this.probes.set(engine, probe);
        } else probe = await (this.manager as { snapshot(input: { userId: string; device: string; id: string }): Promise<SessionView> }).snapshot({ ...this.identity, id: probe.id });
        if (probe.state !== 'idle') {
          this.probes.delete(engine);
          await this.manager.closeSession({ ...this.identity, id: probe.id });
          if (probe.state === 'login_required') throw new Error('待登录：请完成此订阅的登录后重新加载模型列表');
          throw new Error('订阅连接已结束，请重新加载模型列表');
        }
        if (probe.initialize !== undefined) this.engineCapabilities.set(engine, probe.initialize);
        const tiers = effortTiers(probe.configOptions ?? []);
        if (tiers.length > 0) this.efforts.set(engine, tiers.map(tier => tier.id));
        else this.efforts.delete(engine);
        const defaultEffort = currentEffort(probe.configOptions ?? []);
        const reasoning: ModelReasoning | undefined = tiers.length === 0 ? undefined : {
          efforts: tiers,
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
        };
        // Every advertised model is engine-bound: selecting it opens an ACP
        // Session instead of running it in the Session that asked. Say so on the
        // row (the IM channel renders `description` under each model) and tag it
        // (the browser selector renders `badge`), because these rows share one
        // catalog with native models and a mis-selection used to fail opaquely.
        const models = (probe.models.availableModels ?? []).map((m) => ({
          id: m.modelId,
          name: m.name ?? m.modelId,
          description: labels[engine] + ' 订阅；切换引擎时新建会话，仅保留可见历史，新引擎不继承上下文',
          ...(reasoning === undefined ? {} : { reasoning }),
          badge: engineBadge,
        }));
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
  /**
   * Resolve one durable file attachment to its read-only host path so an
   * external CLI can inspect it directly with its own file tools.
   */
  resolveFilePath(attachment: AcpFileAttachmentRef): string | undefined {
    const store = this.host.get('attachments') as Partial<AttachmentStore> | undefined;
    if (typeof store?.fileHostPath !== 'function') return undefined;
    try {
      const hostPath = store.fileHostPath(attachment);
      return typeof hostPath === 'string' && hostPath.length > 0 ? hostPath : undefined;
    } catch {
      return undefined;
    }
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
  /** Resolve the human-facing display name for a model from cached catalog or active probe. */
  modelDisplayName(engine: EngineName, modelId: string): string {
    const providerId = 'acp:' + engine;
    const fromCache = this.catalogCache?.groups.find((g) => g.id === providerId)?.models.find((m) => m.id === modelId)?.name;
    if (fromCache) return fromCache;
    const fromProbe = this.probes.get(engine)?.models.availableModels?.find((m) => m.modelId === modelId)?.name;
    return fromProbe ?? modelId;
  }
  /** Brief yield after session publication so `api-session/added` flushes before RPC return. */
  private async flushPublishedSession(): Promise<void> {
    if (this.publishFlushMs <= 0) return;
    await new Promise<void>((resolveTimer) => {
      const t = setTimeout(resolveTimer, this.publishFlushMs);
      t.unref?.();
    });
  }
  /**
   * Warm a deferred/suspended CLI session in the background without blocking UI RPCs.
   * Failures are recorded to `diagnostics.jsonl`; the first user prompt retries or surfaces them.
   */
  scheduleWarmup(sessionId: string, binding: HostBinding, modelId: string, reasoningEffort?: string): void {
    let work: Promise<void> | undefined;
    work = (async () => {
      try {
        if (this.releasing.has(sessionId) || this.bindings.get(sessionId) !== binding) return;
        const snapshot = await this.manager.warm({
          ...this.identity,
          id: binding.id,
          modelId,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        });
        if (this.releasing.has(sessionId) || this.bindings.get(sessionId) !== binding) return;
        Object.assign(binding, snapshot);
        if (snapshot.initialize !== undefined && (binding.engine === 'agy' || binding.engine === 'copilot')) {
          this.engineCapabilities.set(binding.engine, snapshot.initialize);
        }
        const agent = this.host.agents.get(sessionId);
        if (agent && snapshot.modelId) {
          const current = agent.model.current();
          if (current?.model !== snapshot.modelId || current?.displayName !== snapshot.displayName) {
            agent.session.append('execution/model-confirmed', {
              execution: 'acp',
              provider: 'acp:' + binding.engine,
              model: snapshot.modelId,
              displayName: snapshot.displayName,
            });
          }
        }
      } catch (error) {
        if (!this.releasing.has(sessionId)) {
          await this.recordFailure('warmup:' + binding.engine, error);
        }
      } finally {
        if (this.warmups.get(sessionId) === work) this.warmups.delete(sessionId);
      }
    })();
    this.warmups.set(sessionId, work);
  }
  /** Copy visible history when the destination is another ACP session. */
  private inheritedSeed(agent: HostAgent): {
    isSeeded: boolean;
    enumerable: boolean;
    length: number;
    seed: SessionEvent[];
    setupEvents: Array<{ type: string; data: unknown }>;
  } {
    const snapshot = typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined;
    const { events } = transplantEvents(snapshot ?? []);
    if (!hasConversationHistory(events)) {
      return { isSeeded: false, enumerable: snapshot !== undefined, length: 0, seed: [], setupEvents: extractSetupEvents(events) };
    }
    const length = events.length;
    return {
      isSeeded: true,
      enumerable: true,
      length,
      seed: buildForkSeed(events, (length - 1) as unknown as Parameters<typeof buildForkSeed>[1]),
      setupEvents: [],
    };
  }

  /** Extract a bounded model-facing digest and an optional on-demand transcript. */
  private async relayNotice(agent: HostAgent): Promise<RelayNotice | undefined> {
    const events = (agent.session.snapshotEvents?.() ?? []).filter(event => {
      if (event?.type !== 'user/message') return true;
      const kind = event.data?.source?.kind;
      return kind === undefined || kind === 'user';
    });
    const entries = transcriptEntries(events);
    if (entries.length === 0) return undefined;
    let pointer: string | undefined;
    try {
      pointer = await writeHandoffTranscript(
        this.config.stateDir,
        agent.id,
        renderHandoffTranscript(entries, { sessionId: agent.id, note: 'ACP → native handoff' }),
      );
    } catch (error) {
      await this.recordFailure('continue-on-native:export', error);
    }
    const digest = buildHandoffDigest(handoffMessages(events), {
      artifacts: artifactPaths(events),
      pointer,
      sourceSessionId: agent.id,
      target: 'native',
    });
    return {
      message: {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: digest.text }],
        source: { kind: 'handoff', form: 'digest' },
      },
      diagnostic: {
        sessionId: agent.id,
        sourceChars: digest.sourceChars,
        messages: digest.messages,
        chars: digest.chars,
        truncated: digest.truncated,
        ...(pointer === undefined ? {} : { export: handoffFileName(pointer) }),
      },
    };
  }

  /** Compose the DSH preset on a live or resumed ACP Agent that predates preset alignment. */
  private async alignEnginePreset(agent: HostAgent): Promise<void> {
    const presets = this.host.get('agentPresets', false) as AgentPresetService | undefined;
    if (presets === undefined || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') return;
    const ctx = agent.ctx;
    if (ctx === undefined || ctx === null) return;
    try {
      if (typeof presets.composedPreset === 'function' && presets.composedPreset(ctx as Context) !== undefined) return;
      const recorded = typeof presets.presetForSession === 'function' ? presets.presetForSession(agent.session) : null;
      const usable = async (id?: string): Promise<string | undefined> => {
        try {
          const resolved = await presets.resolve(id);
          return resolved.broken === undefined ? resolved.id : undefined;
        } catch {
          return undefined;
        }
      };
      const resolvedId = await usable(recorded ?? undefined) ?? (recorded === null ? undefined : await usable());
      if (resolvedId === undefined) throw new Error('no usable DSH agent preset');
      await presets.mount(ctx as Context, resolvedId);
      if (recorded === null && typeof agent.session.append === 'function') {
        agent.session.append('agent-preset/selected', { agentPreset: resolvedId });
      }
    } catch (error) {
      await this.recordFailure('resume:preset', error);
    }
  }

  /** Restore a handoff that a graceful close cleared before the model saw it. */
  private restoreNativeHandoff(agent: HostAgent): void {
    const { session } = agent;
    if (!session.eventAt || session.header.isSeeded || !agent.inject) return;
    let handoff: RelayMessage | undefined;
    for (let index = 0; ; index++) {
      const event = session.eventAt(index);
      if (!event || (!handoff && event.type === 'turn/start')) break;
      if (!handoff && event.type === 'agent/inbox/spliced' && event.data.target === 'next-step') {
        for (const message of event.data.inserted) {
          const source: { kind: string; form?: string } = message.source;
          const first = message.content[0];
          if (source.kind === 'handoff' && source.form === 'digest' &&
            first?.type === 'text' && first.text.startsWith(NATIVE_HANDOFF_HEADER)) {
            handoff = { id: message.id, role: 'user', content: [first], source: { kind: 'handoff', form: 'digest' } };
            break;
          }
        }
      }
      if (handoff && event.type === 'user/message' && event.data.id === handoff.id) return;
    }
    if (handoff && !agent.inbox?.nextStep.some(message => message.id === handoff.id)) agent.inject(handoff);
  }

  /** The Session an engine switch recorded as its source, when it recorded one. */
  private switchedFrom(agent: HostAgent): string | undefined {
    const events = agent.session.snapshotEvents?.() ?? [];
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index] as { type?: unknown; data?: unknown } | undefined;
      if (event?.type !== 'plugin:acp/session-bound') continue;
      const source = (event.data as { sourceSessionId?: unknown } | null | undefined)?.sourceSessionId;
      return typeof source === 'string' && source.length > 0 ? source : undefined;
    }
    return undefined;
  }

  /** Whether a switch source is still the empty conversation the engine switch left behind. */
  private async switchSourceIsBlank(controller: SessionController, sessionId: string): Promise<boolean> {
    try {
      const { items } = await controller.list?.({}) ?? { items: [] };
      return items.find(item => item.sessionId === sessionId)?.blank === true;
    } catch (error) {
      await this.recordFailure('select:native:source-list', error);
      return false;
    }
  }

  /**
   * Return an unprompted engine switch to the native Session it started from.
   *
   * An engine switch opens its own Host Session because the execution binding is
   * fixed, so a native continuation of an empty engine Session would be a second
   * empty conversation. When that engine Session never left a message, the switch
   * belongs back in its recorded source: the source is restored, the empty engine
   * Session archived, and the client continues where it was.
   *
   * @param agent - engine Session the user is leaving.
   * @param selection - native model to confirm on the source.
   * @returns the source continuation, or undefined when the switch cannot return.
   */
  private async returnToSwitchSource(
    agent: HostAgent,
    selection: NativeModelSelection,
  ): Promise<{ selected: Record<string, unknown>; sessionId: string } | undefined> {
    const source = this.switchedFrom(agent);
    if (source === undefined) return undefined;
    // A source this plugin owns is another engine Session in a chain; only the
    // native conversation the user came from can be resumed in place.
    if (this.bindings.has(source)) return undefined;
    const registry = this.host.workspaceRegistry;
    if (registry.archivedSessionIds?.includes(source) !== true) return undefined;
    if (typeof registry.unarchiveSession !== 'function') return undefined;
    const controller = this.host.get('sessionController') as SessionController | undefined;
    if (!controller || typeof controller.list !== 'function') return undefined;
    if (!await this.switchSourceIsBlank(controller, source)) return undefined;
    let selected: Record<string, unknown>;
    try {
      ({ selected } = await controller.selectModel({ sessionId: source, ...selection }));
    } catch (error) {
      await this.recordFailure('select:native:source', error);
      return undefined;
    }
    try { await registry.unarchiveSession(source); }
    catch (error) {
      await this.recordFailure('select:native:unarchive-source', error);
      return undefined;
    }
    const prevBinding = this.bindings.get(agent.id);
    if (prevBinding) {
      void this.manager.suspendSession({ ...this.identity, id: prevBinding.id }, 'switched_to_native').catch(() => {});
    }
    try { await registry.archiveSession?.(agent.id); }
    catch (error) { await this.recordFailure('select:native:archive-engine', error); }
    this.recordDiagnostic('continue-on-native:source', { sourceSessionId: source, engineSessionId: agent.id });
    await this.flushPublishedSession();
    return { selected, sessionId: source };
  }

  /** Use ordinary native creation and model selection, with ACP history as queued context. */
  async continueOnNative(agent: HostAgent, request: NativeModelSelection): Promise<{ selected: Record<string, unknown>; sessionId: string }> {
    const { provider, model, reasoningEffort } = request;
    const selection = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
    let targetSessionId: string | undefined;
    try {
      const controller = this.host.get('sessionController') as SessionController | undefined;
      const llm = this.host.llm;
      if (!controller || !llm) throw new Error('原生会话控制器不可用');
      // Reject an invalid route before creating a target. The native selector still
      // performs its own validation and updates the configured default on success.
      if (!await llm.isModelInCatalog(provider, model)) throw new Error('Select an available model before sending a message.');
      await llm.resolveCallConfig(selection);

      const workspace = this.host.workspaceRegistry.list().find(w => w.sessionIds.includes(agent.id));
      const cwd = agent.session.header.cwd;
      if (!cwd) throw new Error('会话缺少工作目录');
      const notice = await this.relayNotice(agent);
      // An engine switch that never left a message goes back to the conversation
      // it came from instead of opening one more empty native Session.
      if (notice === undefined) {
        const returned = await this.returnToSwitchSource(agent, selection);
        if (returned) return returned;
      }
      targetSessionId = 'session-' + randomUUID();
      const { sessionId } = await controller.create({
        sessionId: targetSessionId,
        ...(workspace ? { workspaceId: workspace.id } : { cwd }),
      });
      targetSessionId = sessionId;
      const native = this.host.agents.get(sessionId);
      if (!native) throw new Error('原生会话未就绪');
      if (notice) {
        if (!native.inject) throw new Error('原生会话无法接收交接上下文');
        // Queue context for the first user turn without waking the loop.
        native.inject(notice.message);
      }
      const { selected } = await controller.selectModel({ ...selection, sessionId });
      this.recordPluginRecord(native.session, 'plugin:acp/relay', { sourceSessionId: agent.id });
      if (notice) this.recordDiagnostic('continue-on-native', { ...notice.diagnostic, targetSessionId: sessionId });

      const prevBinding = this.bindings.get(agent.id);
      if (prevBinding) {
        void this.manager.suspendSession({ ...this.identity, id: prevBinding.id }, 'switched_to_native').catch(() => {});
      }
      await this.flushPublishedSession();
      // Leaving an unprompted ACP Session would strand an empty conversation in
      // the sidebar: the native continuation is where the user lands, and an
      // empty log carries nothing a later resume could read. A Host without the
      // event snapshot cannot prove that, so its source always stays. The
      // archive runs only after the continuation is published, so a failed
      // switch never hides the only conversation.
      if (notice === undefined && typeof agent.session.snapshotEvents === 'function') {
        try { await this.host.workspaceRegistry.archiveSession?.(agent.id); }
        catch (error) { await this.recordFailure('continue-on-native:archive-source', error); }
      }
      return { selected, sessionId };
    } catch (error) {
      if (targetSessionId && this.host.agents.get(targetSessionId)) {
        try { await this.host.workspaceRegistry.archiveSession?.(targetSessionId); }
        catch (archiveError) { await this.recordFailure('continue-on-native:archive', archiveError); }
      }
      await this.recordFailure('select:native:continue', error);
      throw error;
    }
  }

  /**
   * Append one ACP bookkeeping record through the Host Session it belongs to.
   *
   * Prefer the Host's own method so a separate peer copy cannot reject its Session.
   * Older Hosts use the library helper and report a copy mismatch once.
   */
  recordPluginRecord(session: HostSession, type: `plugin:${string}`, data: unknown): unknown {
    try {
      if (session.appendPluginRecord) return session.appendPluginRecord(type, data);
      const append: unknown = Reflect.get(sessionRuntime, 'appendPluginRecord');
      return typeof append === 'function' ? append(session, type, data) : undefined;
    }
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
   * Append one structured diagnostic record.
   *
   * Relay bounds and digest failures are recorded here as well as on the
   * Session: a Session plugin record can be rejected by a peer-copied core (see
   * {@link recordPluginRecord}), and a bound without evidence would be
   * indistinguishable from a silent truncation.
   *
   * @param stage - stable operation name (`continue-on-native`, `continuation-summary`, ...).
   * @param detail - JSON-safe fields describing what happened.
   */
  recordDiagnostic(stage: string, detail: Readonly<Record<string, unknown>>): void {
    const record = { at: new Date().toISOString(), stage, ...detail };
    void appendFile(join(this.config.stateDir, 'diagnostics.jsonl'), JSON.stringify(record) + String.fromCharCode(10), { mode: 0o600 })
      .catch((error: unknown) => { this.host.logger.error(`diagnostics.jsonl unwritable: ${diagnosticMessage(error)}`); });
  }
  /**
   * Apply one reasoning tier without failing the model switch it follows.
   */
  async applyEffort(id: string, effort: string | undefined | null): Promise<string | undefined> {
    if (effort === undefined || effort === null || effort === '') return undefined;
    try { await this.manager.setEffort({ ...this.identity, id }, effort); return effort; }
    catch (error) { await this.recordFailure('apply-effort', error); return undefined; }
  }
  async selectModel(agent: HostAgent, request: { provider: string; model: string; reasoningEffort?: string; defer?: boolean }): Promise<{ selected?: Record<string, unknown>; sessionId?: string }> {
    if (agent.status !== 'idle') {
      throw acpSelectionFailure(AcpSelectionCode.busy,
        '当前对话正在回答上一个问题：等这一回合结束，或先停止，再切换模型。',
        { provider: request.provider, model: request.model, sessionId: agent.id });
    }
    const engine = engineFor(request.provider);
    if (!engine) {
      // Native target: the durable binding cannot change inside one Session, so a
      // fresh native Session receives a handoff digest and the client switches to
      // it silently. A native Session selecting a native model keeps using the
      // core path.
      if (this.host.agents.executionOf(agent.session) !== 'acp') {
        throw acpSelectionFailure(AcpSelectionCode.requiresEngineSession,
          `「${request.provider}/${request.model}」不是 ACP 引擎模型，这个对话也没有绑定引擎：请直接选择本机的模型；要改用订阅引擎，请选择引擎模型（会新建 ACP 会话）。`,
          { provider: request.provider, model: request.model, sessionId: agent.id });
      }
      return this.deferSelection(request)
        ? this.recordSelection(agent, request.provider, request.model, request.reasoningEffort)
        : this.continueOnNative(agent, request);
    }
    let binding = this.bindings.get(agent.id);
    if (binding && binding.engine === engine) {
      const current = binding;
      return agent.runMaintenance(async () => {
        let stage = 'switch-model';
        try {
          const live = await this.manager.isLive({ ...this.identity, id: current.id });
          // If the CLI process is currently suspended (not yet warmed / idle-evicted)
          // and no explicit effort verification is required, update the binding
          // immediately and warm asynchronously so the UI is never blocked.
          if (!live && request.reasoningEffort === undefined) {
            const displayName = this.modelDisplayName(engine, request.model);
            const updated = await this.manager.setDeferredModel({ ...this.identity, id: current.id, modelId: request.model, displayName });
            Object.assign(current, updated);
            const selected: ModelSelection = { execution: 'acp', provider: request.provider, model: updated.modelId, displayName: updated.displayName };
            this.confirmAcpSelection(agent, selected);
            this.scheduleWarmup(agent.id, current, request.model);
            return { selected: selected as unknown as Record<string, unknown> };
          }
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
          this.confirmAcpSelection(agent, selected);
          return { selected: selected as unknown as Record<string, unknown> };
        } catch (error) {
          await this.recordFailure('select:' + engine + ':' + stage, error);
          // A declared selection failure is already actionable; rethrowing it
          // unchanged keeps its code instead of flattening it to engine text.
          if (isAcpSelectionFailure(error)) throw error;
          throw acpSelectionFailure(AcpSelectionCode.engineUnavailable,
            `「${labels[engine]}」未能切换到「${this.modelDisplayName(engine, request.model)}」：${subscriptionFailure(error)}当前对话仍使用原来的模型，可以稍后重试。`,
            { engine, provider: request.provider, model: request.model, stage });
        }
      });
    }
    // A new full Agent owns the chosen engine. A Host that hands deferred engine
    // work over on the next prompt records the choice here; otherwise the engine
    // Session is created eagerly, exactly as older Hosts expect.
    if (this.deferSelection(request)) {
      return this.recordSelection(agent, request.provider, request.model, request.reasoningEffort);
    }
    const created = await this.createEngineSession(agent, engine, request);
    return { selected: created.selected, sessionId: created.sessionId };
  }
  /**
   * Create the engine Session one cross-engine prompt needs: a deferred engine
   * binding, the source's seed and setup replay, its workspace slot, and the
   * engine CLI warming in the background.
   * @param agent - Session the engine choice was made in.
   * @param engine - engine that will run the new Session.
   * @param request - provider, model and optional reasoning effort to confirm.
   * @returns the new Session and its confirmed selection.
   */
  /** Resolve the same DSH preset the internal agent would use; fall back to the configured default. */
  private async resolveEnginePreset(source: HostAgent): Promise<string | undefined> {
    const presets = this.host.get('agentPresets', false) as AgentPresetService | undefined;
    if (presets === undefined || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') return undefined;
    const recorded = typeof presets.presetForSession === 'function' ? presets.presetForSession(source.session) : null;
    const usable = async (id?: string): Promise<string | undefined> => {
      try {
        const resolved = await presets.resolve(id);
        if (resolved.broken !== undefined) throw new Error(resolved.broken);
        return resolved.id;
      } catch (error) {
        await this.recordFailure('select:preset-resolve', error);
        return undefined;
      }
    };
    const selected = await usable(recorded ?? undefined);
    if (selected !== undefined) return selected;
    if (recorded !== null) {
      const fallback = await usable();
      if (fallback !== undefined) return fallback;
    }
    return undefined;
  }

  private async createEngineSession(
    agent: HostAgent,
    engine: EngineName,
    request: { provider: string; model: string; reasoningEffort?: string },
  ): Promise<{ selected: Record<string, unknown>; sessionId: string }> {
    // Create the engine Session with a deferred binding and warm the external CLI
    // asynchronously in the background so the caller is never blocked for seconds.
    const sessionId = 'session-' + randomUUID();
    const cwd = agent.session.header.cwd;
    const displayName = this.modelDisplayName(engine, request.model);
    if (!cwd) {
      // An engine model runs in an engine Session, and an engine Session needs a
      // working directory. A caller that cannot adopt a replacement Session (an
      // IM channel bound to one Session) must learn that this model cannot be
      // served here instead of reading a generic switch failure.
      throw acpSelectionFailure(AcpSelectionCode.requiresEngineSession,
        `「${labels[engine]}/${displayName}」由 ACP 引擎执行，选中它会新建一个引擎会话；这个对话没有工作目录，无法为它建立引擎会话。请换一个有工作目录的对话，或改选本机模型。`,
        { engine, provider: request.provider, model: request.model, sessionId: agent.id });
    }
    const inherited = this.inheritedSeed(agent);
    let binding = this.bindings.get(agent.id);
    let created: CreatedAgent | undefined;
    let bridge: NativeBridge | undefined;
    let newPreparedId: string | undefined;
    let stage = 'create-engine-session';
    try {
      if (!allowedModel(engine, request.model, displayName)) {
        throw acpSelectionFailure(AcpSelectionCode.modelUnavailable,
          `「${labels[engine]}」当前没有公布模型「${displayName}」：它可能已被本机的模型可见性策略隐藏，或该订阅尚未登录。请刷新模型列表；要使用它，请先在官方 CLI 里完成登录。`,
          { engine, provider: request.provider, model: request.model });
      }
      try { bridge = await this.bridgeFor(sessionId, engine); }
      catch (error) { await this.recordFailure('native-bridge:create', error); }
      binding = await this.manager.createDeferred({
        ...this.identity,
        ...(bridge ? { mcpServers: [{ type: 'http' as const, name: 'dsh-native-subagents', url: bridge.url, headers: [{ name: 'Authorization', value: bridge.authorization }] }] } : {}),
        dshSessionId: sessionId,
        engine,
        cwd,
        modelId: request.model,
        displayName,
        initialize: this.engineCapabilities.get(engine),
      });
      newPreparedId = binding.id;
      stage = 'bind-host-session';
      this.bindings.set(sessionId, binding);
      const knownEfforts = this.efforts.get(engine);
      const initialEffort = request.reasoningEffort !== undefined && (!knownEfforts || knownEfforts.length === 0 || knownEfforts.includes(request.reasoningEffort))
        ? request.reasoningEffort
        : undefined;
      const selected: ModelSelection = {
        execution: 'acp',
        provider: request.provider,
        model: binding.modelId,
        displayName: binding.displayName,
        ...(initialEffort === undefined ? {} : { reasoningEffort: initialEffort }),
      };
      const presetId = await this.resolveEnginePreset(agent);
      stage = 'create-host-session';
      created = await this.host.agents.create({
        sessionId,
        meta: inherited.isSeeded ? { cwd, parentSession: agent.id, isSeeded: true } : { cwd, isSeeded: false },
        inheritedEventCount: inherited.length,
        seed: inherited.seed,
        agentOptions: { execution: 'acp', provider: request.provider, model: binding.modelId },
        setup: async (agentCtx, external) => {
          if (presetId !== undefined) {
            const presets = this.host.get('agentPresets', false) as AgentPresetService | undefined;
            if (presets !== undefined && typeof presets.mount === 'function') {
              try {
                await presets.mount(agentCtx, presetId);
                external.session.append('agent-preset/selected', { agentPreset: presetId });
              } catch (error) {
                await this.recordFailure('select:preset-mount', error);
              }
            }
          }
          for (const ev of inherited.setupEvents) external.session.append(ev.type, ev.data);
          this.recordPluginRecord(external.session, 'plugin:acp/session-bound', {
            engine,
            externalSessionId: binding!.acpSessionId ?? null,
            userId: this.identity.userId,
            device: this.identity.device,
            cwd,
            sourceSessionId: agent.id,
            recovery: 'resumable',
          });
          external.session.append('execution/model-confirmed', selected);
        },
      });
      this.handles.set(sessionId, created);
      stage = 'attach-workspace';
      const workspace = this.host.workspaceRegistry.list().find((w) => w.sessionIds.includes(agent.id));
      if (workspace) await workspace.attachSession(sessionId);
      // Suspend the previous ACP session's CLI in background (keeps it resumable without leaking idle CLIs).
      const prevBinding = this.bindings.get(agent.id);
      if (prevBinding) {
        void this.manager.suspendSession({ ...this.identity, id: prevBinding.id }, 'switched_engine').catch(() => {});
      }
      // Warm the new CLI asynchronously in the background without blocking this RPC.
      this.scheduleWarmup(sessionId, binding, request.model, request.reasoningEffort);
      await this.flushPublishedSession();
      // Only a source whose log we could enumerate and that holds no visible
      // history is an empty conversation worth discarding. An older Host without
      // the snapshot cannot prove that, so its source stays.
      if (inherited.enumerable && !inherited.isSeeded && typeof this.host.workspaceRegistry.archiveSession === 'function') {
        void this.host.workspaceRegistry.archiveSession(agent.id).catch(() => {});
      }
      return { selected: selected as unknown as Record<string, unknown>, sessionId };
    } catch (error) {
      const cleanup: Promise<unknown>[] = [];
      if (created) cleanup.push(Promise.resolve().then(() => created!.dispose()));
      if (newPreparedId) cleanup.push(Promise.resolve().then(() => this.manager.closeSession({ ...this.identity, id: newPreparedId! })));
      if (bridge) cleanup.push(this.disposeNativeBridge(sessionId));
      await Promise.allSettled(cleanup);
      this.handles.delete(sessionId);
      this.bindings.delete(sessionId);
      this.listeners.delete(sessionId);
      // The replacement Session may already be published with copied history
      // and its relay record, even when Host creation itself failed after
      // storing it. A failed switch must not leave it visible beside the source
      // as a second conversation, so archive whatever it created.
      if (created || stage === 'create-host-session') {
        try { await this.host.workspaceRegistry.archiveSession?.(sessionId); }
        catch (archiveError) { await this.recordFailure('select:' + engine + ':archive', archiveError); }
      }
      await this.recordFailure('select:' + engine + ':' + stage, error);
      if (isAcpSelectionFailure(error)) throw error;
      // The engine Session never became usable. First-party copy only (raw detail
      // stays in diagnostics.jsonl), plus the stage and the fact that the source
      // Session keeps its model, so the caller has a next step instead of an
      // opaque "switch failed".
      throw acpSelectionFailure(AcpSelectionCode.engineUnavailable,
        `无法用「${labels[engine]}」为这个对话建立引擎会话（${stage}）：${subscriptionFailure(error)}当前对话保持原模型，请检查该设备对应 CLI 的登录与运行状态后重试。`,
        { engine, provider: request.provider, model: request.model, stage, cause: causeExcerpt(diagnosticMessage(error)) });
    }
  }
  /**
   * Whether this selection may wait for a prompt: only a caller that can follow
   * a Session change asks for it, and only a Host with the handoff capability
   * can materialize it later.
   * @param request - selection as the caller sent it.
   */
  private deferSelection(request: { readonly defer?: boolean }): boolean {
    return request.defer === true && this.handoffSupported();
  }

  /**
   * Whether this Host materializes a recorded engine choice on the next prompt.
   * A Host without it can only run an engine Session that was opened eagerly.
   */
  private handoffSupported(): boolean {
    const controller = this.host.get('sessionController') as SessionController | undefined;
    return controller?.externalPromptHandoff === true;
  }

  /** The Host's own model-selection fold: the confirmed choice and the next one. */
  private selectionView(agent: HostAgent): { readonly lastUsed?: ModelSelection | null; readonly next?: ModelSelection | null } | undefined {
    const snapshot = this.host.sessionProjections.snapshot?.(agent.session, ['modelSelection']);
    return (snapshot?.values.modelSelection as { readonly lastUsed?: ModelSelection | null; readonly next?: ModelSelection | null } | null | undefined) ?? undefined;
  }

  /**
   * The engine work one prompt still has to materialize: the effective
   * selection's engine group when it differs from the engine this Session runs.
   */
  private handoffTarget(agent: HostAgent): { readonly engine?: EngineName; readonly selection: ModelSelection } | undefined {
    const selection = this.selectionView(agent)?.next;
    if (selection === undefined || selection === null) return undefined;
    const engine = engineFor(selection.provider);
    const execution = this.host.agents.executionOf(agent.session);
    if (engine === undefined) return execution === 'acp' ? { selection } : undefined;
    if (execution !== 'acp') return { engine, selection };
    const binding = this.bindings.get(agent.id);
    // Without a binding the Session cannot prove a different engine; leave it be.
    return binding === undefined || binding.engine === engine ? undefined : { engine, selection };
  }

  /**
   * Confirm an ACP selection inside its own engine and retire a pending
   * cross-engine choice.
   *
   * The Host projection clears a pending `model/selection` only when a
   * confirmation matches the same route. Switching back to the engine a
   * Session already runs is still a confirmation, so the stale pending route
   * would otherwise schedule a switch on the next prompt despite the choice
   * having been cancelled. Recording the confirmed route as a new selection
   * retires it.
   *
   * @param agent - ACP Session whose model was confirmed.
   * @param selected - the confirmed engine selection.
   */
  private confirmAcpSelection(agent: HostAgent, selected: ModelSelection): void {
    const view = this.selectionView(agent);
    const lastUsed = view?.lastUsed ?? null;
    const pending = view?.next as {
      readonly execution?: string;
      readonly provider?: string;
      readonly model?: string | null;
      readonly reasoningEffort?: string;
    } | null | undefined;
    const sameRoute = (left: { readonly execution?: string; readonly provider?: string; readonly model?: string | null; readonly reasoningEffort?: string } | null, right: { readonly execution?: string; readonly provider?: string; readonly model?: string | null; readonly reasoningEffort?: string } | null): boolean =>
      left !== null && right !== null
      && (left.execution ?? 'llm') === (right.execution ?? 'llm')
      && left.provider === right.provider
      && left.model === right.model
      && left.reasoningEffort === right.reasoningEffort;
    // A pending cross-engine choice would otherwise survive this confirmation
    // because the confirmation names the engine this Session already runs.
    // Recording the confirmed route first lets the confirmation retire it.
    if (pending !== null && pending !== undefined && !sameRoute(pending, lastUsed)) {
      agent.session.append('model/selection', { ...selected });
    }
    agent.session.append('execution/model-confirmed', selected);
  }

  /**
   * Record one selection the conversation does not run yet.
   *
   * The engine Session (or the native continuation) is created by the first
   * prompt that needs it, so picking an engine opens no empty conversation and
   * switching back before sending changes nothing at all.
   * @param agent - Session whose selection changes.
   * @param provider - provider route of the target model.
   * @param model - provider-owned model id.
   * @param reasoningEffort - explicit effort for the target model.
   * @returns the recorded selection.
   */
  private async recordSelection(
    agent: HostAgent,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ): Promise<{ selected: Record<string, unknown> }> {
    const selection = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
    const engine = engineFor(provider);
    if (engine !== undefined) {
      const displayName = this.modelDisplayName(engine, model);
      if (!allowedModel(engine, model, displayName)) {
        throw acpSelectionFailure(AcpSelectionCode.modelUnavailable,
          `「${labels[engine]}」当前没有公布模型「${displayName}」：它可能已被本机的模型可见性策略隐藏，或该订阅尚未登录。请刷新模型列表；要使用它，请先在官方 CLI 里完成登录。`,
          { engine, provider, model });
      }
      if (!agent.session.header.cwd) {
        throw acpSelectionFailure(AcpSelectionCode.requiresEngineSession,
          `「${labels[engine]}/${displayName}」由 ACP 引擎执行，选中它会新建一个引擎会话；这个对话没有工作目录，无法为它建立引擎会话。请换一个有工作目录的对话，或改选本机模型。`,
          { engine, provider, model, sessionId: agent.id });
      }
      const recorded: ModelSelection = {
        execution: 'acp', provider, model, displayName,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      };
      agent.session.append('model/selection', recorded);
      return { selected: recorded as unknown as Record<string, unknown> };
    }
    const llm = this.host.llm;
    if (!llm) throw new Error('原生模型选择不可用');
    if (!await llm.isModelInCatalog(provider, model)) throw new Error('Select an available model before sending a message.');
    await llm.resolveCallConfig(selection);
    agent.session.append('model/selection', selection);
    return { selected: selection as unknown as Record<string, unknown> };
  }

  /**
   * Materialize the recorded engine choice for the one prompt that needs it.
   *
   * The Host calls this before admitting a prompt. The engine Session (or the
   * native continuation) is created here with the same seed and workspace rules
   * as the eager path, the source keeps the model it actually runs, and the
   * prompt is admitted through the returned Agent.
   * @param agent - Session the prompt addressed.
   * @param request - prompt about to be admitted.
   * @returns the Agent that must run the prompt instead, or undefined when the
   *   Session already runs the effective selection.
   */
  async handoffPrompt(
    agent: HostAgent,
    request: { readonly content: ReadonlyArray<{ readonly type?: unknown; readonly [key: string]: unknown }> },
  ): Promise<{ agent: HostAgent; sessionId: string } | undefined> {
    // Two prompts racing on the same source would each see the pending choice
    // and open its own replacement Session. One materialization owns the source
    // and both prompts run in the same target.
    const active = this.handoffs.get(agent.id);
    if (active !== undefined) {
      if (request.content.some(part => part.type !== 'text')) {
        const pending = this.selectionView(agent)?.next as { readonly provider?: string; readonly model?: string | null } | null | undefined;
        throw acpSelectionFailure(AcpSelectionCode.attachmentBlocked,
          '切换引擎后的第一条消息不能携带附件：请先移除附件再发送，或选回原来的引擎。',
          { provider: pending?.provider ?? '', model: pending?.model ?? '', sessionId: agent.id });
      }
      return active;
    }
    const work = this.materializeHandoff(agent, request);
    this.handoffs.set(agent.id, work);
    try { return await work; }
    finally { if (this.handoffs.get(agent.id) === work) this.handoffs.delete(agent.id); }
  }

  /** Materialize one deferred cross-engine choice for the prompt that needs it. */
  private async materializeHandoff(
    agent: HostAgent,
    request: { readonly content: ReadonlyArray<{ readonly type?: unknown; readonly [key: string]: unknown }> },
  ): Promise<{ agent: HostAgent; sessionId: string } | undefined> {
    const target = this.handoffTarget(agent);
    if (target === undefined) return undefined;
    if (request.content.some(part => part.type !== 'text')) {
      throw acpSelectionFailure(AcpSelectionCode.attachmentBlocked,
        '切换引擎后的第一条消息不能携带附件：请先移除附件再发送，或选回原来的引擎。',
        { provider: target.selection.provider, model: target.selection.model, sessionId: agent.id });
    }
    const model = target.selection.model;
    if (typeof model !== 'string' || model === '') return undefined;
    const selection = {
      provider: target.selection.provider,
      model,
      ...(target.selection.reasoningEffort === undefined ? {} : { reasoningEffort: target.selection.reasoningEffort }),
    };
    const restored = this.selectionView(agent)?.lastUsed ?? undefined;
    const { sessionId } = target.engine === undefined
      ? await this.continueOnNative(agent, selection)
      : await this.createEngineSession(agent, target.engine, selection);
    const created = this.host.agents.get(sessionId);
    if (!created) {
      throw acpSelectionFailure(AcpSelectionCode.engineUnavailable, '引擎会话尚未就绪，请重试。', { sessionId });
    }
    if (restored !== undefined) agent.session.append('model/selection', restored);
    this.recordDiagnostic('handoff:prompt', {
      sourceSessionId: agent.id,
      targetSessionId: sessionId,
      provider: selection.provider,
      model: selection.model,
    });
    return { agent: created, sessionId };
  }

}
export const name = 'dsh-acp';
export const inject = MainChatAcp.inject;
export function apply(ctx: Context, config: AcpConfig): void {
  (ctx as unknown as { plugin(plugin: unknown, config?: unknown): void }).plugin(MainChatAcp, config);
}
