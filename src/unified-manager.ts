import { CopilotManager } from './manager.ts';
import type { EventData, ManagerOptions, PromptOptions, PromptResult, Session, SessionEvent, SessionSnapshot, PendingPermissionView } from './manager.ts';
import { engineDefinition, cliEnvironment, modelState, filterConfig, modelOption, selectOptions, authenticationError, effortOption, normalizeEffort, allowedModel } from './engines.ts';
import type { ConfigOption, ModelState } from './engines.ts';
import { mkdir, readFile, appendFile, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ContentBlock, InitializeResponse, NewSessionRequest, SendRequestOptions } from '@agentclientprotocol/sdk';

/**
 * Host-supplied identity, unvalidated on arrival: `identity()` is the only gate
 * and every engine directory is filed under the identity it returns.
 */
interface IdentityInput {
  userId?: unknown;
  device?: unknown;
}

/** A validated identity: the owner key of one identity's engine state. */
export interface Identity {
  userId: string;
  device: string;
}

/** Environment variables the subscription CLI may see. */
type Environment = Record<string, string | undefined>;

/** One engine entry of the Host's plugin config. */
export interface EngineConfig {
  executable?: string;
  args?: string[];
  env?: Environment;
  /** Official CLI HOME of the owner identity, when the Host does not resolve one. */
  home?: string;
}

/** Resolves the independent official CLI HOME that owns one identity+engine pair. */
type HomeResolver = (who: Identity & { engine: string }) => string | null | undefined | Promise<string | null | undefined>;

/** One durable plugin-session → DSH-session binding, journalled to `bindings.jsonl`. */
export interface Binding {
  id: string;
  dshSessionId: string;
  userId: string;
  device: string;
  engine: string;
  cwd: string;
  modelId: string | null;
  displayName: string | null | undefined;
}

/** What the Host receives for every journaled event. */
export interface HostEvent extends SessionEvent {
  userId: string;
  device: string;
  engine: string;
  dshSessionId: string | undefined;
}

/** One pending permission as the Host sees it, tagged with its binding. */
type HostPermission = PendingPermissionView & { userId: string; device: string; dshSessionId: string };

/** Base-manager knobs forwarded untouched (`manager.ts` owns their meaning). */
type ForwardedOptions = Pick<ManagerOptions, 'permissionTtlMs' | 'rpcTimeoutMs' | 'cancelGraceMs' | 'maxSessions' | 'sessionIdleMs' | 'blankSessionIdleMs' | 'evictIdle' | 'killGraceMs'>;

/** Constructor options: the Host supplies identity and two dedicated directories. */
interface UnifiedManagerOptions extends ForwardedOptions {
  workspaceRoot: string;
  stateDir: string;
  engines?: Record<string, EngineConfig>;
  ownerIdentity?: IdentityInput | null;
  env?: Environment;
  homeForIdentity?: HomeResolver;
  onEvent?: (event: HostEvent) => void;
}

/** Base-manager options with the per-identity directories this facade resolves. */
interface EngineManagerOptions extends ManagerOptions {
  workspaceRoot: string;
  stateDir: string;
}

/**
 * The subscription facade's own session projection.
 *
 * It is the base snapshot with the engine's visibility policy applied (so
 * `models`/`configOptions` are always present) plus the Host-only `readonly`
 * and `recovery` fields, which is why it is not itself a `SessionSnapshot`.
 */
export interface EngineSnapshot extends Omit<SessionSnapshot, 'models' | 'configOptions'> {
  models: ModelState;
  configOptions: ConfigOption[];
  'readonly': boolean;
  /** `resumable` until the workspace archives the conversation; then `readonly_archive`. */
  recovery: string;
}

/** One session as the Host sees it: the projection plus its durable binding. */
export interface SessionView extends EngineSnapshot {
  dshSessionId: string;
  userId: string;
  device: string;
  engine: string;
  modelId: string | null;
  displayName: string | null | undefined;
  pending: HostPermission[];
}

/** One persisted binding as the Host re-attaches it after a restart, without its journal. */
export interface DurableSessionHandle extends Binding {
  readonly state: string;
  readonly acpSessionId?: string;
  readonly initialize?: unknown;
  'readonly': boolean;
}

