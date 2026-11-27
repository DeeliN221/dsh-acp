import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { mkdir, realpath, readFile, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

function applyConfig(s,options) {
  if(!Array.isArray(options))return;
  s.configOptions=options;
  const model=options.find(o=>o.type==='select'&&(o.category==='model'||(!o.category&&o.id==='model')));
  if(typeof model?.currentValue==='string')s.models={...s.models,currentModelId:model.currentValue};
}
function applyUpdate(s,update) {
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
function promptBlocks(content) {
  if(typeof content==='string'){
    if(!content.trim()||content.length>PROMPT_TEXT_LIMIT)throw new Error('Prompt must contain 1–32000 characters');
    return [{type:'text',text:content}];
  }
  if(!Array.isArray(content)||!content.length)throw new Error('Prompt must contain at least one content block');
  let text=0;
  const blocks=content.map(block=>{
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
const safeError = e => String(e?.message ?? e).replace(/(?:Bearer\s+|gh[pousr]_|github_pat_)[^\s"']+/gi, '[redacted]').slice(0, 600);
export function subscriptionEnvironment(env = process.env) {
  // No provider/token injection from DSH or its model routes. CLI reads its own official login.
  const out = {};
  for (const key of ['PATH','HOME','USERPROFILE','XDG_CONFIG_HOME','XDG_DATA_HOME','TMPDIR','TEMP','SystemRoot','HTTPS_PROXY','HTTP_PROXY','ALL_PROXY','NO_PROXY','LANG']) if (env[key]) out[key] = env[key];
  return out;
}
export class CopilotManager {
  constructor({ workspaceRoot, stateDir, executable = 'copilot', args = ['--acp','--stdio'], permissionTtlMs = 120000, rpcTimeoutMs = 30000, cancelGraceMs = 5000, maxSessions = 8, env, onEvent, clientInfo = {name:'dsh-unified-acp',version:'0.2.0'} } = {}) {
    if (!workspaceRoot || !stateDir) throw new Error('workspaceRoot and stateDir must be explicit dedicated directories');
    Object.assign(this, { workspaceRoot: resolve(workspaceRoot), stateDir: resolve(stateDir), executable, args, permissionTtlMs, rpcTimeoutMs, cancelGraceMs, maxSessions });
    this.onEvent = onEvent; this.clientInfo = clientInfo;
    this.env = subscriptionEnvironment(env); this.sessions = new Map(); this.pending = new Map(); this.writes = Promise.resolve(); this.disposed = false; this.starting = 0;
    this.ready = this.restore();
  }
  async restore() {
    await mkdir(this.workspaceRoot, { recursive: true, mode: 0o700 }); await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.workspaceRoot = await realpath(this.workspaceRoot);
    try {
      const lines = (await readFile(join(this.stateDir, 'display.jsonl'), 'utf8')).trim().split('\n');
      for (const line of lines) { if (!line) continue; let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'session_created') this.sessions.set(e.id, { ...e.data, id: e.id, state: 'archived', events: [], seq: 0, turn: null });
        const s = this.sessions.get(e.id); if (s) { s.events.push(e); s.seq = Math.max(s.seq, e.seq); if (e.type === 'session_ready') { s.acpSessionId = e.data.sessionId; s.models = e.data.models; applyConfig(s,e.data.configOptions); } if(e.type==='session_update')applyUpdate(s,e.data); }
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  emit(s, type, data) {
    const e = { id: s.id, seq: ++s.seq, at: new Date().toISOString(), type, data };
    s.events.push(e);
    // The journal is display evidence only: never replay prompts into a replacement process.
    this.writes = this.writes.then(() => appendFile(join(this.stateDir, 'display.jsonl'), JSON.stringify(e)+'\n', { mode: 0o600 })).catch(e => { s.persistenceError = safeError(e); });
    if (this.onEvent) { try { this.onEvent(e,s); } catch (error) { if(!s.dead)this.fail(s,new Error('Host projection failed: '+safeError(error))); } }
    return e;
  }
  get(id) { const s = this.sessions.get(id); if (!s) throw new Error('Unknown plugin session'); return s; }
  snapshot(id) {
    const project = s => ({ id:s.id, acpSessionId:s.acpSessionId, state:s.state, cwd:s.cwd, models:s.models, configOptions:s.configOptions, initialize:s.initialize, context:s.context, persistenceError:s.persistenceError, seq:s.seq, events:s.events, pending:[...this.pending.values()].filter(p=>p.sessionId===s.id).map(({resolve,timer,...p})=>p) });
    return id ? project(this.get(id)) : [...this.sessions.values()].map(s=>({id:s.id,acpSessionId:s.acpSessionId,state:s.state,cwd:s.cwd,seq:s.seq}));
  }
  async create({id = randomUUID(), cwd: requestedCwd, metadata} = {}) {
    await this.ready; if (this.disposed) throw new Error('Manager stopped');
    if(typeof id!=='string'||!/^[-a-zA-Z0-9_]{1,160}$/.test(id))throw new Error('Invalid session identity');
    if(this.sessions.has(id))throw new Error('Session identity already exists');
    if (this.starting + [...this.sessions.values()].filter(s=>s.process && !s.dead && s.state!=='starting').length >= this.maxSessions) throw new Error('Active session limit reached');
    this.starting++;
    const cwd = requestedCwd === undefined ? join(this.workspaceRoot,id) : resolve(requestedCwd);
    let s;
    try {
      if(requestedCwd === undefined) await mkdir(cwd,{mode:0o700});
      if ((await realpath(cwd)) !== cwd) throw new Error('Workspace symlinks are forbidden');
      if(this.sessions.has(id))throw new Error('Session identity already exists');
      if (this.disposed) throw new Error('Manager stopped during session startup');
      s = {id,cwd,metadata,state:'starting',events:[],seq:0,turn:null,startupUpdates:[]}; this.sessions.set(id,s);
      this.emit(s,'session_created',{cwd,metadata});
      const child = s.process = spawn(this.executable,this.args,{cwd,env:this.env,stdio:['pipe','pipe','pipe']});
      child.stderr.on('data', () => {}); // CLI logs may contain sensitive data; do not persist them.
      child.once('error', e => this.fail(s,e)); child.once('exit',(code,signal)=>this.fail(s,new Error('Copilot process exited: '+code+' '+signal)));
      const app = client().onRequest('session/request_permission', ({params}) => this.permission(s,params))
        .onNotification('session/update', ({params}) => {
          if(s.dead)return;
          if(!s.acpSessionId){if(s.startupUpdates.length>=256){this.fail(s,new Error('Too many startup session updates'));return;}s.startupUpdates.push(params);return;}
          if(params.sessionId===s.acpSessionId){applyUpdate(s,params.update);this.emit(s,'session_update',params.update);}
        });
      s.connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin),Readable.toWeb(child.stdout)));
      s.connection.closed.then(()=>{ if (!s.dead) this.fail(s,new Error('ACP connection closed')); });
      const signal = () => AbortSignal.timeout(this.rpcTimeoutMs);
      s.initialize = await s.connection.agent.request('initialize',{protocolVersion:PROTOCOL_VERSION,clientCapabilities:{},clientInfo:this.clientInfo},{signal:signal()});
      if(s.dead || this.disposed) throw new Error('Session closed during initialize');
      this.emit(s,'initialized',s.initialize);
      const result = await s.connection.agent.request('session/new',{cwd,mcpServers:[]},{signal:signal()});
      if(s.dead || this.disposed) throw new Error('Session closed during session/new');
      s.acpSessionId = result.sessionId; s.models = result.models; applyConfig(s,result.configOptions); s.state = 'idle'; this.emit(s,'session_ready',result);
      for(const params of s.startupUpdates)if(params.sessionId===s.acpSessionId){applyUpdate(s,params.update);this.emit(s,'session_update',params.update);}
      s.startupUpdates=[];
      return this.snapshot(id);
    } catch(e) { if(s) this.fail(s,e); throw new Error(safeError(e)); } finally { this.starting--; }
  }
  permission(s,params) {
    if (s.dead || !s.turn || s.state !== 'running' || params.sessionId !== s.acpSessionId) return {outcome:{outcome:'cancelled'}};
    const requestId = randomUUID();
    const options = params.options.filter(o=>o.kind==='allow_once'||o.kind==='reject_once');
    return new Promise(resolve => {
      const p = {requestId,sessionId:s.id,acpSessionId:s.acpSessionId,turnId:s.turn,toolCall:params.toolCall,options,expiresAt:Date.now()+this.permissionTtlMs,resolve};
      p.timer = setTimeout(()=>this.settle(p,null,'expired'),this.permissionTtlMs); p.timer.unref?.();
      this.pending.set(requestId,p); this.emit(s,'permission_requested',{requestId,turnId:s.turn,toolCall:p.toolCall,options,expiresAt:p.expiresAt});
    });
  }
  settle(p,optionId,reason) {
    if (!this.pending.delete(p.requestId)) return;
    clearTimeout(p.timer); const s=this.get(p.sessionId);
    this.emit(s,'permission_resolved',{requestId:p.requestId,optionId,reason});
    p.resolve({outcome: optionId ? {outcome:'selected',optionId} : {outcome:'cancelled'}});
  }
  approve({id,acpSessionId,requestId,turnId,optionId}) {
    const s=this.get(id), p=this.pending.get(requestId);
    if (!p || p.sessionId!==id || p.acpSessionId!==acpSessionId || s.acpSessionId!==acpSessionId || p.turnId!==turnId || s.turn!==turnId || s.state!=='running' || p.expiresAt<=Date.now()) throw new Error('Permission is stale or belongs to another session/turn');
    if (optionId!==null && !p.options.some(o=>o.optionId===optionId)) throw new Error('Only advertised once options can be selected');
    this.settle(p,optionId,'user'); return {ok:true};
  }
  async prompt(id,content,{retry=false}={}) {
    const s=this.get(id); if (s.state!=='idle' || s.dead) throw new Error('Session is not idle; archived sessions cannot resume');
    const prompt=promptBlocks(content);
    // A retried prompt assumes the CLI renewed its own credentials: the first
    // request raced the renewal window, not the account state.
    if(retry)s.loginRequired=false;
    s.turn=randomUUID(); s.state='running'; this.emit(s,'user_message',{text:prompt.filter(b=>b.type==='text').map(b=>b.text).join('\n'),turnId:s.turn,images:prompt.filter(b=>b.type==='image').length});
    const turn=s.turn;
    s.work = s.connection.agent.request('session/prompt',{sessionId:s.acpSessionId,prompt}).then(result=>{ if(!s.dead) this.emit(s,'turn_finished',result); })
      .catch(e=>{if(!s.dead) this.emit(s,'turn_error',{message:safeError(e)});})
      .finally(()=>{this.clearPermissions(s,'turn_finished');clearTimeout(s.cancelTimer);s.cancelTimer=null;if(!s.dead){s.state='idle';s.turn=null;} });
    return {id,acpSessionId:s.acpSessionId,turnId:turn};
  }
  clearPermissions(s,reason) { for (const p of [...this.pending.values()]) if(p.sessionId===s.id) this.settle(p,null,reason); }
  async cancel(id) {
    const s=this.get(id); if(!['running','cancelling'].includes(s.state)) return {ok:true};
    s.state='cancelling';this.clearPermissions(s,'cancelled');this.emit(s,'cancel_requested',{});
    if(!s.cancelTimer) s.cancelTimer=setTimeout(()=>this.fail(s,new Error('Cancel grace elapsed; process terminated')),this.cancelGraceMs);
    await s.connection.agent.notify('session/cancel',{sessionId:s.acpSessionId}).catch(e=>this.fail(s,e));return {ok:true};
  }
  fail(s,e) { if(s.dead)return;s.dead=true;s.state='disconnected';s.turn=null;clearTimeout(s.cancelTimer);this.clearPermissions(s,'disconnected');this.emit(s,'disconnected',{message:safeError(e)});s.connection?.close();s.process?.stdin?.end();s.process?.kill('SIGTERM'); const p=s.process;const t=setTimeout(()=>{if(p && p.exitCode===null)p.kill('SIGKILL');},1500);t.unref?.(); }
  closeSession(id) { const s=this.get(id);this.fail(s,new Error('Session closed by user'));return {ok:true}; }
  async close() {this.disposed=true;await this.ready;for(const s of this.sessions.values())if(s.process)this.fail(s,new Error('Host shutting down'));await this.writes;}
}
