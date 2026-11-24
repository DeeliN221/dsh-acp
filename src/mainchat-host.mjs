import { Service } from '@deepseek-ai/cordis';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import { agentEvents } from '@deepseek-ai/dsh-agent';
import { createScope } from '@deepseek-ai/dsh-scope';
import { AssistantStreamAccumulator, BlockAssembler, createAssistantMessage } from '@deepseek-ai/dsh-llm';
import { UnifiedManager } from './unified-manager.mjs';
import { createAcpDriverProvider } from './acp-driver.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const engineFor = provider => ({ 'acp:agy':'agy', 'acp:copilot':'copilot' })[provider];
const labels = { agy:'Google Antigravity · Gemini', copilot:'GitHub Copilot · Claude' };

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
          if(probe.state==='login_required')throw new Error('待登录：请在运行此 Host 的设备使用该引擎的官方 CLI 登录后重新加载模型目录');
          throw new Error('引擎连接已结束，请重新加载模型目录');
        }
        const models=probe.models.availableModels.map(m=>({id:m.modelId,name:m.name,description:labels[engine]+' · 官方 CLI 订阅'}));
        if(!models.length)throw new Error('该引擎尚未报告允许的模型');
        groups.push({id:'acp:'+engine,name:labels[engine],models});
      }catch(error){failures.push({id:'acp:'+engine,name:labels[engine],message:String(error.message).slice(0,600)});}
    }
    return {groups,failures};
  }
  handlesSelection(agent,request) { return !!engineFor(request.provider) || this.ctx.agents.executionOf(agent.session)==='acp'; }
  validatePrompt(agent,request) {
    if(this.ctx.agents.executionOf(agent.session)!=='acp')return;
    const binding=this.bindings.get(agent.id);
    if(!binding)throw new Error('此会话已归档或 Host 已重启，请新建会话');
    if(request.mode==='steer')throw new Error('该引擎当前使用排队发送，请在本回合结束后继续');
    if(!request.content.length || request.content.some(part=>part.type!=='text'))throw new Error('此版本外部 Agent 仅接受文字输入');
  }
  async selectModel(agent,request) {
    if(agent.status!=='idle')throw new Error('请先停止当前回合再切换模型');
    const engine=engineFor(request.provider);
    if(!engine)throw new Error('切换到原生模型请新建对话；外部会话保留原引擎和上下文');
    if(request.reasoningEffort)throw new Error('该引擎尚未报告可切换的思考深度');
    let binding=this.bindings.get(agent.id);
    if(binding && binding.engine===engine) {
      return agent.runMaintenance(async()=>{
      const confirmed=await this.manager.setModel({...this.identity,id:binding.id,modelId:request.model});
      Object.assign(binding,confirmed);
      const selected={execution:'acp',provider:request.provider,model:confirmed.modelId,displayName:confirmed.displayName};
      agent.session.append('execution/model-confirmed',selected);
      return {selected};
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
      this.listeners.delete(sessionId);throw error;
    }
  }
}
export const name='dsh-unified-acp';
export const inject=MainChatAcp.inject;
export function apply(ctx,config) {ctx.plugin(MainChatAcp,config);}
