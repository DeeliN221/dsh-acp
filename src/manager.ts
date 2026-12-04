import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { mkdir, realpath, readFile, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type {
  ClientConnection,
  ContentBlock,
  Implementation,
  InitializeResponse,
  NewSessionResponse,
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
export type SessionState = 'starting' | 'idle' | 'running' | 'cancelling' | 'disconnected' | 'archived';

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
  metadata?: unknown;
  /** `session/update` notifications that arrived before `session/new` answered. */
  startupUpdates?: SessionNotification[];
  acpSessionId?: string;
  models?: ModelState | null;
  configOptions?: SessionConfigOption[];
  initialize?: InitializeResponse;
  context?: ContextUsage;
  persistenceError?: string;
  dead?: boolean;
  process?: ChildProcessWithoutNullStreams;
  connection?: ClientConnection;
  work?: Promise<void>;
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
}

/** Constructor options. `workspaceRoot` and `stateDir` are validated at runtime. */
export interface ManagerOptions {
  workspaceRoot?: string;
  stateDir?: string;
  executable?: string;
  args?: string[];
  permissionTtlMs?: number;
  rpcTimeoutMs?: number;
  cancelGraceMs?: number;
  maxSessions?: number;
  env?: NodeJS.ProcessEnv;
  onEvent?: (event: SessionEvent, session: Session) => void;
  clientInfo?: Implementation;
}

/** `create()` options; the id is generated when omitted. */
export interface CreateOptions {
  id?: string;
  cwd?: string;
  metadata?: unknown;
}

/** `prompt()` options. */
export interface PromptOptions {
  retry?: boolean;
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
export class CopilotManager {
  workspaceRoot: string;
  stateDir: string;
  executable: string;
  args: string[];
  permissionTtlMs: number;
  rpcTimeoutMs: number;
  cancelGraceMs: number;
  maxSessions: number;
  onEvent?: (event: SessionEvent, session: Session) => void;
  clientInfo: Implementation;
  env: Record<string, string>;
  sessions: Map<string, Session>;
  pending: Map<string, PendingPermission>;
  writes: Promise<void>;
  disposed: boolean;
  starting: number;
  ready: Promise<void>;
  constructor({ workspaceRoot, stateDir, executable = 'copilot', args = ['--acp','--stdio'], permissionTtlMs = 120000, rpcTimeoutMs = 30000, cancelGraceMs = 5000, maxSessions = 8, env, onEvent, clientInfo = {name:'dsh-acp',version:'0.3.0'} }: ManagerOptions = {}) {
    if (!workspaceRoot || !stateDir) throw new Error('workspaceRoot and stateDir must be explicit dedicated directories');
    this.workspaceRoot = resolve(workspaceRoot); this.stateDir = resolve(stateDir);
    this.executable = executable; this.args = args;
    this.permissionTtlMs = permissionTtlMs; this.rpcTimeoutMs = rpcTimeoutMs; this.cancelGraceMs = cancelGraceMs; this.maxSessions = maxSessions;
    this.onEvent = onEvent; this.clientInfo = clientInfo;
    this.env = subscriptionEnvironment(env); this.sessions = new Map(); this.pending = new Map(); this.writes = Promise.resolve(); this.disposed = false; this.starting = 0;
    this.ready = this.restore();
  }
  async restore(): Promise<void> {
    await mkdir(this.workspaceRoot, { recursive: true, mode: 0o700 }); await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.workspaceRoot = await realpath(this.workspaceRoot);
    try {
      const lines = (await readFile(join(this.stateDir, 'display.jsonl'), 'utf8')).trim().split('\n');
      for (const line of lines) { if (!line) continue; let e: SessionEvent; try { e = JSON.parse(line) as SessionEvent; } catch { continue; }
        if (e.type === 'session_created') this.sessions.set(e.id, { ...e.data, id: e.id, state: 'archived', events: [], seq: 0, turn: null });
        const s = this.sessions.get(e.id); if (s) { s.events.push(e); s.seq = Math.max(s.seq, e.seq); if (e.type === 'session_ready') { s.acpSessionId = e.data.sessionId; s.models = e.data.models; applyConfig(s,e.data.configOptions); } if(e.type==='session_update')applyUpdate(s,e.data as SessionUpdate); }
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
  async create({id = randomUUID(), cwd: requestedCwd, metadata}: CreateOptions = {}): Promise<SessionSnapshot> {
    await this.ready; if (this.disposed) throw new Error('Manager stopped');
    if(typeof id!=='string'||!/^[-a-zA-Z0-9_]{1,160}$/.test(id))throw new Error('Invalid session identity');
    if(this.sessions.has(id))throw new Error('Session identity already exists');
    if (this.starting + [...this.sessions.values()].filter(s=>s.process && !s.dead && s.state!=='starting').length >= this.maxSessions) throw new Error('Active session limit reached');
    this.starting++;
    const cwd = requestedCwd === undefined ? join(this.workspaceRoot,id) : resolve(requestedCwd);
    let s: Session | undefined;
    try {
      if(requestedCwd === undefined) await mkdir(cwd,{mode:0o700});
      if ((await realpath(cwd)) !== cwd) throw new Error('Workspace symlinks are forbidden');
      if(this.sessions.has(id))throw new Error('Session identity already exists');
      if (this.disposed) throw new Error('Manager stopped during session startup');
      const session: LiveSession = {id,cwd,metadata,state:'starting',events:[],seq:0,turn:null,startupUpdates:[]}; s = session; this.sessions.set(id,session);
      this.emit(session,'session_created',{cwd,metadata});
      const child = session.process = spawn(this.executable,this.args,{cwd,env:this.env,stdio:['pipe','pipe','pipe']});
      child.stderr.on('data', () => {}); // CLI logs may contain sensitive data; do not persist them.
      child.once('error', error => this.fail(session,error)); child.once('exit',(code,signal)=>this.fail(session,new Error('Copilot process exited: '+code+' '+signal)));
      const app = client().onRequest('session/request_permission', ({params}) => this.permission(session,params))
        .onNotification('session/update', ({params}) => {
          if(session.dead)return;
          if(!session.acpSessionId){if(session.startupUpdates.length>=256){this.fail(session,new Error('Too many startup session updates'));return;}session.startupUpdates.push(params);return;}
          if(params.sessionId===session.acpSessionId){applyUpdate(session,params.update);this.emit(session,'session_update',params.update);}
        });
      const connection: ClientConnection = app.connect(ndJsonStream(Writable.toWeb(child.stdin),Readable.toWeb(child.stdout)));
      session.connection = connection;
      connection.closed.then(()=>{ if (!session.dead) this.fail(session,new Error('ACP connection closed')); });
      // The pinned SDK 2.8 types only its own request options; the legacy abort
      // `signal` this build has always forwarded stays as-is at runtime.
      const options = (): SendRequestOptions => ({signal: AbortSignal.timeout(this.rpcTimeoutMs)} as SendRequestOptions);
      const initialize = await connection.agent.request('initialize',{protocolVersion:PROTOCOL_VERSION,clientCapabilities:{},clientInfo:this.clientInfo},options());
      session.initialize = initialize;
      if(session.dead || this.disposed) throw new Error('Session closed during initialize');
      this.emit(session,'initialized',initialize);
      const result = await connection.agent.request('session/new',{cwd,mcpServers:[]},options()) as NewSessionResult;
      if(session.dead || this.disposed) throw new Error('Session closed during session/new');
      session.acpSessionId = result.sessionId; session.models = result.models; applyConfig(session,result.configOptions); session.state = 'idle'; this.emit(session,'session_ready',result);
      for(const notification of session.startupUpdates)if(notification.sessionId===session.acpSessionId){applyUpdate(session,notification.update);this.emit(session,'session_update',notification.update);}
      session.startupUpdates=[];
      return this.snapshot(id);
    } catch(error) { if(s) this.fail(s,error); throw new Error(safeError(error)); } finally { this.starting--; }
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
  async prompt(id: string, content: string | ContentBlock[], {retry=false}: PromptOptions = {}): Promise<PromptResult> {
    const s=this.get(id); if (s.state!=='idle' || s.dead) throw new Error('Session is not idle; archived sessions cannot resume');
    const prompt=promptBlocks(content);
    // A retried prompt assumes the CLI renewed its own credentials: the first
    // request raced the renewal window, not the account state.
    if(retry)s.loginRequired=false;
    const turn=randomUUID(); s.turn=turn; s.state='running'; this.emit(s,'user_message',{text:prompt.filter((block): block is TextContent & { type: 'text' }=>block.type==='text').map(block=>block.text).join('\n'),turnId:turn,images:prompt.filter(block=>block.type==='image').length});
    // An idle session always holds its live ACP connection and session id.
    s.work = s.connection!.agent.request('session/prompt',{sessionId:s.acpSessionId!,prompt}).then(result=>{ if(!s.dead) this.emit(s,'turn_finished',result); })
      .catch(error=>{if(!s.dead) this.emit(s,'turn_error',{message:safeError(error)});})
      .finally(()=>{this.clearPermissions(s,'turn_finished');clearTimeout(s.cancelTimer ?? undefined);s.cancelTimer=null;if(!s.dead){s.state='idle';s.turn=null;} });
    return {id,acpSessionId:s.acpSessionId,turnId:turn};
  }
  clearPermissions(s: Session, reason: string): void { for (const p of [...this.pending.values()]) if(p.sessionId===s.id) this.settle(p,null,reason); }
  async cancel(id: string): Promise<{ ok: true }> {
    const s=this.get(id); if(!['running','cancelling'].includes(s.state)) return {ok:true};
    s.state='cancelling';this.clearPermissions(s,'cancelled');this.emit(s,'cancel_requested',{});
    if(!s.cancelTimer) s.cancelTimer=setTimeout(()=>this.fail(s,new Error('Cancel grace elapsed; process terminated')),this.cancelGraceMs);
    await s.connection!.agent.notify('session/cancel',{sessionId:s.acpSessionId!}).catch(error=>this.fail(s,error));return {ok:true};
  }
  fail(s: Session, error: unknown): void { if(s.dead)return;s.dead=true;s.state='disconnected';s.turn=null;clearTimeout(s.cancelTimer ?? undefined);this.clearPermissions(s,'disconnected');this.emit(s,'disconnected',{message:safeError(error)});s.connection?.close();s.process?.stdin?.end();s.process?.kill('SIGTERM'); const p=s.process;const t=setTimeout(()=>{if(p && p.exitCode===null)p.kill('SIGKILL');},1500);t.unref?.(); }
  closeSession(id: string): { ok: true } { const s=this.get(id);this.fail(s,new Error('Session closed by user'));return {ok:true}; }
  async close(): Promise<void> {this.disposed=true;await this.ready;for(const s of this.sessions.values())if(s.process)this.fail(s,new Error('Host shutting down'));await this.writes;}
}