/** Identity plus the plugin session id; a Host may also assert the DSH session id. */
interface SessionRef extends IdentityInput {
  id: string;
  dshSessionId?: string;
}

/** Identity alone: lists every binding this identity owns. */
interface SessionListRef extends IdentityInput {
  id?: undefined | null;
}

/** One session-scoped MCP descriptor replacement after identity and binding checks. */
interface SetMcpServersInput extends SessionRef {
  mcpServers: NewSessionRequest['mcpServers'];
}

/** One prompt payload: `text` and `image` blocks are what ACP carries. */
type PromptContent = string | ContentBlock[];

/** Host call that creates (or rediscovers) one engine session for a DSH session. */
interface CreateInput extends IdentityInput {
  engine: string;
  cwd: string;
  dshSessionId: string;
  pinned?: boolean;
  /** Session-only ACP MCP descriptors; credentials stay in memory. */
  mcpServers?: NewSessionRequest['mcpServers'];
}

/** Deferred creation: records the durable binding without spawning a CLI yet. */
interface CreateDeferredInput extends CreateInput {
  modelId: string;
  displayName?: string | null;
  initialize?: unknown;
}

/** `prompt()` call: identity, session id and the content to send. */
interface PromptInput extends SessionRef {
  text?: PromptContent;
}

/** `setModel()` call. */
interface SetModelInput extends SessionRef {
  modelId: string;
}

/** `setEffort()` call; the tier may arrive in the input object or as `effort`. */
interface SetEffortInput extends SessionRef {
  effort?: string;
}

/** `approve()` call: one pending permission decision. */
interface ApproveInput extends SessionRef {
  acpSessionId?: string;
  requestId: string;
  turnId: string | null;
  optionId: string | null;
}

/**
 * The pinned ACP SDK types its own request options; the legacy abort `signal`
 * this build has always forwarded stays as-is at runtime.
 */
const requestOptions = (timeoutMs: number): SendRequestOptions => ({ signal: AbortSignal.timeout(timeoutMs) } as SendRequestOptions);

/** The `code` an fs rejection carries, or `undefined` for anything else. */
function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
/** Stable owner key of an identity; also the digest input of its engine directory. */
const identityKey = (who: { userId?: unknown; device?: unknown }): string => JSON.stringify([who.userId, who.device]);

/** Validate one Host-supplied identity. No identity ever comes from model output. */
function identity(input: IdentityInput | null | undefined): Identity {
  if (!input || typeof input.userId !== 'string' || !input.userId.trim() || typeof input.device !== 'string' || !input.device.trim()) throw new Error('Explicit userId and device required');
  return { userId: input.userId, device: input.device };
}

/** Apply the engine's visibility policy to one journaled event before the Host sees it. */
function exposedEvent(event: SessionEvent, engine: string, loginRequired: boolean | undefined): SessionEvent {
  if (event.type === 'session_ready') return { ...event, data: { ...event.data, models: loginRequired ? { currentModelId: null, availableModels: [] } : modelState(engine, event.data.models, event.data.configOptions), configOptions: loginRequired ? [] : filterConfig(engine, event.data.configOptions) } };
  if (event.type === 'session_update' && event.data.sessionUpdate === 'config_option_update') return { ...event, data: { ...event.data, configOptions: loginRequired ? [] : filterConfig(engine, event.data.configOptions) } };
  return event;
}

/** Journal callback the base manager invokes for every event it records. */
type ChangedHandler = (session: Session, type: string) => void;

/**
 * One engine's session manager: the base manager plus the subscription policy
 * (model/effort switching, login latch) this plugin enforces on top of it.
 */
class EngineManager extends CopilotManager {
  readonly engine: string;
  private readonly changed?: ChangedHandler;

  constructor(options: EngineManagerOptions, engine: string, changed?: ChangedHandler) {
    super(options);
    this.engine = engine;
    this.changed = changed;
  }

