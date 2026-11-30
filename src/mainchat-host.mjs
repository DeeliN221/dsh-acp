import { Service } from '@deepseek-ai/cordis';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import { agentEvents } from '@deepseek-ai/dsh-agent';
import { createScope } from '@deepseek-ai/dsh-scope';
import { buildForkSeed } from '@deepseek-ai/dsh-session';
import { transplantEvents } from './history.mjs';
import { AssistantStreamAccumulator, BlockAssembler, LlmAdapter, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { UnifiedManager } from './unified-manager.mjs';
import { effortIds } from './engines.mjs';
import { createAcpDriverProvider, validatePromptContent } from './acp-driver.mjs';
import { causeExcerpt, diagnosticMessage, subscriptionFailure } from './subscription-messages.mjs';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const engineFor = provider => ({ 'acp:agy':'agy', 'acp:copilot':'copilot' })[provider];
const labels = { agy:'Google Antigravity', copilot:'GitHub Copilot' };
const providers = Object.freeze(['acp:agy','acp:copilot']);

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
  constructor(windows, efforts = new Map()) { super(); this.windows = windows; this.efforts = efforts; }
  providerInfo(provider) { return { id: provider, name: labels[engineFor(provider)] ?? provider }; }
  async listModels() { return []; }
  async resolveModel(provider, model) {
    const contextWindow = this.windows.get(engineFor(provider)) ?? 0;
    // Effort tiers are whatever the engine advertised on its last probe, so the
    // picker offers exactly the levels this subscription can switch between.
    const efforts = this.efforts.get(engineFor(provider)) ?? [];
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
      ...(contextWindow > 0 ? { context: { contextWindow } } : {}),
      ...(efforts.length > 0 ? { reasoning: { efforts: efforts.map(id => ({ id, name: id })) } } : {}),
    };
  }
  async *stream() { throw new Error('订阅模型通过外部 CLI 执行，请从订阅模型的对话继续。'); }
}

