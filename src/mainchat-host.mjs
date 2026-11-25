import { Service } from '@deepseek-ai/cordis';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import { agentEvents } from '@deepseek-ai/dsh-agent';
import { createScope } from '@deepseek-ai/dsh-scope';
import { AssistantStreamAccumulator, BlockAssembler, createAssistantMessage } from '@deepseek-ai/dsh-llm';
import { UnifiedManager } from './unified-manager.mjs';
import { createAcpDriverProvider } from './acp-driver.mjs';
import { diagnosticMessage, subscriptionFailure } from './subscription-messages.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const engineFor = provider => ({ 'acp:agy':'agy', 'acp:copilot':'copilot' })[provider];
const labels = { agy:'Google Antigravity', copilot:'GitHub Copilot' };

/** Installed as a Host service, with no independent chat panel or LLM adapter. */
export class MainChatAcp extends Service {
  static inject = ['agents','sessionProjections','sessionPersistence','workspaceRegistry','approval'];
  constructor(ctx, config) {
    super(ctx,'externalAgents');
    if(!config?.ownerIdentity?.userId || !config.ownerIdentity.device)throw new Error('Explicit ownerIdentity required');
    this.identity = Object.freeze({...config.ownerIdentity});
    this.config = config;
    this.listeners = new Map(); this.bindings = new Map(); this.handles = new Map(); this.probes = new Map(); this.catalogWork = null;
    this.manager = new UnifiedManager({...config,onEvent:event=>{
      for(const listener of this.listeners.get(event.dshSessionId) ?? [])listener(event);
      if((event.type==='session_update' && event.data.sessionUpdate==='config_option_update') || ['turn_error','disconnected'].includes(event.type)) {
        queueMicrotask(()=>{ void this.configurationChanged(event).catch(error=>{ this.ctx.logger.error(String(error)); }); });
      }
    }});
  }
  async [Service.init]() {
    if (typeof this.ctx.agents.registerDriver !== 'function' || typeof this.ctx.agents.executionOf !== 'function') throw new Error('ACP requires the maintained DSH 0.2.3 core with external Agent driver support');
    await this.manager.ready;
    // Only in-process handles are writable. Persisted ACP mappings remain read-only after restart.
    const provider = createAcpDriverProvider({manager:this.manager,
      lookupBinding:id=>this.bindings.get(id),
      releaseBinding:binding=>this.releaseBinding(binding),
      // Driver scope belongs to AgentLoop, whose dependencies do not include approval.
      // Keep service access in this Host's declared context; pass the actual agent unchanged.
      requestApproval:request=>this.ctx.approval.request(request),
      subscribe:(binding, listener)=>{
        const id=binding.dshSessionId;const set=this.listeners.get(id)??new Set();this.listeners.set(id,set);set.add(listener);
        return ()=>{set.delete(listener);if(!set.size)this.listeners.delete(id);};
      },
      runtime:{createScope,agentEvents,AssistantStreamAccumulator,BlockAssembler,createAssistantMessage,appendPluginRecord},
    });
    this.ctx.effect(()=>this.ctx.agents.registerDriver('acp',provider));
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
        const models=probe.models.availableModels.map(m=>({id:m.modelId,name:m.name,description:labels[engine]+' 订阅；切换订阅时新建对话，原对话保留'}));
        if(!models.length)throw new Error('此订阅暂无可用模型，请检查登录与订阅状态');
        groups.push({id:'acp:'+engine,name:labels[engine],models});
      }catch(error){this.ctx.logger.error(diagnosticMessage(error));failures.push({id:'acp:'+engine,name:labels[engine],message:subscriptionFailure(error)});}
    }
    return {groups,failures};
  }
  handlesSelection(agent,request) { return !!engineFor(request.provider) || this.ctx.agents.executionOf(agent.session)==='acp'; }
  validatePrompt(agent,request) {
    if(this.ctx.agents.executionOf(agent.session)!=='acp')return;
    const binding=this.bindings.get(agent.id);
    if(!binding)throw new Error('此对话已结束连接，历史记录仍保留，请新建对话继续');
    if(request.mode==='steer')throw new Error('当前订阅使用排队发送，请在本回合结束后继续');
    if(!request.content.length || request.content.some(part=>part.type!=='text'))throw new Error('此订阅当前仅支持文字输入');
  }
  async selectModel(agent,request) {
    if(agent.status!=='idle')throw new Error('请先停止当前回合再切换模型');
    const engine=engineFor(request.provider);
    if(!engine)throw new Error('切换到其他订阅请新建对话；当前对话及上下文仍保留');
    if(request.reasoningEffort)throw new Error('此模型暂不支持调整思考深度');
    let binding=this.bindings.get(agent.id);
    if(binding && binding.engine===engine) {
      return agent.runMaintenance(async()=>{
        try {
          const confirmed=await this.manager.setModel({...this.identity,id:binding.id,modelId:request.model});
          Object.assign(binding,confirmed);
          const selected={execution:'acp',provider:request.provider,model:confirmed.modelId,displayName:confirmed.displayName};
          agent.session.append('execution/model-confirmed',selected);
          return {selected};
        } catch(error) { this.ctx.logger.error(diagnosticMessage(error)); throw new Error(subscriptionFailure(error)); }
      });
    }
    // A new full Agent owns the chosen engine. No hidden native/other-engine context is copied.
    const sessionId='session-'+randomUUID();
    const cwd=agent.session.header.cwd;
    if(!cwd)throw new Error('会话缺少工作目录');
    let created, newPreparedId;
    try {
      const prepared=await this.manager.create({...this.identity,dshSessionId:sessionId,engine,cwd});
      newPreparedId=prepared.id;
      binding=await this.manager.setModel({...this.identity,id:prepared.id,modelId:request.model});
      this.bindings.set(sessionId,binding);
      const selected={execution:'acp',provider:request.provider,model:binding.modelId,displayName:binding.displayName};
      created=await this.ctx.agents.create({sessionId,meta:{cwd},agentOptions:{execution:'acp',provider:request.provider,model:binding.modelId},
        setup:async(_ctx,external)=>{
          appendPluginRecord(external.session,'plugin:acp/session-bound',{engine,externalSessionId:binding.acpSessionId,userId:this.identity.userId,device:this.identity.device,cwd,sourceSessionId:agent.id,recovery:'readonly_archive'});
          external.session.append('execution/model-confirmed',selected);
        }});
      this.handles.set(sessionId,created);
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
      this.listeners.delete(sessionId);this.ctx.logger.error(diagnosticMessage(error));throw new Error(subscriptionFailure(error));
    }
  }
}
export const name='dsh-unified-acp';
export const inject=MainChatAcp.inject;
export function apply(ctx,config) {ctx.plugin(MainChatAcp,config);}