  async restore(): Promise<void> {
    await super.restore();
    for (const s of this.sessions.values()) {
      for (const event of s.events) {
        if (event.type === 'model_confirmed') s.models = { ...s.models, currentModelId: event.data.modelId };
        if ((event.type === 'turn_error' || event.type === 'disconnected') && authenticationError(event.data.message)) s.loginRequired = true;
      }
    }
  }

  /**
   * Journal one event, applying this facade's own latching first.
   *
   * The return type is widened because a suppressed config echo (see below)
   * returns nothing, while the base contract always returns the recorded event.
   */
  emit(s: Session, type: string, data: EventData): any {
    if ((type === 'turn_error' || type === 'disconnected') && authenticationError(data.message)) {
      s.loginRequired = true;
      this.clearPermissions(s, 'authentication_required');
    }
    if (s.switching && !s.switchConfirmed && type === 'session_update' && data.sessionUpdate === 'config_option_update') return;
    const event = super.emit(s, type, data);
    this.changed?.(s, type);
    return event;
  }

  /**
   * Project one session for the Host.
   *
   * Typed as `any` on purpose: the projection carries the Host-only fields and
   * the filtered catalogue, while `SessionSnapshot` describes the base record.
   */
  snapshot(id?: string): any {
    const value = super.snapshot(id as string);
    if (!id) return value;
    const s = this.get(id);
    if (s.switching && s.previousModelState) Object.assign(value, s.previousModelState);
    // Only an explicit archive is read-only. A recovered or disconnected
    // session is resumable: its binding still names the engine session, and the
    // next prompt reopens it (see CopilotManager.resume).
    return { ...value, state: value.state === 'archived' ? 'archived' : s.loginRequired ? 'login_required' : value.state,
      readonly: value.state === 'archived', recovery: value.state === 'archived' ? 'readonly_archive' : 'resumable',
      models: s.loginRequired ? { currentModelId: null, availableModels: [] } : modelState(this.engine, value.models, value.configOptions),
      configOptions: s.loginRequired ? [] : filterConfig(this.engine, value.configOptions),
      events: value.events.map(event => exposedEvent(event, this.engine, s.loginRequired)) };
  }

