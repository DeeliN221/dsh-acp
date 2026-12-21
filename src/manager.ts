import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { mkdir, realpath, readFile, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
// Selection helpers live with the engine policy; the modules refer to each
// other only through functions called after both are evaluated.
import { modelOption, effortOption, normalizeEffort } from './engines.ts';
import type {
  ClientConnection,
  ContentBlock,
  Implementation,
  InitializeResponse,
  NewSessionResponse,
  NewSessionRequest,
  PermissionOption,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  SendRequestOptions,
  SessionUpdate,
  TextContent,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk';

/**
 * Payload carried by one journal event.
 *
 * This is the JSON boundary: every event payload is persisted verbatim to
 * `display.jsonl` and replayed to host projections, and the subscription engine
 * manager adds its own event types. Known keys stay typed; the open index
 * signature is the documented escape hatch for protocol-shaped JSON.
 */
export interface EventData {
  [key: string]: any;
  message?: string;
  sessionUpdate?: string;
  turnId?: string | null;
  requestId?: string;
  optionId?: string | null;
  reason?: string;
}

/** One entry of the display journal (also the `onEvent` projection unit). */
export interface SessionEvent {
  id: string;
  seq: number;
  at: string;
  type: string;
  data: EventData;
}

/** A model as advertised by the engine. */
export interface ModelInfo {
  modelId: string;
  name: string;
}

/**
 * Model catalogue of a session.
 *
 * ACP v1 stable has no model state; the CLI engines this plugin drives return
 * it as a vendor extension on `session/new` and `config_option_update`.
 */
export interface ModelState {
  currentModelId: string | null;
  availableModels?: ModelInfo[];
}

/** Live context-window report from an engine `usage_update`. */
export interface ContextUsage {
  used: number;
  size?: number;
}

/** Lifecycle state this manager itself drives. */
export type SessionState = 'starting' | 'idle' | 'running' | 'cancelling' | 'disconnected' | 'suspended' | 'archived';

/**
 * State of a snapshot projection.
 *
 * Projections may derive additional states (`login_required`); the closed union
 * above stays the internal lifecycle.
 */
export type ProjectedState = SessionState | (string & {});

/** One plugin session and everything the manager tracks for it. */
export interface Session {
  id: string;
  state: SessionState;
  events: SessionEvent[];
  seq: number;
  turn: string | null;
  cwd?: string;
  /** Session-only MCP descriptors; kept in memory and omitted from persistence and projections. */
  mcpServers?: NewSessionRequest['mcpServers'];
  metadata?: unknown;
  /** `session/update` notifications that arrived before `session/new` answered. */
  startupUpdates?: SessionNotification[];
  acpSessionId?: string;
  models?: ModelState | null;
  configOptions?: SessionConfigOption[];
  initialize?: InitializeResponse;
  /** Set while `session/load` replays the engine's own transcript; those updates are not journalled twice. */
  replay?: boolean;
  context?: ContextUsage;
  persistenceError?: string;
  dead?: boolean;
  process?: ChildProcessWithoutNullStreams;
  connection?: ClientConnection;
  work?: Promise<void>;
  /** Coalesces concurrent startup/resume callers so prompts wait for warm-up instead of failing. */
  warming?: Promise<'load' | 'new'> | null;
  /** Last activity timestamp (ms) used for idle reaping and LRU eviction. */
  lastActiveAt?: number;
  /** Whether this session has ever executed a user prompt turn. */
  hasTurns?: boolean;
  /** This upstream conversation has yet to receive its first prompt. */
  freshContext?: boolean;
  /** Pinned sessions (e.g. discovery probes) are excluded from regular idle eviction. */
  pinned?: boolean;
  idleTimer?: NodeJS.Timeout | null;
  cancelTimer?: NodeJS.Timeout | null;
  /** Cleared by `prompt(..., {retry})` and set by the subscription engine on auth errors. */
  loginRequired?: boolean;
  // Model/effort switching is owned by the subscription engine manager (unified-manager.ts).
  switching?: boolean;
  switchConfirmed?: boolean;
  previousModelState?: { models?: ModelState | null; configOptions?: SessionConfigOption[] };
}

/** A pending `session/request_permission` decision. */
export interface PendingPermission {
  requestId: string;
  sessionId: string;
  acpSessionId?: string;
  turnId: string | null;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
  expiresAt: number;
  resolve: (response: RequestPermissionResponse) => void;
  timer?: NodeJS.Timeout;
}

/** The public (host-facing) part of a pending permission. */
export type PendingPermissionView = Omit<PendingPermission, 'resolve' | 'timer'>;

/** Snapshot of every session, without the per-session journal. */
export interface SessionSummary {
  id: string;
  acpSessionId?: string;
  state: SessionState;
  cwd?: string;
  seq: number;
}

/** Snapshot of one session, including its journal and pending permissions. */
export interface SessionSnapshot {
  id: string;
  acpSessionId?: string;
  state: ProjectedState;
  cwd?: string;
  models?: ModelState | null;
  configOptions?: SessionConfigOption[];
  initialize?: InitializeResponse;
  /** Set while `session/load` replays the engine's own transcript; those updates are not journalled twice. */
  replay?: boolean;
  context?: ContextUsage;
  persistenceError?: string;
  seq: number;
  events: SessionEvent[];
  pending: PendingPermissionView[];
}

/** Result of `session/new`: the ACP payload plus the engine's model catalogue. */
export type NewSessionResult = NewSessionResponse & { models?: ModelState | null };

/** Receipt of a started turn. */
export interface PromptResult {
  id: string;
  acpSessionId?: string;
  turnId: string;
  /** How a turn that arrived on a stale session restored its engine side. */
  resumed?: 'load' | 'new';
}

/** Constructor options. `workspaceRoot` and `stateDir` are validated at runtime. */
export interface ManagerOptions {
  workspaceRoot?: string;
  stateDir?: string;
  executable?: string;
  args?: string[];
  permissionTtlMs?: number;
  rpcTimeoutMs?: number;
  /** Bound for reconnecting one persisted external session (`session/load` replays history). */
  resumeTimeoutMs?: number;
  cancelGraceMs?: number;
  maxSessions?: number;
  /** Idle TTL (ms) after which a live session with turns is suspended; 0 disables. */
  sessionIdleMs?: number;
  /** Shorter idle TTL (ms) for blank sessions that never ran a turn; defaults to `sessionIdleMs`. */
  blankSessionIdleMs?: number;
  /** Evict the oldest idle non-pinned live session when `maxSessions` is reached. */
  evictIdle?: boolean;
  /** Grace window (ms) between SIGTERM and SIGKILL on process groups. */
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  onEvent?: (event: SessionEvent, session: Session) => void;
  clientInfo?: Implementation;
}

/** `create()` options; the id is generated when omitted. */
export interface CreateOptions {
  id?: string;
  cwd?: string;
  metadata?: unknown;
  pinned?: boolean;
  /** MCP descriptors for this session only; never persist or project credentials. */
  mcpServers?: NewSessionRequest['mcpServers'];
}

/** `createDeferred()` options: registers a resumable session without spawning a CLI yet. */
export interface CreateDeferredOptions extends CreateOptions {
  modelId?: string | null;
  initialize?: InitializeResponse;
}

/** `prompt()` options. */
export interface PromptOptions {
  retry?: boolean;
  /**
   * Visible-history preamble for a turn that has to rebuild a lost external
   * session. Applied only when the manager had to create a fresh engine
   * session; an engine-side `session/load` keeps its own context.
   */
  continuation?: string;
  /** Model the new engine session must adopt (a rebuilt engine starts at its own default). */
  modelId?: string;
  /** Reasoning tier to re-apply with the model. */
  reasoningEffort?: string;
}

/** `approve()` options: identity, permission request and the chosen option. */
export interface ApproveRequest {
  id: string;
  acpSessionId?: string;
  requestId: string;
  turnId: string | null;
  optionId: string | null;
}

/** A live session always carries a pre-session-new update buffer. */
interface LiveSession extends Session {
  startupUpdates: SessionNotification[];
}

function applyConfig(s: Session, options: SessionConfigOption[] | null | undefined): void {
  if(!Array.isArray(options))return;
  s.configOptions=options;
  const model=options.find(o=>o.type==='select'&&(o.category==='model'||(!o.category&&o.id==='model')));
  if(typeof model?.currentValue==='string')s.models={...s.models,currentModelId:model.currentValue};
}
function applyUpdate(s: Session, update: SessionUpdate): void {
  if(update.sessionUpdate==='config_option_update')applyConfig(s,update.configOptions);
  // The engine's own live context report: the only source of the window share a
  // subscription Session can show, because ACP has no model request header.
  if(update.sessionUpdate==='usage_update'){
    const used=Number(update.used),size=Number(update.size);
    if(Number.isFinite(used)&&used>=0)s.context={used,...(Number.isFinite(size)&&size>0?{size}:{})};
  }
}
const PROMPT_TEXT_LIMIT=32000;
/**
 * Validate one `session/prompt` payload.
 *
 * ACP carries `text` and `image` content; a string stays accepted so a caller
 * that only has text keeps working.
 */
function promptBlocks(content: string | ContentBlock[]): ContentBlock[] {
  if(typeof content==='string'){
    if(!content.trim()||content.length>PROMPT_TEXT_LIMIT)throw new Error('Prompt must contain 1–32000 characters');
    return [{type:'text',text:content}];
  }
  if(!Array.isArray(content)||!content.length)throw new Error('Prompt must contain at least one content block');
  let text=0;
  const blocks=content.map((block): ContentBlock => {
    if(block?.type==='text'){
      if(typeof block.text!=='string'||!block.text.length)throw new Error('Prompt text blocks must be non-empty strings');
      text+=block.text.length;
      return {type:'text',text:block.text};
    }
    if(block?.type==='image'){
      if(typeof block.data!=='string'||!block.data.length||typeof block.mimeType!=='string'||!block.mimeType.startsWith('image/'))throw new Error('Prompt image blocks require base64 data and an image media type');
      return {type:'image',data:block.data,mimeType:block.mimeType};
    }
    throw new Error('Unsupported prompt content block');
  });
  if(text>PROMPT_TEXT_LIMIT)throw new Error('Prompt must contain 1–32000 characters');
  return blocks;
}
/** Redact credentials from anything a child process, the SDK or a caller can throw. */
const safeError = (error: unknown): string => String((error as { message?: unknown } | null | undefined)?.message ?? error).replace(/(?:Bearer\s+|gh[pousr]_|github_pat_)[^\s"']+/gi, '[redacted]').slice(0, 600);
/**
 * The child environment for the official CLI: an allow-list of the host's own
 * variables, never DSH credentials or model-route tokens.
 */
export function subscriptionEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  // No provider/token injection from DSH or its model routes. CLI reads its own official login.
  const out: Record<string, string> = {};
  for (const key of ['PATH','HOME','USERPROFILE','XDG_CONFIG_HOME','XDG_DATA_HOME','TMPDIR','TEMP','SystemRoot','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY','LANG']) { const value = env[key]; if (value) out[key] = value; }
  return out;
}
/** Send a signal to a spawned CLI and its entire POSIX process group (including MCP children). */
function signalProcessTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (typeof pid === 'number' && pid > 0 && process.platform !== 'win32') {
    try { process.kill(-pid, signal); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
    }
  }
  try { child.kill(signal); } catch { /* already exited */ }
}

/** Terminate a spawned CLI process tree with SIGTERM -> grace -> SIGKILL. */
function killProcessTree(child: ChildProcessWithoutNullStreams | undefined, graceMs: number): Promise<void> {
  if (!child) return Promise.resolve();
  try { child.stdin?.end(); } catch { /* ignore */ }
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolveExit) => {
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(settleTimer);
      child.off('exit', done);
      child.off('close', done);
      resolveExit();
    };
    child.once('exit', done);
    child.once('close', done);
    signalProcessTree(child, 'SIGTERM');
    forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) signalProcessTree(child, 'SIGKILL');
      settleTimer = setTimeout(done, 250);
      settleTimer.unref?.();
    }, Math.max(50, graceMs));
    forceTimer.unref?.();
  });
}