/** Installed as a Host service, with no independent chat panel or LLM adapter. */
export class MainChatAcp extends Service {
  static inject = ['agents','sessionProjections','sessionPersistence','workspaceRegistry','approval','llm'];
  constructor(ctx, config) {
    super(ctx,'externalAgents');
    if(!config?.ownerIdentity?.userId || !config.ownerIdentity.device)throw new Error('Explicit ownerIdentity required');
    this.identity = Object.freeze({...config.ownerIdentity});
    this.config = config;
    this.listeners = new Map(); this.bindings = new Map(); this.handles = new Map(); this.probes = new Map(); this.catalogWork = null;
    // First cross-copy plugin-record failure, reported once instead of per record.
    this.pluginRecordFailure = null;
    // Engine-reported context capacity, per engine, learned from `usage_update.size`.
    this.windows = new Map();
    // Reasoning-effort tiers each engine advertised on its last probe.
    this.efforts = new Map();
    // Approval holds as long as a person may plausibly be away from the page;
    // a short TTL used to turn an unanswered prompt into a cancelled turn.
    this.manager = new UnifiedManager({...config, permissionTtlMs: config.permissionTtlMs ?? 1800000, cancelGraceMs: config.cancelGraceMs ?? 30000, onEvent:event=>{
      // ACP reports the live context capacity instead of a model request header;
      // remember it for exact-model metadata as soon as the engine advertises it.
      if(event.type==='session_update'&&event.data.sessionUpdate==='usage_update'){
        const size=Number(event.data.size);
        if(Number.isFinite(size)&&size>0&&event.engine)this.windows.set(event.engine,Math.round(size));
      }
      for(const listener of this.listeners.get(event.dshSessionId) ?? [])listener(event);
      if((event.type==='session_update' && event.data.sessionUpdate==='config_option_update') || ['turn_error','disconnected'].includes(event.type)) {
        queueMicrotask(()=>{ void this.configurationChanged(event).catch(error=>{ this.ctx.logger.error(String(error)); }); });
      }
    }});
  }
  async [Service.init]() {
    if (typeof this.ctx.agents.registerDriver !== 'function' || typeof this.ctx.agents.executionOf !== 'function') throw new Error('ACP requires the maintained DSH 0.2.3 core with external Agent driver support');
    // Fold the same permission knobs the core preset writes, so a subscription
    // CLI's own tool approvals follow the session preset (never / danger-full-access).
    this.permissionState = await this.ctx.sessionProjections.register({
      key: 'acp-permission',
      stateVersion: 1,
      stateSchema: z.object({ approval: z.enum(['ask', 'never']).nullable(), sandbox: z.string().nullable() }),
      init: () => ({ approval: null, sandbox: null }),
      apply: (state, event) => {
        if (event.type === 'approval/policy') return { ...state, approval: event.data.policy };
        if (event.type === 'sandbox/mode') return { ...state, sandbox: event.data.mode };
        return state;
      },
    });
    await this.manager.ready;
    // Only in-process handles are writable. Persisted ACP mappings remain read-only after restart.
    const provider = createAcpDriverProvider({manager:this.manager,
      lookupBinding:id=>this.bindings.get(id),
      permissionKnobs:session=>this.permissionState.stateOf(session),
      releaseBinding:binding=>this.releaseBinding(binding),
      // Driver scope belongs to AgentLoop, whose dependencies do not include approval.
      // Keep service access in this Host's declared context; pass the actual agent unchanged.
      requestApproval:request=>this.ctx.approval.request(request),
      // The driver has no attachment service of its own; the Host resolves the
      // image bytes it already admitted for this Session.
      readImage:attachment=>this.readImage(attachment),
      subscribe:(binding, listener)=>{
        const id=binding.dshSessionId;const set=this.listeners.get(id)??new Set();this.listeners.set(id,set);set.add(listener);
        return ()=>{set.delete(listener);if(!set.size)this.listeners.delete(id);};
      },
      // Diagnostics are appended through this Host's own Session class: a
      // plugin installed beside its own core copy would otherwise reject the Host
      // Session instance and fail the operation the record merely describes.
      runtime:{createScope,agentEvents,AssistantStreamAccumulator,BlockAssembler,createAssistantMessage,createToolResultMessage,appendPluginRecord:this.recordPluginRecord.bind(this)},
    });
    this.ctx.effect(()=>this.ctx.agents.registerDriver('acp',provider));
    // Exact-model metadata only: the Host resolves declared modalities through
    // `ctx.llm` before admitting an image, and an unregistered provider throws.
    // These routes advertise no models, so the native catalog is unchanged.
    if(typeof this.ctx.llm?.registerAdapter==='function') {
      try {
        const metadata=new AcpModelMetadata(this.windows,this.efforts);
        this.ctx.effect(()=>this.ctx.llm.registerAdapter([...providers],metadata));
      } catch(error) { await this.recordFailure('register-adapter',error); }
    }
    this.ctx.on('workspace/session-archived', async ({sessionId}) => {
      // Only this Host's exact owned handle; detach/tab close is not archival.
      await this.handles.get(sessionId)?.dispose();
    });
    this.ctx.effect(()=>async()=>{
      const results=await Promise.allSettled([...this.handles.values()].map(h=>h.dispose()));
      try { await this.manager.close(); } finally {
        const failed=results.filter(r=>r.status==='rejected');
        if(failed.length)throw new AggregateError(failed.map(r=>r.reason),'External Agent cleanup failed');
      }
    });
  }
  async releaseBinding(binding) {
    if(this.bindings.get(binding.dshSessionId)?.id !== binding.id)return;
    this.bindings.delete(binding.dshSessionId);
    this.handles.delete(binding.dshSessionId);
    this.listeners.delete(binding.dshSessionId);
    await this.manager.closeSession({...this.identity,id:binding.id});
  }
  async configurationChanged(event) {
    const binding=this.bindings.get(event.dshSessionId);
    // Discovery failures/close must not invalidate their own catalog request.
    // Explicit catalog refresh remains the retry path after official login.
    if(!binding)return;
    if(binding) {
      const snapshot=await this.manager.snapshot({...this.identity,id:binding.id});
      if(this.bindings.get(event.dshSessionId) !== binding)return;
      Object.assign(binding,snapshot);
      const agent=this.ctx.agents.get(binding.dshSessionId);
      if(agent && snapshot.models.currentModelId) {
        const selected={execution:'acp',provider:'acp:'+binding.engine,model:snapshot.modelId,displayName:snapshot.displayName};
        const current=agent.model.current();
        if(current?.model!==selected.model || current?.displayName!==selected.displayName)agent.session.append('execution/model-confirmed',selected);
      }
    }
    if(['turn_error','disconnected'].includes(event.type)) {
      const probe=this.probes.get(event.engine);
      if(probe) { this.probes.delete(event.engine); await this.manager.closeSession({...this.identity,id:probe.id}); }
    }
    this.ctx.emit('external-agents/catalog-updated');
  }
  async catalog() {
    if(this.catalogWork)return this.catalogWork;
    this.catalogWork=this.readCatalog().finally(()=>{this.catalogWork=null;});return this.catalogWork;
  }
  async readCatalog() {
    const groups=[],failures=[];
    for(const engine of ['agy','copilot']) {
      try {
        let probe=this.probes.get(engine);
        if(!probe) {
          const cwd=resolve(join(this.config.workspaceRoot,'discovery',engine));await mkdir(cwd,{recursive:true,mode:0o700});
          probe=await this.manager.prepare({...this.identity,dshSessionId:'discovery-'+randomUUID(),engine,cwd});
          if(probe.id)this.probes.set(engine,probe);
        } else probe=await this.manager.snapshot({...this.identity,id:probe.id});
        if(probe.state!=='idle') {
          this.probes.delete(engine);
          await this.manager.closeSession({...this.identity,id:probe.id});
          if(probe.state==='login_required')throw new Error('待登录：请完成此订阅的登录后重新加载模型列表');
          throw new Error('订阅连接已结束，请重新加载模型列表');
        }
        const tiers=effortIds(probe.configOptions??[]);
        if(tiers.length>0)this.efforts.set(engine,tiers);
        const models=probe.models.availableModels.map(m=>({id:m.modelId,name:m.name,description:labels[engine]+' 订阅；切换引擎时新建会话，仅保留可见历史，新引擎不继承上下文'}));
        if(!models.length)throw new Error('此订阅暂无可用模型，请检查登录与订阅状态');
        groups.push({id:'acp:'+engine,name:labels[engine],models});
      }catch(error){await this.recordFailure('catalog:'+engine,error);failures.push({id:'acp:'+engine,name:labels[engine],message:subscriptionFailure(error)});}
    }
    return {groups,failures};
  }
  handlesSelection(agent,request) { return !!engineFor(request.provider) || this.ctx.agents.executionOf(agent.session)==='acp'; }
  /** Whether the bound engine declared image prompt input for this Session. */
  imageCapable(binding) { return binding?.initialize?.agentCapabilities?.promptCapabilities?.image === true; }
  /**
   * Read one durable image as base64 for an ACP prompt.
   *
   * The driver runs outside the attachment service, so the Host resolves the
   * bytes it already admitted; nothing is cached or written to a diagnostic.
   *
   * @param {{attachmentId: string}} attachment - durable image reference.
   * @returns {Promise<{data: string, mimeType: string}>} encoded bytes and verified media type.
   */
  async readImage(attachment) {
    const store=this.ctx.get?.('attachments');
    if(typeof store?.readImage!=='function')throw new Error('图片附件读取不可用，请仅发送文字内容。');
    const stored=await store.readImage(attachment);
    return {data:Buffer.from(stored.data).toString('base64'),mimeType:stored.ref.mediaType};
  }
  validatePrompt(agent,request) {
    if(this.ctx.agents.executionOf(agent.session)!=='acp')return;
    const binding=this.bindings.get(agent.id);
    if(!binding)throw new Error('此对话已结束连接，历史记录仍保留，请新建对话继续');
    // Text and image content are accepted. `steer` is accepted too: the driver
    // cancels the active subscription turn and resends the interruption merged
    // with the instruction it interrupted, which is this engine's steering.
    validatePromptContent(request.content,{images:this.imageCapable(binding)});
  }
  /**
   * Visible history for a Session that continues this conversation elsewhere.
   *
   * @param agent - source live Agent whose log is inherited.
   * @returns seed prefix length and the fork seed with synthetic closers.
   */
  inheritedSeed(agent) {
    const source=agent.session.snapshotEvents?.()??[];
    const {events,inherited}=transplantEvents(source);
    return {length:inherited,seed:inherited===0?undefined:buildForkSeed(events,inherited-1)};
  }
  /**
   * Continue one subscription conversation on a native model in a new Session.
   *
   * @param agent - the subscription Agent selecting a native model.
   * @param request - target provider, model, and reasoning effort.
   * @returns the recorded native selection and the continuation Session id.
   */
  async continueOnNative(agent,request) {
    const sessionId='session-'+randomUUID();
    const cwd=agent.session.header.cwd;
    if(!cwd)throw new Error('会话缺少工作目录');
    const inherited=this.inheritedSeed(agent);
    let created;
    try {
      created=await this.ctx.agents.create({
        sessionId,
        meta:{cwd,parentSession:agent.id,isSeeded:true},
        inheritedEventCount:inherited.length,
        ...(inherited.seed===undefined?{}:{seed:inherited.seed}),
        agentOptions:{provider:request.provider,model:request.model,...(request.reasoningEffort===undefined?{}:{reasoningEffort:request.reasoningEffort})},
        setup:async(_ctx,external)=>{
          external.session.append('model/selection',{provider:request.provider,model:request.model,...(request.reasoningEffort===undefined?{}:{reasoningEffort:request.reasoningEffort})});
        },
      });
      this.handles.set(sessionId,created);
      const workspace=this.ctx.workspaceRegistry.list().find(w=>w.sessionIds.includes(agent.id));
      if(workspace)await workspace.attachSession(sessionId);
      return {selected:{provider:request.provider,model:request.model,...(request.reasoningEffort===undefined?{}:{reasoningEffort:request.reasoningEffort})},sessionId};
    } catch(error){
      if(created)await Promise.resolve().then(()=>created.dispose()).catch(()=>{});
      this.handles.delete(sessionId);
      await this.recordFailure('select:native:continue',error);
      throw new Error(subscriptionFailure(error));
    }
  }