  /**
   * Change the engine's reasoning effort on a live idle session.
   * @param id - session id
   * @param effort - DSH reasoning-effort id (max degrades to xhigh when absent)
   * @returns a snapshot carrying the confirmed config options
   */
  /**
   * Reopen the external session behind a recovered binding.
   *
   * Switching model or effort on a conversation that survived a restart must
   * reconnect first; otherwise the RPC has no live connection to target.
   *
   * @param id - plugin session id.
   * @returns void
   */
  async ensureLive(id: string, selection: { readonly modelId?: string; readonly reasoningEffort?: string } = {}): Promise<void> {
    const s = this.get(id);
    if (s.state === 'idle' && !s.dead && s.connection && s.process) {
      if (selection.modelId || selection.reasoningEffort) await this.alignSelection(s, selection);
      this.scheduleIdleReap(s);
      return;
    }
    await this.resume(id, selection);
  }
  async setEffort(id: string, effort?: string): Promise<EngineSnapshot> {
    const s = this.get(id);
    await this.ensureLive(id);
    if (s.state !== 'idle' || s.dead || s.loginRequired || s.switching) throw new Error('Reasoning effort switching requires a live idle authenticated session');
    const option = effortOption(s.configOptions);
    if (!option) throw new Error('This engine exposes no reasoning effort option');
    const value = effort === undefined ? undefined : normalizeEffort(s.configOptions ?? [], effort);
    if (value === undefined) throw new Error('Requested reasoning effort is not offered by this engine');
    const result = await s.connection!.agent.request('session/set_config_option', { sessionId: s.acpSessionId!, configId: option.id, value }, requestOptions(this.rpcTimeoutMs));
    s.configOptions = result.configOptions ?? s.configOptions;
    this.emit(s, 'session_update', { sessionUpdate: 'config_option_update', configOptions: s.configOptions });
    this.scheduleIdleReap(s);
    return this.snapshot(id);
  }
  async setModel(id: string, modelId: string): Promise<EngineSnapshot> {
    const s = this.get(id);
    await this.ensureLive(id);
    if (s.state !== 'idle' || s.dead || s.loginRequired || s.switching) throw new Error('Model switching requires a live idle authenticated session');
    const visible = modelState(this.engine, s.models, s.configOptions);
    if (!visible.availableModels.some(entry => entry.modelId === modelId)) throw new Error('Model was not advertised by this engine');
    const previous = { models: s.models, configOptions: s.configOptions };
    const option = modelOption(s.configOptions);
    s.switching = true; s.previousModelState = previous;
    try {
      if (option) {
        const result = await s.connection!.agent.request('session/set_config_option', { sessionId: s.acpSessionId!, configId: option.id, value: modelId }, requestOptions(this.rpcTimeoutMs));
        const confirmed = modelOption(result.configOptions ?? s.configOptions);
        if (confirmed?.currentValue !== modelId || !selectOptions(confirmed.options ?? []).some(entry => entry.value === modelId)) throw new Error('Agent did not confirm requested model');
        s.configOptions = result.configOptions ?? s.configOptions;
        s.models = { ...s.models, currentModelId: modelId };
        s.switchConfirmed = true;
        this.emit(s, 'session_update', { sessionUpdate: 'config_option_update', configOptions: s.configOptions });
      } else {
        // A successful set_model response is ACP's acknowledgement; no state changes precede it.
        await s.connection!.agent.request('session/set_model', { sessionId: s.acpSessionId!, modelId }, requestOptions(this.rpcTimeoutMs));
        s.models = { ...s.models, currentModelId: modelId };
        this.emit(s, 'model_confirmed', { modelId });
      }
      s.switching = false;
      this.scheduleIdleReap(s);
      return this.snapshot(id);
    } catch (error) {
      s.models = previous.models; s.configOptions = previous.configOptions;
      if (authenticationError(error)) { s.loginRequired = true; this.clearPermissions(s, 'authentication_required'); }
      throw error;
    } finally { s.switching = false; s.switchConfirmed = false; delete s.previousModelState; }
  }
  async prompt(id: string, content: PromptContent | undefined, options: PromptOptions = {}): Promise<PromptResult> {
    const s = this.get(id);
    // A retry is the documented reaction to a credential renewal window: the CLI
    // refreshes itself, so the login-required latch a first 401 set is released
    // before the same prompt is attempted again.
    if (options.retry) s.loginRequired = false;
    if (s.loginRequired || s.switching) throw new Error('Select an advertised model after official CLI login before prompting');
    // Wait for any in-flight background warm-up before checking model state.
    if (s.warming) {
      try { await s.warming; } catch { /* super.prompt will attempt resume or report the failure */ }
      if (s.loginRequired || s.switching) throw new Error('Select an advertised model after official CLI login before prompting');
    }
    const isLive = s.state === 'idle' && !s.dead && Boolean(s.connection) && Boolean(s.process);
    if (isLive) {
      if (!modelState(this.engine, s.models, s.configOptions).currentModelId) throw new Error('Select an advertised model after official CLI login before prompting');
    } else {
      const targetModel = options.modelId ?? s.models?.currentModelId ?? null;
      if (!targetModel) throw new Error('Select an advertised model after official CLI login before prompting');
      if (!options.modelId) options = { ...options, modelId: targetModel };
    }
    // A missing payload is rejected by the base manager's own block validation.
    return super.prompt(id, content as PromptContent, options);
  }
}

/** Host supplies authenticated identity and a validated cwd on every create. No identity comes from model output. */
export class UnifiedManager {
  readonly workspaceRoot: string;
  readonly stateDir: string;
  readonly engines: Record<string, EngineConfig>;
  readonly ownerIdentity: Identity | null;
  readonly env: Environment;
  readonly homeForIdentity: HomeResolver | undefined;
  readonly onEvent: ((event: HostEvent) => void) | undefined;
  readonly managerOptions: ForwardedOptions;
  readonly managers: Map<string, Promise<EngineManager>>;
  readonly bindings: Map<string, Binding>;
  readonly homes: Map<string, string>;
  readonly creating: Set<string>;
  writes: Promise<void>;
  disposed: boolean;
  readonly ready: Promise<void>;