export class CopilotManager {
  workspaceRoot: string;
  stateDir: string;
  executable: string;
  args: string[];
  permissionTtlMs: number;
  rpcTimeoutMs: number;
  resumeTimeoutMs: number;
  cancelGraceMs: number;
  maxSessions: number;
  sessionIdleMs: number;
  blankSessionIdleMs: number;
  evictIdle: boolean;
  killGraceMs: number;
  onEvent?: (event: SessionEvent, session: Session) => void;
  clientInfo: Implementation;
  env: Record<string, string>;
  sessions: Map<string, Session>;
  pending: Map<string, PendingPermission>;
  liveProcesses: Set<ChildProcessWithoutNullStreams>;
  private exitHookAttached: boolean;
  private readonly onProcessExit: () => void;
  writes: Promise<void>;
  disposed: boolean;
  starting: number;
  ready: Promise<void>;
  constructor({ workspaceRoot, stateDir, executable = 'copilot', args = ['--acp','--stdio'], permissionTtlMs = 120000, rpcTimeoutMs = 30000, resumeTimeoutMs = 120000, cancelGraceMs = 5000, maxSessions = 8, sessionIdleMs = 0, blankSessionIdleMs = 0, evictIdle = false, killGraceMs = 1500, env, onEvent, clientInfo = {name:'dsh-acp',version:'0.3.0'} }: ManagerOptions = {}) {
    if (!workspaceRoot || !stateDir) throw new Error('workspaceRoot and stateDir must be explicit dedicated directories');
    this.workspaceRoot = resolve(workspaceRoot); this.stateDir = resolve(stateDir);
    this.executable = executable; this.args = args;
    this.permissionTtlMs = permissionTtlMs; this.rpcTimeoutMs = rpcTimeoutMs; this.resumeTimeoutMs = Math.max(resumeTimeoutMs, rpcTimeoutMs); this.cancelGraceMs = cancelGraceMs; this.maxSessions = maxSessions;
    this.sessionIdleMs = Math.max(0, Number(sessionIdleMs) || 0);
    this.blankSessionIdleMs = Math.max(0, Number(blankSessionIdleMs) || 0);
    this.evictIdle = Boolean(evictIdle);
    this.killGraceMs = Math.max(50, Number(killGraceMs) || 1500);
    this.onEvent = onEvent; this.clientInfo = clientInfo;
    this.env = subscriptionEnvironment(env); this.sessions = new Map(); this.pending = new Map(); this.liveProcesses = new Set(); this.exitHookAttached = false;
    this.onProcessExit = () => { for (const child of this.liveProcesses) signalProcessTree(child, 'SIGTERM'); };
    this.writes = Promise.resolve(); this.disposed = false; this.starting = 0;
    this.ready = this.restore();
  }
  private trackProcess(child: ChildProcessWithoutNullStreams): void {
    this.liveProcesses.add(child);
    if (!this.exitHookAttached) {
      this.exitHookAttached = true;
      process.once('exit', this.onProcessExit);
    }
    const untrack = () => {
      this.liveProcesses.delete(child);
      if (this.liveProcesses.size === 0 && this.exitHookAttached) {
        this.exitHookAttached = false;
        process.off('exit', this.onProcessExit);
      }
    };
    child.once('exit', untrack);
    child.once('close', untrack);
  }
  clearIdleTimer(s: Session): void {
    if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null; }
  }
  scheduleIdleReap(s: Session): void {
    this.clearIdleTimer(s);
    s.lastActiveAt = Date.now();
    if (this.disposed || s.dead || s.pinned || s.state !== 'idle' || !s.process) return;
    const ttl = s.hasTurns ? this.sessionIdleMs : (this.blankSessionIdleMs || this.sessionIdleMs);
    if (ttl <= 0) return;
    const timer = setTimeout(() => {
      s.idleTimer = null;
      if (this.disposed || s.dead || s.state !== 'idle' || s.turn !== null || !s.process) return;
      this.suspendSession(s.id, s.hasTurns ? 'idle_timeout' : 'blank_idle_timeout');
    }, ttl);
    timer.unref?.();
    s.idleTimer = timer;
  }
  private liveSessionCount(): number {
    return this.starting + [...this.sessions.values()].filter(s => s.process && !s.dead && s.state !== 'starting').length;
  }
  private ensureCapacity(excludeId?: string): void {
    while (this.liveSessionCount() >= this.maxSessions && this.evictIdle) {
      const candidates = [...this.sessions.values()].filter(s =>
        s.id !== excludeId && s.state === 'idle' && !s.dead && s.process && s.turn === null && !s.pinned,
      );
      if (!candidates.length) break;
      // Prefer suspending blank (unused) sessions first, then least-recently-active.
      candidates.sort((a, b) => {
        const blankDiff = Number(Boolean(a.hasTurns)) - Number(Boolean(b.hasTurns));
        if (blankDiff !== 0) return blankDiff;
        return (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0);
      });
      this.suspendSession(candidates[0]!.id, 'lru_evicted');
    }
    if (this.liveSessionCount() >= this.maxSessions) throw new Error('Active session limit reached');
  }
  async restore(): Promise<void> {
    await mkdir(this.workspaceRoot, { recursive: true, mode: 0o700 }); await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.workspaceRoot = await realpath(this.workspaceRoot);
    try {
      const lines = (await readFile(join(this.stateDir, 'display.jsonl'), 'utf8')).trim().split('\n');
      for (const line of lines) { if (!line) continue; let e: SessionEvent; try { e = JSON.parse(line) as SessionEvent; } catch { continue; }
        // A recovered journal is not read-only: the external process is gone, but
        // the engine session id and the negotiated capabilities survive here, so
        // the next prompt can `session/load` (or rebuild) the same conversation.
        if (e.type === 'session_created') this.sessions.set(e.id, { ...e.data, id: e.id, state: 'suspended', events: [], seq: 0, turn: null, hasTurns: false });
        const s = this.sessions.get(e.id); if (s) { s.events.push(e); s.seq = Math.max(s.seq, e.seq);
          if (e.type === 'session_ready') { s.freshContext = true; s.acpSessionId = e.data.sessionId; s.models = e.data.models; applyConfig(s,e.data.configOptions); }
          if (e.type === 'initialized') s.initialize = e.data as unknown as InitializeResponse;
          if (e.type === 'session_resumed' && typeof e.data.sessionId === 'string') {
            s.acpSessionId = e.data.sessionId;
            if (e.data.via === 'new') s.freshContext = true;
          }
          if (e.type === 'user_message' || e.type === 'turn_finished') { s.hasTurns = true; s.freshContext = false; }
          if(e.type==='session_update')applyUpdate(s,e.data as SessionUpdate); }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  emit(s: Session, type: string, data: EventData): SessionEvent {
    const e: SessionEvent = { id: s.id, seq: ++s.seq, at: new Date().toISOString(), type, data };
    s.events.push(e);
    // The journal is display evidence only: never replay prompts into a replacement process.
    this.writes = this.writes.then(() => appendFile(join(this.stateDir, 'display.jsonl'), JSON.stringify(e)+'\n', { mode: 0o600 })).catch(error => { s.persistenceError = safeError(error); });
    if (this.onEvent) { try { this.onEvent(e,s); } catch (error) { if(!s.dead)this.fail(s,new Error('Host projection failed: '+safeError(error))); } }
    return e;
  }
  get(id: string): Session { const s = this.sessions.get(id); if (!s) throw new Error('Unknown plugin session'); return s; }
  snapshot(): SessionSummary[];
  snapshot(id: string): SessionSnapshot;
  snapshot(id?: string): SessionSnapshot | SessionSummary[];
  snapshot(id?: string): SessionSnapshot | SessionSummary[] {
    const project = (s: Session): SessionSnapshot => ({ id:s.id, acpSessionId:s.acpSessionId, state:s.state, cwd:s.cwd, models:s.models, configOptions:s.configOptions, initialize:s.initialize, context:s.context, persistenceError:s.persistenceError, seq:s.seq, events:s.events, pending:[...this.pending.values()].filter(p=>p.sessionId===s.id).map(({resolve,timer,...p})=>p) });
    return id ? project(this.get(id)) : [...this.sessions.values()].map(s=>({id:s.id,acpSessionId:s.acpSessionId,state:s.state,cwd:s.cwd,seq:s.seq}));
  }
  /**
   * Register a resumable session without spawning its CLI process yet.
   *
   * Lets callers bind a DSH session immediately and warm the CLI process
   * asynchronously in the background (or lazily on the first prompt).
   */
  async createDeferred({id = randomUUID(), cwd: requestedCwd, metadata, modelId, initialize, pinned = false, mcpServers}: CreateDeferredOptions = {}): Promise<SessionSnapshot> {
    await this.ready; if (this.disposed) throw new Error('Manager stopped');
    if(typeof id!=='string'||!/^[-a-zA-Z0-9_]{1,160}$/.test(id))throw new Error('Invalid session identity');
    if(this.sessions.has(id))throw new Error('Session identity already exists');
    const cwd = requestedCwd === undefined ? join(this.workspaceRoot,id) : resolve(requestedCwd);
    if(requestedCwd === undefined) await mkdir(cwd,{mode:0o700});
    if ((await realpath(cwd)) !== cwd) throw new Error('Workspace symlinks are forbidden');
    if(this.sessions.has(id))throw new Error('Session identity already exists');
    if (this.disposed) throw new Error('Manager stopped during session startup');
    const session: Session = {
      id, cwd, metadata, state: 'suspended', events: [], seq: 0, turn: null,
      hasTurns: false, pinned, lastActiveAt: Date.now(),
      ...(modelId ? { models: { currentModelId: modelId } } : {}),
      ...(initialize ? { initialize } : {}),
      ...(mcpServers === undefined ? {} : { mcpServers: structuredClone(mcpServers) }),
    };
    this.sessions.set(id, session);
    this.emit(session, 'session_created', { cwd, metadata });
    return this.snapshot(id);
  }
  private negotiatedServers(session: Session): NewSessionRequest['mcpServers'] {
    const capabilities = session.initialize?.agentCapabilities?.mcpCapabilities;
    return structuredClone((session.mcpServers ?? []).filter(server => {
      if (!('type' in server)) return true;
      return server.type === 'http' ? capabilities?.http === true : capabilities?.sse === true;
    }));
  }

  async create({id = randomUUID(), cwd: requestedCwd, metadata, pinned = false, mcpServers}: CreateOptions = {}): Promise<SessionSnapshot> {
    await this.ready; if (this.disposed) throw new Error('Manager stopped');
    if(typeof id!=='string'||!/^[-a-zA-Z0-9_]{1,160}$/.test(id))throw new Error('Invalid session identity');
    if(this.sessions.has(id))throw new Error('Session identity already exists');
    this.ensureCapacity(id);
    this.starting++;
    const cwd = requestedCwd === undefined ? join(this.workspaceRoot,id) : resolve(requestedCwd);
    let s: Session | undefined;
    try {
      if(requestedCwd === undefined) await mkdir(cwd,{mode:0o700});
      if ((await realpath(cwd)) !== cwd) throw new Error('Workspace symlinks are forbidden');
      if(this.sessions.has(id))throw new Error('Session identity already exists');
      if (this.disposed) throw new Error('Manager stopped during session startup');
      const session: LiveSession = {id,cwd,metadata,state:'starting',events:[],seq:0,turn:null,startupUpdates:[],hasTurns:false,pinned,lastActiveAt:Date.now(),...(mcpServers === undefined ? {} : {mcpServers: structuredClone(mcpServers)})}; s = session; this.sessions.set(id,session);
      this.emit(session,'session_created',{cwd,metadata});
      await this.wire(session, cwd);
      const result = await session.connection!.agent.request('session/new',{cwd,mcpServers:this.negotiatedServers(session)},this.requestOptions()) as NewSessionResult;
      if(session.dead || this.disposed) throw new Error('Session closed during session/new');
      session.freshContext = true; session.acpSessionId = result.sessionId; session.models = result.models; applyConfig(session,result.configOptions); session.state = 'idle'; this.emit(session,'session_ready',result);
      for(const notification of session.startupUpdates)if(notification.sessionId===session.acpSessionId){applyUpdate(session,notification.update);this.emit(session,'session_update',notification.update);}
      session.startupUpdates=[];
      this.scheduleIdleReap(session);
      return this.snapshot(id);
    } catch(error) { if(s) this.fail(s,error); throw new Error(safeError(error)); } finally { this.starting--; }
  }
  /**
   * Replace one session's in-memory MCP descriptors and restart its idle CLI.
   *
   * @param id - plugin session id.
   * @param mcpServers - replacement descriptors for this session only.
   * @returns whether a live CLI was suspended for the replacement.
   */
  setMcpServers(id: string, mcpServers: NewSessionRequest['mcpServers']): { readonly restarted: boolean } {
    const s = this.get(id);
    if (isDeepStrictEqual(s.mcpServers ?? [], mcpServers)) return { restarted: false };
    if (s.state === 'starting' || s.state === 'running' || s.state === 'cancelling' || s.warming) throw new Error('MCP descriptors cannot change while the session is starting or running');
    s.mcpServers = structuredClone(mcpServers);
    const restarted = s.state === 'idle' && Boolean(s.process || s.connection);
    if (restarted) this.suspendSession(id, 'mcp_descriptors_updated');
    return { restarted };
  }
  /**
   * The pinned SDK 2.8 types only its own request options; the legacy abort
   * `signal` this build has always forwarded stays as-is at runtime.
   *
   * @param timeoutMs - per-request bound.
   * @returns request options carrying an abort signal.
   */
  requestOptions(timeoutMs: number = this.rpcTimeoutMs): SendRequestOptions { return ({signal: AbortSignal.timeout(timeoutMs)} as SendRequestOptions); }
  /**
   * Spawn one engine process and finish its ACP handshake.
   *
   * Only the live connection and the negotiated `initialize` result are owned
   * here; `session/new`, `session/load` and their projections belong to the
   * caller, so a reconnect can reuse exactly this step.
   *
   * @param s - session record this process serves.
   * @param cwd - inherited working directory of the engine.
   * @returns the negotiated initialize response.
   */
  async wire(s: Session, cwd: string): Promise<InitializeResponse> {
    s.startupUpdates ??= [];
    const child = s.process = spawn(this.executable, this.args, {
      cwd,
      env: this.env,
      stdio: ['pipe','pipe','pipe'],
      // Dedicated POSIX process group so terminating the CLI also reaps any
      // child/grandchild MCP servers it spawned (preventing orphan processes).
      ...(process.platform === 'win32' ? {} : { detached: true }),
    });
    this.trackProcess(child);
    // Every lifecycle edge names the exact child/connection it belongs to: a
    // replacement process (resume) must not be failed by its predecessor's
    // late exit or close callbacks.
    const current = (): boolean => s.process === child && !s.dead && !this.disposed;
    child.stderr.on('data', () => {}); // CLI logs may contain sensitive data; do not persist them.
    child.once('error', error => { if (current()) this.fail(s, error); });
    child.once('exit', (code, signal) => { if (current()) this.fail(s, new Error('Copilot process exited: '+code+' '+signal)); });
    const app = client().onRequest('session/request_permission', ({params}) => this.permission(s,params))
      .onNotification('session/update', ({params}) => {
        if(s.dead || s.replay) return;
        if(!s.acpSessionId){if(s.startupUpdates!.length>=256){this.fail(s,new Error('Too many startup session updates'));return;}s.startupUpdates!.push(params);return;}
        if(params.sessionId===s.acpSessionId){applyUpdate(s,params.update);this.emit(s,'session_update',params.update);}
      });
    const connection: ClientConnection = app.connect(ndJsonStream(Writable.toWeb(child.stdin),Readable.toWeb(child.stdout)));
    s.connection = connection;
    connection.closed.then(()=>{ if (current() && s.connection === connection) this.fail(s,new Error('ACP connection closed')); });
    const initialize = await connection.agent.request('initialize',{protocolVersion:PROTOCOL_VERSION,clientCapabilities:{},clientInfo:this.clientInfo},this.requestOptions());
    s.initialize = initialize;
    if(s.dead || this.disposed) throw new Error('Session closed during initialize');
    this.emit(s,'initialized',initialize);
    return initialize;
  }
  /**
   * Bring one recovered, deferred, or disconnected external session back to life.
   *
   * Concurrent callers coalesce onto the same in-flight `warming` promise so a
   * prompt arriving during background warm-up waits cleanly instead of failing.
   *
   * @param id - plugin session id.
   * @returns how the external side was restored.
   */
  async resume(id: string, selection: { readonly modelId?: string; readonly reasoningEffort?: string } = {}): Promise<'load' | 'new'> {
    await this.ready; if (this.disposed) throw new Error('Manager stopped');
    const s = this.get(id);
    if (s.warming) {
      const via = await s.warming;
      if (!s.dead && s.state === 'idle' && (selection.modelId || selection.reasoningEffort)) {
        await this.alignSelection(s, selection);
        this.scheduleIdleReap(s);
      }
      return via;
    }
    if (s.state === 'running' || s.state === 'cancelling' || s.state === 'starting') throw new Error('Session is not idle; wait for the current turn to settle');
    const previous = s.acpSessionId;
    if (s.state === 'idle' && !s.dead && s.connection && s.process) {
      if (selection.modelId || selection.reasoningEffort) await this.alignSelection(s, selection);
      this.scheduleIdleReap(s);
      return previous === undefined ? 'new' : 'load';
    }
    this.ensureCapacity(id);
    this.clearIdleTimer(s);
    const cwd = s.cwd ?? join(this.workspaceRoot, id);
    const loadable = previous !== undefined && s.initialize?.agentCapabilities?.loadSession === true;
    s.dead = false; s.turn = null; s.state = 'starting'; s.startupUpdates = []; s.replay = loadable;
    this.starting++;
    let work: Promise<'load' | 'new'> | undefined;
    work = (async (): Promise<'load' | 'new'> => {
      try {
        await this.wire(s, cwd);
        if (loadable) {
          try {
            // A load replays the engine's own transcript into `session/update`;
            // those notifications are the engine's memory, not new visible rows.
            const loaded = await s.connection!.agent.request('session/load', {sessionId: previous!, cwd, mcpServers: this.negotiatedServers(s)}, this.requestOptions(this.resumeTimeoutMs)) as NewSessionResult;
            if (s.dead || this.disposed) throw new Error('Session closed during session/load');
            if (loaded && typeof loaded === 'object') { if (loaded.models !== undefined) s.models = loaded.models; applyConfig(s, loaded.configOptions); }
            await this.alignSelection(s, selection);
            s.state = 'idle';
            this.emit(s, 'session_resumed', {via: 'load', sessionId: previous});
            this.scheduleIdleReap(s);
            return 'load';
          } catch (error) {
            // An engine that advertises `loadSession` can still refuse this
            // particular id (expired upstream state). Rebuild instead of failing.
            if (s.dead) throw error;
            this.emit(s, 'resume_failed', {via: 'load', message: safeError(error)});
          }
        }
        s.replay = false;
        const created = await s.connection!.agent.request('session/new', {cwd, mcpServers: this.negotiatedServers(s)}, this.requestOptions(this.resumeTimeoutMs)) as NewSessionResult;
        if (s.dead || this.disposed) throw new Error('Session closed during session/new');
        s.freshContext = true; s.acpSessionId = created.sessionId; s.models = created.models; applyConfig(s, created.configOptions);
        for(const notification of s.startupUpdates ?? [])if(notification.sessionId===s.acpSessionId){applyUpdate(s,notification.update);this.emit(s,'session_update',notification.update);}
        s.startupUpdates = [];
        // A fresh engine session starts on the engine's own default model; the
        // binding's confirmed model must be applied or the reply would come from
        // a model the user did not choose.
        await this.alignSelection(s, selection);
        s.state = 'idle';
        this.emit(s, 'session_resumed', {via: 'new', sessionId: created.sessionId, previous: previous ?? null});
        this.scheduleIdleReap(s);
        return 'new';
      } catch (error) {
        if (s && !s.dead) this.fail(s, error);
        throw new Error(safeError(error));
      } finally {
        s.replay = false;
        if (s.warming === work) s.warming = null;
        this.starting--;
      }
    })();
    s.warming = work;
    return work;
  }
  /**
   * Re-apply the bound model and reasoning tier to a reconnected engine session.
   *
   * `session/load` normally restores its own configuration, but a rebuild starts
   * at the engine default. Both paths are aligned here so the next prompt runs
   * on the model the conversation was confirmed with.
   *
   * @param s - live session whose engine configuration is being aligned.
   * @param selection - confirmed model and optional reasoning tier.
   * @returns void
   */
  async alignSelection(s: Session, { modelId, reasoningEffort }: { readonly modelId?: string; readonly reasoningEffort?: string }): Promise<void> {
    if (s.dead || !s.connection || !s.acpSessionId) return;
    if (modelId) {
      const option = modelOption(s.configOptions ?? []);
      const current = typeof option?.currentValue === 'string' ? option.currentValue : s.models?.currentModelId ?? null;
      if (current !== modelId) {
        try {
          if (option) s.configOptions = (await s.connection.agent.request('session/set_config_option', {sessionId: s.acpSessionId, configId: option.id, value: modelId}, this.requestOptions())).configOptions ?? s.configOptions;
          else await s.connection.agent.request('session/set_model', {sessionId: s.acpSessionId, modelId}, this.requestOptions());
          s.models = {...s.models, currentModelId: modelId};
          this.emit(s, 'resume_selection', {modelId});
        } catch (error) { this.emit(s, 'resume_selection_failed', {modelId, message: safeError(error)}); }
      }
    }
    if (reasoningEffort) {
      const option = effortOption(s.configOptions ?? []);
      if (!option) return;
      const value = normalizeEffort(s.configOptions ?? [], reasoningEffort);
      if (value === undefined || option.currentValue === value) return;
      try {
        s.configOptions = (await s.connection.agent.request('session/set_config_option', {sessionId: s.acpSessionId, configId: option.id, value}, this.requestOptions())).configOptions ?? s.configOptions;
        this.emit(s, 'resume_selection', {reasoningEffort: value});
      } catch (error) { this.emit(s, 'resume_selection_failed', {reasoningEffort: value, message: safeError(error)}); }
    }
  }
  permission(s: Session, params: RequestPermissionRequest): RequestPermissionResponse | Promise<RequestPermissionResponse> {
    if (s.dead || !s.turn || s.state !== 'running' || params.sessionId !== s.acpSessionId) return {outcome:{outcome:'cancelled'}};
    const requestId = randomUUID();
    const options = params.options.filter(o=>o.kind==='allow_once'||o.kind==='reject_once');
    return new Promise<RequestPermissionResponse>(resolve => {
      const p: PendingPermission = {requestId,sessionId:s.id,acpSessionId:s.acpSessionId,turnId:s.turn,toolCall:params.toolCall,options,expiresAt:Date.now()+this.permissionTtlMs,resolve};
      const timer = setTimeout(()=>this.settle(p,null,'expired'),this.permissionTtlMs); p.timer = timer; timer.unref?.();
      this.pending.set(requestId,p); this.emit(s,'permission_requested',{requestId,turnId:s.turn,toolCall:p.toolCall,options,expiresAt:p.expiresAt});
    });
  }
  settle(p: PendingPermission, optionId: string | null, reason: string): void {
    if (!this.pending.delete(p.requestId)) return;
    clearTimeout(p.timer); const s=this.get(p.sessionId);
    this.emit(s,'permission_resolved',{requestId:p.requestId,optionId,reason});
    p.resolve({outcome: optionId ? {outcome:'selected',optionId} : {outcome:'cancelled'}});
  }
  approve({id,acpSessionId,requestId,turnId,optionId}: ApproveRequest): { ok: true } {
    const s=this.get(id), p=this.pending.get(requestId);
    if (!p || p.sessionId!==id || p.acpSessionId!==acpSessionId || s.acpSessionId!==acpSessionId || p.turnId!==turnId || s.turn!==turnId || s.state!=='running' || p.expiresAt<=Date.now()) throw new Error('Permission is stale or belongs to another session/turn');
    if (optionId!==null && !p.options.some(o=>o.optionId===optionId)) throw new Error('Only advertised once options can be selected');
    this.settle(p,optionId,'user'); return {ok:true};
  }
  async prompt(id: string, content: string | ContentBlock[], {retry=false, continuation, modelId, reasoningEffort}: PromptOptions = {}): Promise<PromptResult> {
    const s=this.get(id);
    // If background warm-up is still starting the CLI, wait for it cleanly.
    if (s.warming) {
      try { await s.warming; } catch { /* fall through so resume/error below handles it */ }
    }
    if (s.state==='running' || s.state==='cancelling' || s.state==='starting') throw new Error('Session is not idle; wait for the current turn to settle');
    const prompt=promptBlocks(content);
    // A retried prompt assumes the CLI renewed its own credentials: the first
    // request raced the renewal window, not the account state.
    if(retry)s.loginRequired=false;
    this.clearIdleTimer(s);
    // A suspended or disconnected session is recoverable, not archived: rebuild
    // the external side here so the DSH session keeps accepting messages.
    let resumed: 'load' | 'new' | undefined;
    const previous = s.acpSessionId ?? null;
    if (s.state !== 'idle' || s.dead || !s.connection || !s.process) {
      resumed = await this.resume(id, {...(modelId === undefined ? {} : {modelId}), ...(reasoningEffort === undefined ? {} : {reasoningEffort})});
    }
    // Warm-up can create a conversation before a prompt is admitted. The
    // first request still owns its preamble, even on an already live CLI.
    const preamble = s.freshContext ? continuation : undefined;
    const blocks: ContentBlock[] = preamble ? [{type:'text', text:preamble}, ...prompt] : prompt;
    s.freshContext = false;
    if (preamble) this.emit(s,'history_injected',{chars:preamble.length, previous});
    this.clearIdleTimer(s);
    s.hasTurns = true;
    s.lastActiveAt = Date.now();
    const turn=randomUUID(); s.turn=turn; s.state='running'; this.emit(s,'user_message',{text:prompt.filter((block): block is TextContent & { type: 'text' }=>block.type==='text').map(block=>block.text).join('\n'),turnId:turn,images:prompt.filter(block=>block.type==='image').length});
    s.work = s.connection!.agent.request('session/prompt',{sessionId:s.acpSessionId!,prompt:blocks}).then(result=>{ if(!s.dead) this.emit(s,'turn_finished',result); })
      .catch(error=>{if(!s.dead) this.emit(s,'turn_error',{message:safeError(error)});})
      .finally(()=>{this.clearPermissions(s,'turn_finished');clearTimeout(s.cancelTimer ?? undefined);s.cancelTimer=null;if(!s.dead){s.state='idle';s.turn=null;this.scheduleIdleReap(s);} });
    return {id,acpSessionId:s.acpSessionId,turnId:turn,...(resumed===undefined?{}:{resumed})};
  }
  clearPermissions(s: Session, reason: string): void { for (const p of [...this.pending.values()]) if(p.sessionId===s.id) this.settle(p,null,reason); }
  async cancel(id: string): Promise<{ ok: true }> {
    const s=this.get(id); if(!['running','cancelling'].includes(s.state)) return {ok:true};
    s.state='cancelling';this.clearPermissions(s,'cancelled');this.emit(s,'cancel_requested',{});
    if(!s.cancelTimer) s.cancelTimer=setTimeout(()=>this.fail(s,new Error('Cancel grace elapsed; process terminated')),this.cancelGraceMs);
    await s.connection!.agent.notify('session/cancel',{sessionId:s.acpSessionId!}).catch(error=>this.fail(s,error));return {ok:true};
  }
  /**
   * Gracefully suspend an idle or starting CLI process while keeping the
   * session resumable via `session/load` on the next prompt.
   */
  suspendSession(id: string, reason: string = 'suspended'): { ok: true; closed: boolean } {
    const s = this.get(id);
    if (s.state === 'running' || s.state === 'cancelling') return { ok: true, closed: false };
    this.clearIdleTimer(s);
    if (s.state === 'suspended' && !s.process && !s.connection) return { ok: true, closed: false };
    const proc = s.process;
    const conn = s.connection;
    s.dead = true;
    s.state = 'suspended';
    s.turn = null;
    s.warming = null;
    s.process = undefined;
    s.connection = undefined;
    clearTimeout(s.cancelTimer ?? undefined);
    s.cancelTimer = null;
    this.clearPermissions(s, 'suspended');
    this.emit(s, 'session_suspended', { reason });
    conn?.close();
    void killProcessTree(proc, this.killGraceMs);
    return { ok: true, closed: Boolean(proc) };
  }
  fail(s: Session, error: unknown): void {
    if(s.dead)return;
    s.dead=true;s.state='disconnected';s.turn=null;s.warming=null;
    this.clearIdleTimer(s);
    clearTimeout(s.cancelTimer ?? undefined);s.cancelTimer=null;
    this.clearPermissions(s,'disconnected');
    this.emit(s,'disconnected',{message:safeError(error)});
    const proc = s.process;
    const conn = s.connection;
    s.process = undefined;
    s.connection = undefined;
    conn?.close();
    void killProcessTree(proc, this.killGraceMs);
  }
  closeSession(id: string): { ok: true } { const s=this.get(id);this.fail(s,new Error('Session closed by user'));return {ok:true}; }
  async close(): Promise<void> {
    this.disposed = true;
    await this.ready;
    const kills: Promise<void>[] = [];
    for (const s of this.sessions.values()) {
      this.clearIdleTimer(s);
      const proc = s.process;
      if (proc) {
        this.fail(s, new Error('Host shutting down'));
        kills.push(killProcessTree(proc, this.killGraceMs));
      }
    }
    for (const child of [...this.liveProcesses]) {
      kills.push(killProcessTree(child, this.killGraceMs));
    }
    await Promise.allSettled(kills);
    if (this.exitHookAttached) {
      this.exitHookAttached = false;
      process.off('exit', this.onProcessExit);
    }
    await this.writes;
  }
}