  /**
   * Visible chat notice: the new upstream engine starts without the old context.
   * A hidden model description is not enough; the user sees this row in the log.
   * @param session - the new continuation Session.
   */
  appendContinuationNotice(session) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '[新执行引擎从空上下文开始：上方对话历史仅在本会话中显示，不会发送给新引擎。]' }],
      source: { kind: 'model-selection', form: 'notice', summary: '新引擎未继承旧上下文' },
    }), { surfaceOp: 'append' });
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
   *
   * @param session - the Host-owned DSH Session.
   * @param type - plugin record type inside the `plugin:` namespace.
   * @param data - JSON payload.
   * @returns the appended event, or undefined when this copy cannot append.
   */
  recordPluginRecord(session,type,data) {
    try { return appendPluginRecord(session,type,data); }
    catch(error) {
      if(!this.pluginRecordFailure) { this.pluginRecordFailure=error; void this.recordFailure('plugin-record',error); }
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
   *
   * @param stage - failing operation, e.g. `select:agy:switch-model`.
   * @param error - raw failure; only its redacted excerpt is persisted.
   */
  async recordFailure(stage,error) {
    const message=diagnosticMessage(error);
    this.ctx.logger.error(`${stage}: ${message}`);
    // A JSON-RPC failure often carries only a code ("Internal error"), so the
    // record keeps the code too: it is the only stable handle on some engines.
    const record={at:new Date().toISOString(),stage,cause:causeExcerpt(message),...(error?.code===undefined?{}:{code:String(error.code).slice(0,40)})};
    try { await appendFile(join(this.config.stateDir,'diagnostics.jsonl'),JSON.stringify(record)+String.fromCharCode(10),{mode:0o600}); }
    catch(writeError) { this.ctx.logger.error(`diagnostics.jsonl unwritable: ${diagnosticMessage(writeError)}`); }
  }
  /**
   * Apply one reasoning tier without failing the model switch it follows.
   *
   * The engine confirms the model first; the tier is a secondary preference, so
   * an engine that does not offer it keeps its own default instead of aborting
   * the whole switch. The raw cause is recorded, never returned to the browser.
   *
   * @param id - plugin session id the model was just confirmed on.
   * @param effort - requested DSH reasoning-effort id, when the client sent one.
   * @returns the confirmed tier, or undefined when the engine kept its default.
   */
  async applyEffort(id,effort) {
    if(effort===undefined||effort===null||effort==='')return undefined;
    try { await this.manager.setEffort({...this.identity,id},effort); return effort; }
    catch(error) { await this.recordFailure('apply-effort',error); return undefined; }
  }
  async selectModel(agent,request) {
    if(agent.status!=='idle')throw new Error('请先停止当前回合再切换模型');
    const engine=engineFor(request.provider);
    if(!engine){
      // Native target: the durable binding cannot change inside one Session, so a
      // fresh native Session inherits the conversation and the client switches to
      // it silently. A native Session selecting a native model keeps using the
      // core path.
      if(this.ctx.agents.executionOf(agent.session)!=='acp')throw new Error('切换到其他订阅请新建对话；当前对话及上下文仍保留');
      return this.continueOnNative(agent,request);
    }
    let binding=this.bindings.get(agent.id);
    if(binding && binding.engine===engine) {
      return agent.runMaintenance(async()=>{
        let stage='switch-model';
        try {
          const previousModel=binding.modelId;
          const confirmed=await this.manager.setModel({...this.identity,id:binding.id,modelId:request.model});
          Object.assign(binding,confirmed);
          // 思考档位是独立 config option（agy: thought_level / copilot: reasoning_effort），
          // 与模型切换分开下发；max 引擎不支持时降级到 xhigh。
          stage='apply-effort';
          const effort=await this.applyEffort(binding.id,request.reasoningEffort);
          // A tier the engine refused must not be reported as confirmed. It only
          // fails the whole operation when the model itself did not change.
          if(request.reasoningEffort!==undefined && effort===undefined && confirmed.modelId===previousModel)throw new Error(`Reasoning effort "${request.reasoningEffort}" was not applied by this engine`);
          const selected={execution:'acp',provider:request.provider,model:confirmed.modelId,displayName:confirmed.displayName,...(effort===undefined?{}:{reasoningEffort:effort})};
          agent.session.append('execution/model-confirmed',selected);
          return {selected};
        } catch(error) { await this.recordFailure('select:'+engine+':'+stage,error); throw new Error(subscriptionFailure(error)); }
      });
    }
    // A new full Agent owns the chosen engine. The preceding conversation is
    // inherited as visible history rather than copied as hidden context.
    const sessionId='session-'+randomUUID();
    const cwd=agent.session.header.cwd;
    if(!cwd)throw new Error('会话缺少工作目录');
    const inherited=this.inheritedSeed(agent);
    let created, newPreparedId, stage='create-engine-session';
    try {
      const prepared=await this.manager.create({...this.identity,dshSessionId:sessionId,engine,cwd});
      newPreparedId=prepared.id;
      stage='switch-model';
      binding=await this.manager.setModel({...this.identity,id:prepared.id,modelId:request.model});
      stage='apply-effort';
      const effort=await this.applyEffort(prepared.id,request.reasoningEffort);
      stage='bind-host-session';
      this.bindings.set(sessionId,binding);
      const selected={execution:'acp',provider:request.provider,model:binding.modelId,displayName:binding.displayName,...(effort===undefined?{}:{reasoningEffort:effort})};
      created=await this.ctx.agents.create({sessionId,meta:{cwd,parentSession:agent.id,isSeeded:true},inheritedEventCount:inherited.length,...(inherited.seed===undefined?{}:{seed:inherited.seed}),agentOptions:{execution:'acp',provider:request.provider,model:binding.modelId},
        setup:async(_ctx,external)=>{
          this.recordPluginRecord(external.session,'plugin:acp/session-bound',{engine,externalSessionId:binding.acpSessionId,userId:this.identity.userId,device:this.identity.device,cwd,sourceSessionId:agent.id,recovery:'readonly_archive'});
          external.session.append('execution/model-confirmed',selected);
          if(inherited.length>0)this.appendContinuationNotice(external.session);
        }});
      this.handles.set(sessionId,created);
      stage='attach-workspace';
      const workspace=this.ctx.workspaceRegistry.list().find(w=>w.sessionIds.includes(agent.id));
      if(workspace)await workspace.attachSession(sessionId);
      return {selected,sessionId};
    }catch(error){
      const cleanup=[];
      if(created)cleanup.push(Promise.resolve().then(()=>created.dispose()));
      if(newPreparedId)cleanup.push(Promise.resolve().then(()=>this.manager.closeSession({...this.identity,id:newPreparedId})));
      await Promise.allSettled(cleanup);
      this.handles.delete(sessionId);
      this.bindings.delete(sessionId);
      this.listeners.delete(sessionId);
      await this.recordFailure('select:'+engine+':'+stage,error);
      throw new Error(subscriptionFailure(error));
    }
  }
}
export const name='dsh-unified-acp';
export const inject=MainChatAcp.inject;
export function apply(ctx,config) {ctx.plugin(MainChatAcp,config);}