  constructor({ workspaceRoot, stateDir, engines = {}, ownerIdentity, env = process.env, homeForIdentity, onEvent, ...managerOptions }: UnifiedManagerOptions) {
    if (!workspaceRoot || !stateDir) throw new Error('Explicit workspaceRoot and stateDir required');
    this.workspaceRoot = resolve(workspaceRoot); this.stateDir = resolve(stateDir);
    this.engines = engines; this.ownerIdentity = ownerIdentity ? identity(ownerIdentity) : null;
    this.env = env; this.homeForIdentity = homeForIdentity; this.onEvent = onEvent; this.managerOptions = managerOptions;
    this.managers = new Map(); this.bindings = new Map(); this.homes = new Map(); this.creating = new Set();
    this.writes = Promise.resolve(); this.disposed = false; this.ready = this.restore();
  }
  async restore(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    // Pin the official-HOME owner across Host restarts, rather than merely per process.
    const ownerPath = join(this.stateDir, 'owner.json');
    if (this.ownerIdentity) {
      try {
        const existing: IdentityInput = JSON.parse(await readFile(ownerPath, 'utf8'));
        if (identityKey(existing) !== identityKey(this.ownerIdentity)) throw new Error('Official HOME is bound to another owner identity');
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
        const { writeFile } = await import('node:fs/promises');
        try { await writeFile(ownerPath, JSON.stringify(this.ownerIdentity), { flag: 'wx', mode: 0o600 }); }
        catch (writeError) { if (errorCode(writeError) !== 'EEXIST' || identityKey(JSON.parse(await readFile(ownerPath, 'utf8'))) !== identityKey(this.ownerIdentity)) throw writeError; }
      }
    }
    try {
      for (const line of (await readFile(join(this.stateDir, 'homes.jsonl'), 'utf8')).split('\n')) {
        if (!line) continue;
        const record: { home: string; identity: string } = JSON.parse(line);
        this.homes.set(record.home, record.identity);
      }
    } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    if (this.ownerIdentity) {
      const owned = [this.env.HOME, ...Object.values(this.engines).map(entry => entry.home)].filter((home): home is string => typeof home === 'string' && home.length > 0);
      for (const home of new Set(owned)) {
        const canonical = await realpath(home);
        const occupied = this.homes.get(canonical);
        if (occupied && occupied !== identityKey(this.ownerIdentity)) throw new Error('Official HOME is bound to another identity');
        this.homes.set(canonical, identityKey(this.ownerIdentity));
      }
    }
    try {
      for (const line of (await readFile(join(this.stateDir, 'bindings.jsonl'), 'utf8')).split('\n')) {
        if (!line) continue;
        let b: Binding; try { b = JSON.parse(line); } catch { continue; }
        this.bindings.set(b.id, b);
      }
    } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    for (const b of this.bindings.values()) await this.managerFor(b, b.engine);
  }
  async managerFor(who: Identity, engine: string): Promise<EngineManager> {
    engineDefinition(engine);
    const key = `${identityKey(who)}:${engine}`;
    const cached = this.managers.get(key);
    if (cached) return cached;
    // Cache the promise before resolving HOME to avoid parallel create races.
    const pending = (async (): Promise<EngineManager> => {
      const config = this.engines[engine] ?? {};
      const isOwner = this.ownerIdentity !== null && identityKey(who) === identityKey(this.ownerIdentity);
      const configuredHome = await this.homeForIdentity?.({ ...identity(who), engine });
      const home = configuredHome ?? (isOwner ? config.home ?? this.env.HOME : null);
      if (!home) throw new Error('An explicit independent official CLI HOME is required for this identity');
      const canonicalHome = await realpath(home);
      const occupied = this.homes.get(canonicalHome);
      if (occupied && occupied !== identityKey(who)) throw new Error('CLI HOME is already bound to another identity');
      this.homes.set(canonicalHome, identityKey(who));
      await appendFile(join(this.stateDir, 'homes.jsonl'), JSON.stringify({ home: canonicalHome, identity: identityKey(who) }) + '\n', { mode: 0o600 });
      const defaults = engineDefinition(engine);
      const directory = digest(identityKey(who));
      const manager = new EngineManager({ ...this.managerOptions,
        workspaceRoot: join(this.workspaceRoot, directory, engine), stateDir: join(this.stateDir, directory, engine),
        executable: config.executable ?? defaults.executable, args: config.args ?? defaults.args,
        env: cliEnvironment(canonicalHome, config.env ?? this.env),
        clientInfo: { name: 'dsh-acp', version: '0.3.0' },
        onEvent: (event: SessionEvent, session: Session) => this.onEvent?.({ ...exposedEvent(event, engine, session.loginRequired), userId: who.userId, device: who.device, engine, dshSessionId: this.bindings.get(session.id)?.dshSessionId }),
      }, engine, (session: Session, type: string) => {
        const b = this.bindings.get(session.id);
        // Ignore startup default-model echoes until resume/alignSelection finishes.
        if (!b || session.state === 'starting') return;
        const models: ModelState = session.loginRequired ? { availableModels: [], currentModelId: null } : modelState(engine, session.models, session.configOptions);
        const actual = models.availableModels.find(entry => entry.modelId === models.currentModelId);
        // Retain the last confirmed model binding after auth expiry; availability is independently hidden.
        if (actual && (b.modelId !== actual.modelId || b.displayName !== actual.name)) {
          b.modelId = actual.modelId; b.displayName = actual.name; this.persist(b);
        }
      });
      await manager.ready; return manager;
    })();
    this.managers.set(key, pending);
    try { return await pending; } catch (error) { this.managers.delete(key); throw error; }
  }
  persist(binding: Binding): void {
    const line = JSON.stringify(binding) + '\n';
    this.writes = this.writes.then(() => appendFile(join(this.stateDir, 'bindings.jsonl'), line, { mode: 0o600 }));
    // Keep failures observable through flush/close, without unhandled rejection noise.
    this.writes.catch(() => {});
  }
  async create(input: CreateInput): Promise<SessionView> {
    await this.ready;
    if (this.disposed) throw new Error('Manager stopped');
    const who = identity(input); const { engine, dshSessionId, cwd, pinned, mcpServers } = input;
    engineDefinition(engine);
    if (typeof dshSessionId !== 'string' || !dshSessionId.trim() || typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error('Host must supply dshSessionId and validated absolute cwd');
    const activeKey = JSON.stringify([identityKey(who), dshSessionId]);
    if (this.creating.has(activeKey) || [...this.bindings.values()].some(b => b.dshSessionId === dshSessionId && identityKey(b) === identityKey(who))) throw new Error('DSH session binding already exists and is immutable');
    this.creating.add(activeKey);
    try {
      const manager = await this.managerFor(who, engine);
      const id = randomUUID(); const canonicalCwd = await realpath(cwd);
      const binding: Binding = { id, dshSessionId, ...who, engine, cwd: canonicalCwd, modelId: null, displayName: null };
      this.bindings.set(id, binding); this.persist(binding);
      try {
        await manager.create({ id, cwd: canonicalCwd, metadata: binding, pinned, mcpServers });
      } catch (error) {
        if (authenticationError(error)) { const s = manager.sessions.get(id); if (s) s.loginRequired = true; (error as { code?: string }).code = 'LOGIN_REQUIRED'; }
        throw error;
      }
      await this.writes;
      return this.snapshot({ ...who, id });
    } finally { this.creating.delete(activeKey); }
  }
  /**
   * Create and persist a binding immediately without spawning the CLI process yet.
   * Call `warm()` asynchronously in the background or let the first `prompt()` launch it.
   */
  async createDeferred(input: CreateDeferredInput): Promise<SessionView> {
    await this.ready;
    if (this.disposed) throw new Error('Manager stopped');
    const who = identity(input); const { engine, dshSessionId, cwd, modelId, displayName, initialize, pinned, mcpServers } = input;
    engineDefinition(engine);
    if (typeof dshSessionId !== 'string' || !dshSessionId.trim() || typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error('Host must supply dshSessionId and validated absolute cwd');
    if (typeof modelId !== 'string' || !modelId.trim() || !allowedModel(engine, modelId, displayName ?? '')) throw new Error('Model was not advertised by this engine');
    const activeKey = JSON.stringify([identityKey(who), dshSessionId]);
    if (this.creating.has(activeKey) || [...this.bindings.values()].some(b => b.dshSessionId === dshSessionId && identityKey(b) === identityKey(who))) throw new Error('DSH session binding already exists and is immutable');
    this.creating.add(activeKey);
    try {
      const manager = await this.managerFor(who, engine);
      const id = randomUUID(); const canonicalCwd = await realpath(cwd);
      const binding: Binding = { id, dshSessionId, ...who, engine, cwd: canonicalCwd, modelId, displayName: displayName ?? modelId };
      this.bindings.set(id, binding); this.persist(binding);
      await manager.createDeferred({ id, cwd: canonicalCwd, metadata: binding, modelId, initialize: initialize as InitializeResponse | undefined, pinned, mcpServers });
      await this.writes;
      return this.snapshot({ ...who, id });
    } finally { this.creating.delete(activeKey); }
  }
  /**
   * Replace the session's short-lived MCP descriptors after the Host recreates its bridge.
   *
   * @param input - identity, bound session, and new descriptors.
   * @returns whether the old idle ACP process was suspended.
   */
  async setMcpServers(input: SetMcpServersInput): Promise<{ readonly restarted: boolean }> {
    const { b, manager } = await this.bound(input);
    return manager.setMcpServers(b.id, input.mcpServers);
  }
  /** Ensure a deferred or suspended session's CLI process is started and aligned in background. */
  async warm(input: SessionRef & { modelId?: string; reasoningEffort?: string }): Promise<SessionView> {
    const { b, manager } = await this.bound(input);
    const targetModel = input.modelId ?? b.modelId ?? undefined;
    await manager.ensureLive(b.id, {
      ...(targetModel === undefined ? {} : { modelId: targetModel }),
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
    });
    await this.writes;
    return this.snapshot(input);
  }
  /** Whether this session currently owns a live, idle CLI process. */
  async isLive(input: SessionRef): Promise<boolean> {
    const { b, manager } = await this.bound(input);
    const s = manager.sessions.get(b.id);
    return Boolean(s && s.state === 'idle' && !s.dead && s.connection && s.process);
  }
  /** Update the target model on a non-live (deferred/suspended/warming) binding without blocking. */
  async setDeferredModel(input: SetModelInput & { displayName?: string | null }): Promise<SessionView> {
    const { b, manager } = await this.bound(input);
    if (!allowedModel(b.engine, input.modelId, input.displayName ?? '')) throw new Error('Model was not advertised by this engine');
    const s = manager.get(b.id);
    b.modelId = input.modelId;
    b.displayName = input.displayName ?? input.modelId;
    s.models = { ...s.models, currentModelId: input.modelId };
    this.persist(b);
    await this.writes;
    return this.snapshot(input);
  }
  /** Gracefully suspend an idle/starting CLI process while keeping the session resumable. */
  async suspendSession(input: SessionRef, reason?: string): Promise<{ ok: boolean; closed: boolean }> {
    const { b, manager } = await this.bound(input);
    return manager.suspendSession(b.id, reason);
  }
  async prepare(input: CreateInput): Promise<SessionView> {
    try { return await this.create(input); }
    catch (error) {
      if (errorCode(error) !== 'LOGIN_REQUIRED') throw error;
      const who = identity(input);
      const binding = [...this.bindings.values()].find(b => b.dshSessionId === input.dshSessionId && identityKey(b) === identityKey(who));
      if (binding) return this.snapshot({ ...who, id: binding.id });
      throw new Error('Authentication failure lost its durable session binding');
    }
  }
  async discover(input: CreateInput): Promise<SessionView> { return this.prepare(input); }
  async bound(input: SessionRef): Promise<{ b: Binding; manager: EngineManager }> {
    await this.ready; const who = identity(input); const b = this.bindings.get(input.id);
    if (!b || identityKey(b) !== identityKey(who) || (input.dshSessionId && input.dshSessionId !== b.dshSessionId)) throw new Error('Session does not belong to this identity');
    return { b, manager: await this.managerFor(who, b.engine) };
  }
  /**
   * The durable handles this identity owns, for a Host re-attaching after a restart.
   *
   * Deliberately journal-free: a recovered deployment can hold hundreds of
   * bindings, and event projection is only needed for a session being viewed.
   *
   * @param who - owner identity.
   * @returns one handle per persisted binding of that identity.
   */
  async durableHandles(who: IdentityInput): Promise<DurableSessionHandle[]> {
    await this.ready;
    const target = identity(who);
    const handles: DurableSessionHandle[] = [];
    for (const binding of this.bindings.values()) {
      if (identityKey(binding) !== identityKey(target)) continue;
      const manager = await this.managerFor(binding, binding.engine);
      const session = manager.sessions.get(binding.id);
      handles.push({ ...binding, state: session?.state ?? 'suspended', ...(session?.acpSessionId === undefined ? {} : { acpSessionId: session.acpSessionId }), ...(session?.initialize === undefined ? {} : { initialize: session.initialize }), 'readonly': session?.state === 'archived' });
    }
    return handles;
  }
  async snapshot(input: SessionRef): Promise<SessionView>;
  async snapshot(input: SessionListRef): Promise<SessionView[]>;
  async snapshot(input: SessionRef | SessionListRef): Promise<SessionView | SessionView[]> {
    await this.ready;
    if (!input.id) {
      const who = identity(input);
      return Promise.all([...this.bindings.values()].filter(b => identityKey(b) === identityKey(who)).map(b => this.snapshot({ ...who, id: b.id } as SessionRef)));
    }
    const { b, manager } = await this.bound(input as SessionRef);
    const value = manager.snapshot(b.id) as EngineSnapshot;
    return { ...value, ...b, pending: value.pending.map(p => ({ ...p, userId: b.userId, device: b.device, dshSessionId: b.dshSessionId })) };
  }
  async prompt(input: PromptInput, content: PromptContent | undefined = input.text, options: PromptOptions = {}): Promise<PromptResult> { const { b, manager } = await this.bound(input); return manager.prompt(b.id, content, options); }
  async waitForTurn(input: SessionRef): Promise<void> { const { b, manager } = await this.bound(input); await manager.get(b.id).work; }
  async setModel(input: SetModelInput): Promise<SessionView> { const { b, manager } = await this.bound(input); await manager.setModel(b.id, input.modelId); await this.writes; return this.snapshot(input); }
  /**
   * Apply one reasoning-effort tier to a live idle Session of this identity.
   *
   * The Host selects both the model and its reasoning tier through this facade,
   * so the tier has to be routed to the owning engine exactly like setModel: the
   * per-engine manager owns the ACP `session/set_config_option` call. The tier
   * arrives as the second argument (matching prompt()) or in the input object.
   * @param input - identity plus the plugin session id.
   * @param effort - DSH reasoning-effort id.
   * @returns the refreshed snapshot carrying the confirmed config options.
   */
  async setEffort(input: SetEffortInput, effort: string | undefined = input.effort): Promise<SessionView> {
    const { b, manager } = await this.bound(input);
    await manager.setEffort(b.id, effort);
    await this.writes;
    return this.snapshot(input);
  }
  async approve(input: ApproveInput): Promise<{ ok: boolean }> { const { b, manager } = await this.bound(input); return manager.approve({ ...input, id: b.id }); }
  async cancel(input: SessionRef): Promise<{ ok: boolean }> { const { b, manager } = await this.bound(input); return manager.cancel(b.id); }
  async closeSession(input: SessionRef): Promise<{ ok: boolean }> { const { b, manager } = await this.bound(input); return manager.closeSession(b.id); }
  async close(): Promise<void> { this.disposed = true; await this.ready; await Promise.all([...this.managers.values()].map(async m => (await m).close())); await this.writes; }
}
export { UnifiedManager as UnifiedMainChatManager };
