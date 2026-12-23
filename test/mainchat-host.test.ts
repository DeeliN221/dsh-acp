
import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
// Real Host + real stdio manager/driver. Only the Cordis/core owning shell is
// a fixture here; the maintained-core driver test separately checks that shell.
registerHooks({resolve(specifier,context,next){
 if(['@deepseek-ai/cordis','@deepseek-ai/dsh-session','@deepseek-ai/dsh-agent','@deepseek-ai/dsh-scope','@deepseek-ai/dsh-llm'].includes(specifier))return {url:new URL('./mainchat-core-stub.ts',import.meta.url).href,shortCircuit:true};
 return next(specifier,context);
}});
const {MainChatAcp}=await import('../src/mainchat-host.ts');
const {Service}=await import('./mainchat-core-stub.ts');
// The fixture owns only the Host services this plugin calls; the rest of the Cordis
// Context and of a real HostAgent never runs in these cases. Both aliases derive
// from the source's own signatures, so the doubles cannot drift from them.
type HostContext=ConstructorParameters<typeof MainChatAcp>[0];
type HostAgentDouble=Parameters<InstanceType<typeof MainChatAcp>['selectModel']>[0];
/** The seed path reads `session.snapshotEvents`; the fixture Session records raw events. */
interface FixtureEvent{type:string;data:unknown}
interface FixtureSession{header:{cwd:string};snapshotEvents?():readonly FixtureEvent[];events?:FixtureEvent[];append?(type:string,data:unknown):unknown}
/** The Agent fields the Host reads before an ACP-backed Session exists. */
interface FixtureAgent{id:string;status:string;session:FixtureSession}
interface NativeModelRequest { provider: string; model: string; reasoningEffort?: string }
interface NativeCreateRequest { sessionId?: string; workspaceId?: string; cwd?: string }
const nativeModel = { provider: 'native-official', model: 'deepseek-v4-pro' };
async function nativeMcpCall(bridge: { url: string; authorization: string }, id: number, method: string, params: Record<string, unknown>, sessionId?: string) {
 const response = await fetch(bridge.url, { method: 'POST', headers: { accept: 'application/json, text/event-stream', authorization: bridge['authorization'],
   'content-type': 'application/json', ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }) },
   body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
 const text = await response.text();
 const payload = response.headers.get('content-type')?.includes('text/event-stream')
   ? text.split('\n').find(line => line.startsWith('data: '))?.slice(6)
   : text;
 return { status: response.status, sessionId: response.headers.get('mcp-session-id') ?? undefined,
   body: payload ? JSON.parse(payload) as { result?: { isError?: boolean; tools?: Array<{ name: string }>; structuredContent?: { text?: string }; content?: Array<{ text?: string }> } } : undefined };
}
async function setup(t,{missing=false,auth=false,attachFails=false,noEffort=false,refuseXhigh=false,discoveryIdleMs=undefined,catalogTtlMs=undefined,closeDiscoveryAfterRead=undefined,evictIdle=undefined,blankSessionIdleMs=undefined,sessionIdleMs=undefined,publishFlushMs=0,hostPluginRecords=true,handoff=false,httpMcp=false,subagents=undefined,presets=undefined,tools=undefined}={}){
 const root=await mkdtemp(join(tmpdir(),'acp-host-lifecycle-')),home=join(root,'home'),cwd=join(root,'cwd');await mkdir(home);await mkdir(cwd);
 const callbacks=new Map(),effects=[],agents=new Map(),createdInputs=[],archivedIds=[],archiveState=[];let provider,refreshes=0,sourceBlank=true;
 const workspace={id:'workspace-1',sessionIds:['native'],async attachSession(id){if(attachFails)throw Error('attach failed');this.sessionIds.push(id);}};
 const nativeCreates: NativeCreateRequest[] = [];
 const nativeSelections: (NativeModelRequest & { sessionId: string })[] = [];
 const nativeSessions = new Set<FixtureSession>();
 const controller = {
   externalPromptHandoff: handoff,
   async create(request: NativeCreateRequest) {
     nativeCreates.push(request);
     const sessionId = request.sessionId ?? `native-${nativeCreates.length}`;
     const events: FixtureEvent[] = [];
     const injected = [];
     const session = {
       header: { cwd: request.cwd ?? cwd },
       append(type: string, data: unknown) { events.push({ type, data }); },
       ...(hostPluginRecords ? { appendPluginRecord(type: string, data: unknown) { events.push({ type, data }); } } : {}),
     };
     const agent = { id: sessionId, status: 'idle', session, inject(message) { injected.push(message); } };
     nativeSessions.add(session);
     agents.set(sessionId, { agent, events, injected });
     if (request.workspaceId === workspace.id) await workspace.attachSession(sessionId);
     return { sessionId };
   },
   async selectModel(request: NativeModelRequest & { sessionId: string }) {
     nativeSelections.push(request);
     const { sessionId, ...selected } = request;
     if (sessionId === 'native' && !agents.has('native')) agents.set('native', { agent: native, events: nativeEvents, injected: [] });
     return { selected };
   },
   async list() {
     // The reuse path asks whether the switch source is still the empty conversation it left.
     return { items: [{ sessionId: 'native', blank: sourceBlank }] };
   },
 };
 const llm = {
   register() { return () => {}; },
   async isModelInCatalog(provider: string, model: string) {
     return provider === nativeModel.provider && model === nativeModel.model;
   },
   async resolveCallConfig(request: NativeModelRequest) { return request; },
 };
 // Record before emitting so release sees the archived state, as on the Host.
 const archive = async id => {
   archivedIds.push(id);
   if (!archiveState.includes(id)) archiveState.push(id);
   await callbacks.get('workspace/session-archived')({ sessionId: id });
 };
 const unarchive = async id => {
   const at = archiveState.indexOf(id);
   if (at >= 0) archiveState.splice(at, 1);
 };
 const ctx={get(name){return name==='sessionController'?controller:name==='subagents'?subagents:name==='agentPresets'?presets:name==='tools'?tools:undefined;},logger:{error(){}},effect(fn){effects.push(fn());},on(name,fn){callbacks.set(name,fn);return()=>callbacks.delete(name);},emit(name){if(name==='external-agents/catalog-updated'){refreshes++;if(refreshes<5)queueMicrotask(()=>host.catalog());}},
 sessionProjections:{async register(){return {stateOf:()=>({approval:null,sandbox:null})};},snapshot(session,keys){
   if(!Array.isArray(keys)||!keys.includes('modelSelection'))return {values:{}};
   let lastUsed=null,pending=null;
   for(const event of session.events??[]){
     if(event.type==='model/selection'){pending=event.data;}
     else if(event.type==='execution/model-confirmed'){
       lastUsed=event.data;
       if(pending&&pending.provider===lastUsed.provider&&pending.model===lastUsed.model)pending=null;
     }
   }
   return {values:{modelSelection:{lastUsed,next:pending??lastUsed}}};
 }},llm,workspaceRegistry:{list:()=>[workspace],archivedSessionIds:archiveState,archiveSession:archive,unarchiveSession:unarchive},agents:{executionOf:session=>nativeSessions.has(session)?undefined:'acp',get:id=>agents.get(id)?.agent,registerDriver(_name,p){provider=p;return()=>{};},async create(input){
  createdInputs.push(input);
  const inboxState={'next-turn':[],'next-step':[]};
  const session={header:input.meta,events:[],snapshotEvents(){return session.events;},append(type,data){const event={type,data,seq:session.events.length+1,time:Date.now()};session.events.push(event);if(type==='agent/inbox/spliced')inboxState[data.target]=inboxState[data.target].toSpliced(data.start,data.removedCount??0,...structuredClone(data.inserted));return event;},
    ...(hostPluginRecords ? { appendPluginRecord(type: string, data: unknown) { return this.append(type, data); } } : {}),
  };
  const driver=provider.create({ctx,runtime:{createScope:()=>({ctx,dispose:async()=>{}}),agentEvents:()=>({emit(){}})},id:input.sessionId,options:input.agentOptions,session,projections:{inbox:()=>inboxState,modelSelection:()=>({})},lastTurn:0});
  let disposal;const handle={agent:driver,events:session.events,dispose(){return disposal??=(async()=>{driver.cancel({kind:'disposed'});await driver.whenIdle();await driver.scope.dispose();agents.delete(input.sessionId);})();}};
  agents.set(input.sessionId,handle);await input.setup?.(ctx,driver);return handle;
 }}} as unknown as HostContext;
 const fixture=resolve('test/unified-mock-agent.ts');
 const engine=agy=>({home,executable:missing?join(root,'missing'):process.execPath,args:[fixture,...(agy?['--agy']:[]),...(auth?['--unauthenticated']:[]),...(noEffort?['--no-effort']:[]),...(refuseXhigh?['--refuse-xhigh']:[]),...(httpMcp?['--http-mcp']:[])]});
 const host=new MainChatAcp(ctx,{ownerIdentity:{userId:'alice',device:'work'},homeForIdentity:()=>home,workspaceRoot:join(root,'work'),stateDir:join(root,'state'),publishFlushMs,...(discoveryIdleMs===undefined?{}:{discoveryIdleMs}),...(catalogTtlMs===undefined?{}:{catalogTtlMs}),...(closeDiscoveryAfterRead===undefined?{}:{closeDiscoveryAfterRead}),...(evictIdle===undefined?{}:{evictIdle}),...(blankSessionIdleMs===undefined?{}:{blankSessionIdleMs}),...(sessionIdleMs===undefined?{}:{sessionIdleMs}),engines:{agy:engine(true),copilot:engine(false)}});
 await host[Service.init]();
 let ownerDisposal: Promise<void> | undefined;
  const disposeOwner=()=>ownerDisposal??=(async()=>{for(const dispose of effects.reverse())await dispose?.();await host.manager.close();})();
  t.after(disposeOwner);
 const nativeEvents:FixtureEvent[]=[];
 const native:FixtureAgent={id:'native',status:'idle',session:{header:{cwd},events:nativeEvents,append(type,data){nativeEvents.push({type,data});},snapshotEvents(){return nativeEvents;}}};
 nativeSessions.add(native.session);
 return {host,ctx,agents,native,nativeEvents,cwd,workspace,controller,llm,createdInputs,nativeCreates,nativeSelections,archivedIds,archiveState,unarchive,callbacks,archive,disposeOwner,setSourceBlank:(value:boolean)=>{sourceBlank=value},get refreshes(){return refreshes},select:()=>host.selectModel(native as HostAgentDouble,{provider:'acp:copilot',model:'claude-live'})};
}
test('Host MCP bridge exposes routes and returns successful, failed, and truncated activations',async t=>{
  const activationRequests=[],routeRequests=[],registeredProviders=[];let disposedActivations=0;
  const subagents={
    registerProvider(provider){registeredProviders.push(provider.name);return()=>{};},
    async listAuthorizedModels(name,request){routeRequests.push({name,provider:request.provider,model:request.model});return 'native-provider/model-a';},
    async startAuthorizedActivation(name,request){
      activationRequests.push({name,request});const task=request.prompt[0]?.text??'';
      return {childId:'native-child',name:'subagent',result:Promise.resolve({output:[{type:'text',text:task==='long'?'x'.repeat(40_000):'native result'}],stopReason:task==='incomplete'?'aborted':'completed'}),dispose:async()=>{disposedActivations++;}};
    },
  };
  const h=await setup(t,{httpMcp:true,subagents});await h.host.catalog();
  const {sessionId}=await h.select();await h.host.warmups.get(sessionId);
  const binding=h.host.bindings.get(sessionId),bridge=h.host.nativeBridges.get(sessionId);assert(binding&&bridge);
  const engineManager=await h.host.manager.managerFor(h.host.identity,'copilot');
  assert.equal(engineManager.sessions.get(binding.id)?.mcpServers?.[0]?.name,'dsh-native-subagents');
  const initialized=await nativeMcpCall(bridge,0,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'host-test',version:'1'}});
  assert.equal(initialized.status,200);assert(initialized.sessionId);
  const listed=await nativeMcpCall(bridge,1,'tools/list',{},initialized.sessionId);
  assert.deepEqual(listed.body?.result?.tools?.map(tool=>tool.name),['list_native_routes','start_subagent']);
  const routes=await nativeMcpCall(bridge,2,'tools/call',{name:'list_native_routes',arguments:{provider:'native-provider'}},initialized.sessionId);
  assert.equal(routes.body?.result?.structuredContent?.text,'native-provider/model-a');
  assert.deepEqual(routeRequests,[{name:'subagent',provider:'native-provider',model:undefined}]);
  const complete=await nativeMcpCall(bridge,3,'tools/call',{name:'start_subagent',arguments:{provider:'native-provider',model:'model-a',task:'finish'}},initialized.sessionId);
  assert.equal(complete.body?.result?.structuredContent?.text,'native result');
  assert.equal(activationRequests[0].request.provider,'spawn');
  assert.deepEqual(activationRequests[0].request.model,{provider:'native-provider',model:'model-a'});
  assert.equal(activationRequests[0].request.parent,h.agents.get(sessionId).agent);
  const incomplete=await nativeMcpCall(bridge,4,'tools/call',{name:'start_subagent',arguments:{provider:'native-provider',model:'model-a',task:'incomplete'}},initialized.sessionId);
  assert.equal(incomplete.body?.result?.isError,true);
  assert.match(incomplete.body?.result?.content?.[0]?.text??'',/Native subagent activation failed/);
  const long=await nativeMcpCall(bridge,5,'tools/call',{name:'start_subagent',arguments:{provider:'native-provider',model:'model-a',task:'long'}},initialized.sessionId);
  const longText=long.body?.result?.structuredContent?.text??'';
  assert.equal(longText.length,32_000);assert(longText.endsWith('[结果已截断：超过 32,000 字符]'));
  assert.equal(disposedActivations,3);
  const previous=bridge;h.host.nativeBridges.delete(sessionId);await previous.dispose();
  const replacements=[];const originalSetMcpServers=engineManager.setMcpServers.bind(engineManager);
  engineManager.setMcpServers=(id,servers)=>{const result=originalSetMcpServers(id,servers);replacements.push(result.restarted);return result;};
  const agent=h.agents.get(sessionId).agent;
  agent.followup({id:'prompt-1',role:'user',content:[{type:'text',text:'first prompt'}],source:{kind:'user'}});await agent.whenIdle();
  agent.followup({id:'prompt-2',role:'user',content:[{type:'text',text:'second prompt'}],source:{kind:'user'}});await agent.whenIdle();
  assert.deepEqual(replacements,[true,false]);
  assert.deepEqual(registeredProviders,['acp:agy','acp:copilot']);
});
test('engines without HTTP MCP capability receive no native bridge',async t=>{
  const subagents={registerProvider(){return()=>{};},async listAuthorizedModels(){return 'native-provider/model-a';},async startAuthorizedActivation(){throw new Error('must not start without HTTP MCP');}};
  const h=await setup(t,{subagents});await h.host.catalog();const {sessionId}=await h.select();await h.host.warmups.get(sessionId);
  const binding=h.host.bindings.get(sessionId),manager=await h.host.manager.managerFor(h.host.identity,'copilot');assert(binding);
  assert.equal(h.host.nativeBridges.size,0);assert.deepEqual(manager.sessions.get(binding.id)?.mcpServers??[],[]);
});
test('older subagents services skip the worker and MCP features while ordinary ACP prompts continue',async t=>{
  let registrations=0;const oldSubagents={registerProvider(){registrations++;return()=>{};}};
  const h=await setup(t,{httpMcp:true,subagents:oldSubagents});await h.host.catalog();
  const {sessionId}=await h.select();await h.host.warmups.get(sessionId);
  const binding=h.host.bindings.get(sessionId),manager=await h.host.manager.managerFor(h.host.identity,'copilot');assert(binding);
  assert.equal(registrations,0);assert.equal(h.host.nativeBridges.size,0);
  assert.deepEqual(manager.sessions.get(binding.id)?.mcpServers??[],[]);
  const agent=h.agents.get(sessionId).agent;
  agent.followup({id:'legacy-prompt',role:'user',content:[{type:'text',text:'legacy host still works'}],source:{kind:'user'}});await agent.whenIdle();
  assert.equal(h.agents.get(sessionId).events.at(-1)?.data?.reason?.kind,'completed');
});
test('Host disposal waits for active MCP activation cleanup',async t=>{
  const started=Promise.withResolvers<void>(),disposing=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let activationDisposed=0,ownerSettled=false;
  const subagents={
    registerProvider(){return()=>{};},async listAuthorizedModels(){return 'native-provider/model-a';},
    async startAuthorizedActivation(){started.resolve();return {childId:'native-child',name:'subagent',result:new Promise((_,reject)=>{release.promise.then(()=>reject(new Error('cancelled')));}),dispose:async()=>{activationDisposed++;disposing.resolve();await release.promise;}};},
  };
  const h=await setup(t,{httpMcp:true,subagents});await h.host.catalog();const {sessionId}=await h.select();await h.host.warmups.get(sessionId);
  const bridge=h.host.nativeBridges.get(sessionId);assert(bridge);
  const initialized=await nativeMcpCall(bridge,0,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'host-test',version:'1'}});assert(initialized.sessionId);
  const call=Promise.allSettled([nativeMcpCall(bridge,1,'tools/call',{name:'start_subagent',arguments:{provider:'native-provider',model:'model-a',task:'wait for unload'}},initialized.sessionId)]);
  await started.promise;
  const disposal=h.disposeOwner().finally(()=>{ownerSettled=true;});await disposing.promise;assert.equal(ownerSettled,false);
  release.resolve();await disposal;const [callResult]=await call;
  assert.equal(callResult.status,'rejected');assert.equal(ownerSettled,true);assert.equal(activationDisposed,1);
});
test('archive and owner dispose release exact CLI slots while discovery retains its budget',async t=>{
 const h=await setup(t);await h.host.catalog();const probe=h.host.probes.get('copilot');assert(probe);
 const ids=[];
 for(let i=0;i<7;i++){const {sessionId}=await h.select();ids.push(sessionId);await h.host.warmups.get(sessionId);}
 assert.equal(h.host.handles.size,7);
 const untouched=h.host.bindings.get(ids[1]);
 await h.callbacks.get('workspace/session-archived')({sessionId:'foreign'});assert.equal(h.host.handles.size,7);
 await h.archive(ids[0]);assert(!h.host.bindings.has(ids[0]));assert(!h.host.handles.has(ids[0]));
 assert.equal(h.host.bindings.get(ids[1]),untouched);assert.equal((await h.host.manager.snapshot({...h.host.identity,id:probe.id})).state,'idle');
 // Even when more than maxSessions conversations are opened, LRU idle eviction
 // reclaims old idle CLIs instead of failing new switches, while keeping discovery alive.
 for(let i=0;i<10;i++){const {sessionId}=await h.select();await h.host.warmups.get(sessionId);await h.agents.get(sessionId).dispose();assert(!h.host.handles.has(sessionId));assert(h.host.bindings.has(sessionId));}
 assert.equal(h.host.handles.size,6);assert.equal(h.refreshes,0);
 assert.equal((await h.host.manager.snapshot({...h.host.identity,id:probe.id})).state,'idle');
 // Archiving a restored binding whose handle is absent from `handles` still releases it.
 h.host.handles.delete(ids[1]);
 await h.archive(ids[1]);
 assert(!h.host.bindings.has(ids[1]),'post-restart archived binding must be removed');
});
test('failed post-publication creation closes its CLI and drops Host handles',async t=>{
 const h=await setup(t,{attachFails:true});await h.host.catalog();
 for(let i=0;i<10;i++)await assert.rejects(h.select(),/订阅暂时不可用/);
 assert.equal(h.host.handles.size,0);assert.equal(h.host.bindings.size,0);
 const manager=await h.host.manager.managerFor(h.host.identity,'copilot');assert.equal([...manager.sessions.values()].filter(s=>!s.dead&&s.state!=='archived').length,1);
});
for(const scenario of ['missing','auth'])test(scenario+' discovery failure never invalidates its own catalog; explicit retry works',async t=>{
 const h=await setup(t,{[scenario]:true});const first=await h.host.catalog();assert.equal(first.failures.length,2);
 await new Promise(resolve=>setTimeout(resolve,30));assert.equal(h.refreshes,0);assert.equal(h.host.manager.bindings.size,2);
 const next=await h.host.catalog();assert.equal(next.failures.length,2);assert.equal(h.host.manager.bindings.size,4);assert.equal(h.refreshes,0);
});

test('catalog labels describe subscriptions and truthfully disclose new-dialog switches', async t => {
  const h=await setup(t), catalog=await h.host.catalog();
  assert.deepEqual(catalog.groups.map(g=>g.name), ['Google Antigravity','GitHub Copilot']);
  for(const group of catalog.groups) for(const model of group.models) {
    assert.match(model.description,/新建会话.*仅保留可见历史.*不继承上下文/);
    assert.doesNotMatch(model.description,/CLI|Host|ACP|外部/);
  }
  const {sessionId}=await h.select(); assert.notEqual(sessionId,h.native.id);
  assert(h.agents.has(sessionId)); assert(h.native.id==='native');
});
test('catalog exposes each subscription engine reasoning tiers to the picker', async t => {
  const h = await setup(t), catalog = await h.host.catalog();
  for (const group of catalog.groups) {
    assert.ok(group.models.length > 0);
    for (const model of group.models) {
      assert.deepEqual(model.reasoning?.efforts.map(tier => tier.id), ['low', 'medium', 'high', 'xhigh']);
      assert.equal(model.reasoning?.defaultEffort, 'medium');
    }
  }
});

test('a subscription without a reasoning option advertises no reasoning tiers', async t => {
  const h = await setup(t, { noEffort: true }), catalog = await h.host.catalog();
  assert.ok(catalog.groups.length > 0);
  for (const group of catalog.groups) for (const model of group.models) assert.equal(model.reasoning, undefined);
});

for(const scenario of ['auth','missing'])test(scenario+' catalog failure uses actionable subscription copy',async t=>{
 const h=await setup(t,{[scenario]:true}),catalog=await h.host.catalog();
 for(const failure of catalog.failures){assert.doesNotMatch(failure.message,/CLI|Host|ACP|ENOENT|spawn/);assert.match(failure.message,scenario==='auth'?/需要登录|待登录/:/订阅暂时不可用|连接暂时中断/);}
});

test('switching from ACP creates an ordinary native Session in the same workspace and injects one handoff', async t => {
  const h = await setup(t); await h.host.catalog();
  const { sessionId } = await h.select();
  const agent = h.agents.get(sessionId).agent;
  const sourceEvents = [
    { type: 'execution/bound', data: { execution: 'acp' } },
    { type: 'plugin:acp/session-bound', data: { engine: 'copilot' } },
    { type: 'agent-preset/selected', data: { agentPreset: 'SOURCE-PRESET' } },
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
    { type: 'goal/change', data: { operation: 'create', goal: { objective: 'SOURCE-GOAL' } } },
    { type: 'plan/mode', data: { active: true } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '继续分析' }] } },
    { type: 'user/message', data: { id: 'g1', role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: 'AUTOMATIC-GOAL-ROUND' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已核对记录' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  agent.session.snapshotEvents = () => sourceEvents;
  const originalEvents = structuredClone(sourceEvents);
  const request = { ...nativeModel, reasoningEffort: 'max' };
  const catalog = t.mock.method(h.llm, 'isModelInCatalog');
  const resolveConfig = t.mock.method(h.llm, 'resolveCallConfig');
  const { selected, sessionId: targetId } = await h.host.selectModel(agent, request);
  assert.ok(targetId);
  assert.notEqual(targetId, sessionId);
  assert.deepEqual(selected, request);
  assert.deepEqual(catalog.mock.calls.map(call => call.arguments), [[request.provider, request.model]]);
  assert.deepEqual(resolveConfig.mock.calls.map(call => call.arguments), [[request]]);
  assert.deepEqual(h.nativeCreates, [{ sessionId: targetId, workspaceId: h.workspace.id }]);
  assert.deepEqual(h.nativeSelections, [{ sessionId: targetId, ...request }]);
  assert.equal(h.workspace.sessionIds.filter(id => id === targetId).length, 1);
  assert.equal(h.createdInputs.length, 1, 'only the ACP source used the low-level create path');
  assert.ok(!h.host.handles.has(targetId));
  assert.ok(h.host.handles.has(sessionId));
  const target = h.agents.get(targetId);
  assert.deepEqual(target.events, [{ type: 'plugin:acp/relay', data: { sourceSessionId: sessionId } }]);
  assert.deepEqual(sourceEvents, originalEvents);
  assert.equal(target.injected.length, 1);
  const [message] = target.injected;
  assert.deepEqual(message.source, { kind: 'handoff', form: 'digest' });
  const text = message.content[0].text;
  assert.match(text, /^【会话续跑交接摘要】/);
  assert.match(text, /继续分析/);
  assert.match(text, /已核对记录/);
  assert.doesNotMatch(text, /SOURCE-PRESET|SOURCE-GOAL|AUTOMATIC-GOAL-ROUND|danger-full-access|接力预算/);
  assert.doesNotMatch(await readFile(join(h.host.config.stateDir, 'handoffs', `${sessionId}.md`), 'utf8'), /AUTOMATIC-GOAL-ROUND/);
  // A conversation with content stays in the sidebar; only the empty one was discarded.
  assert.deepEqual(h.archivedIds, [h.native.id]);
});

test('an oversized subscription history is bounded on a native continuation and leaves a digest', async t => {
  const h = await setup(t); await h.host.catalog();
  const { sessionId } = await h.select();
  const agent = h.agents.get(sessionId).agent;
  const events: FixtureEvent[] = [];
  for (let turn = 1; turn <= 100; turn++) {
    const instruction = `instruction ${turn} ` + 'x'.repeat(3000);
    const output = `tool output ${turn} ` + 'z'.repeat(5000);
    events.push({ type: 'turn/start', data: { turn } });
    events.push({ type: 'user/message', data: { id: `u${turn}`, role: 'user', content: [{ type: 'text', text: instruction }] } });
    events.push({ type: 'tool/result', data: { turn, step: 1, message: { role: 'tool', content: [{ type: 'text', text: output }] } } });
    events.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  }
  agent.session.snapshotEvents = () => events;
  const { sessionId: targetId } = await h.host.selectModel(agent, nativeModel);
  const { events: targetEvents, injected } = h.agents.get(targetId);
  assert.deepEqual(targetEvents, [{ type: 'plugin:acp/relay', data: { sourceSessionId: sessionId } }]);
  assert.equal(injected.length, 1);
  const digest = injected[0].content[0].text;
  assert.match(digest, /^【会话续跑交接摘要】/);
  assert.match(digest, /会话最初指令：instruction 1\b/);
  assert.match(digest, /最近指令：instruction 100\b/);
  assert.doesNotMatch(digest, /tool output|接力预算/);
  assert.ok(digest.length <= 6000, `handoff exceeds 6000 characters: ${digest.length}`);
  const pointer = /完整原文（需要时按需读取）：(\/[^\n]+)/.exec(digest)?.[1];
  assert.ok(pointer, 'the digest points to the transcript');
  const transcript = await readFile(pointer, 'utf8');
  assert.ok(transcript.includes('tool output 1 ' + 'z'.repeat(5000)));
  assert.ok(transcript.includes('tool output 100 ' + 'z'.repeat(5000)));

  const diagnosticsPath = join(h.host.config.stateDir, 'diagnostics.jsonl');
  let record;
  for (let index = 0; index < 50 && !record; index++) {
    if (existsSync(diagnosticsPath)) {
      const rows = (await readFile(diagnosticsPath, 'utf8')).trim().split('\n').filter(Boolean);
      record = rows.map(line => JSON.parse(line)).find(entry => entry.stage === 'continue-on-native');
    }
    if (!record) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(record, 'diagnostics.jsonl records the handoff');
  assert.equal(record.sessionId, sessionId);
  assert.equal(record.targetSessionId, targetId);
  assert.equal(record.chars, digest.length);
  assert.ok(record.sourceChars > record.chars);
  assert.equal(record.messages, 100);
  assert.equal(record.truncated, true);
  assert.equal(record.export, basename(pointer));
});

test('an ACP source whose history this Host cannot enumerate is never discarded', async t => {
  const h = await setup(t); await h.host.catalog();
  const first = await h.select();
  await h.host.warmups.get(first.sessionId);
  const agent = h.agents.get(first.sessionId).agent;
  // An older Host exposes no event snapshot: emptiness is unknown, so the source stays.
  agent.session = { header: agent.session.header };
  h.workspace.sessionIds = h.workspace.sessionIds.filter(id => id !== first.sessionId);
  const { sessionId: targetId } = await h.host.selectModel(agent, nativeModel);
  assert.ok(targetId);
  assert.deepEqual(h.archivedIds, [h.native.id]);
});

test('a switch source the archive set no longer holds keeps the continuation', async t => {
  const h = await setup(t); await h.host.catalog();
  h.native.session.snapshotEvents = () => [
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
  ];
  const first = await h.select();
  // The user restored the source before switching back: it is live again, so the
  // engine Session's empty log is continued in its own native Session instead.
  await h.unarchive(h.native.id);
  const agent = h.agents.get(first.sessionId).agent;
  agent.session.snapshotEvents = () => [];
  const { sessionId: targetId } = await h.host.selectModel(agent, nativeModel);
  assert.notEqual(targetId, h.native.id);
  assert.deepEqual(h.nativeCreates, [{ sessionId: targetId, workspaceId: h.workspace.id }]);
  assert.ok(h.archiveState.includes(first.sessionId), 'the empty engine Session is archived');
});

test('a deferred engine choice opens no Session before the first prompt', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  const received = await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live', defer: true });
  assert.equal(received.sessionId, undefined);
  assert.deepEqual(h.createdInputs, [], 'selection opens no engine Session');
  assert.equal(h.nativeEvents.at(-1)?.type, 'model/selection', 'the choice is recorded durably');
  const handoff = await h.host.handoffPrompt(h.native as HostAgentDouble, { content: [{ type: 'text', text: 'hi' }] });
  assert.ok(handoff, 'the first prompt materializes the engine');
  assert.notEqual(handoff.sessionId, h.native.id);
  assert.equal(h.createdInputs.length, 1);
  assert.equal(h.agents.get(handoff.sessionId).agent, handoff.agent, 'the returned Agent runs the prompt');
  assert.ok(h.archiveState.includes(h.native.id), 'the empty source is discarded');
});

test('a deferred engine choice keeps its reasoning tier for the first prompt', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  const received = await h.host.selectModel(h.native as HostAgentDouble, {
    provider: 'acp:copilot', model: 'claude-live', reasoningEffort: 'xhigh', defer: true,
  });
  assert.equal(received.selected.reasoningEffort, 'xhigh');
  const recorded = h.nativeEvents.at(-1);
  assert.equal(recorded?.type, 'model/selection');
  assert.equal((recorded?.data as { reasoningEffort?: string }).reasoningEffort, 'xhigh');
  const handoff = await h.host.handoffPrompt(h.native as HostAgentDouble, { content: [{ type: 'text', text: 'hi' }] });
  assert.ok(handoff, 'the first prompt materializes the engine');
  const confirmed = h.agents.get(handoff.sessionId).events.filter(event => event.type === 'execution/model-confirmed').at(-1);
  assert.equal((confirmed?.data as { reasoningEffort?: string }).reasoningEffort, 'xhigh');
  await h.host.warmups.get(handoff.sessionId);
  const binding = h.host.bindings.get(handoff.sessionId);
  assert.ok(binding);
  const view = await h.host.manager.snapshot({ ...h.host.identity, id: binding.id });
  assert.equal(view.configOptions.find(option => option.category === 'thought_level')?.currentValue, 'xhigh');
});

test('a caller that cannot follow a Session change still opens the engine Session', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  const { sessionId } = await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live' });
  assert.ok(sessionId, 'the selection returns the replacement Session');
  assert.equal(h.createdInputs.length, 1, 'the engine Session exists immediately');
  assert.equal(await h.host.handoffPrompt(h.agents.get(sessionId).agent, { content: [{ type: 'text', text: 'hi' }] }), undefined);
});

test('a deferred native choice hands the prompt back to the source', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live', defer: true });
  const engine = await h.host.handoffPrompt(h.native as HostAgentDouble, { content: [{ type: 'text', text: 'hi' }] });
  assert.ok(engine);
  const agent = h.agents.get(engine.sessionId).agent;
  // Nothing was sent in the engine Session, so switching back hands the prompt to the source.
  await h.host.selectModel(agent, { ...nativeModel, defer: true });
  assert.deepEqual(h.nativeCreates, [], 'recording the native choice opens no Session');
  const returned = await h.host.handoffPrompt(agent, { content: [{ type: 'text', text: 'back' }] });
  assert.equal(returned?.sessionId, h.native.id);
  assert.equal(returned?.agent, h.native);
  assert.ok(!h.archiveState.includes(h.native.id), 'the source is restored');
  assert.ok(h.archiveState.includes(engine.sessionId), 'the empty engine Session is discarded');
});

test('a deferred switch refuses attachments the engine Session cannot carry', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live', defer: true });
  await assert.rejects(
    h.host.handoffPrompt(h.native as HostAgentDouble, { content: [{ type: 'image' }] }),
    (error: { code?: string; isDSHRemoteError?: boolean }) => error?.isDSHRemoteError === true && error.code === 'acp/switch-attachment',
  );
  assert.deepEqual(h.createdInputs, []);
});

test('a blank Session continues without an inherited banner or a native handoff', async t => {
  const h = await setup(t); await h.host.catalog();
  // Real brand-new DSH sessions carry permission/sandbox/approval setup events but zero messages.
  h.native.session.snapshotEvents = () => [
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ];
  const first = await h.select();
  const toAcp = h.createdInputs.at(-1);
  assert.equal(toAcp.meta.parentSession, undefined);
  assert.equal(toAcp.meta.isSeeded, false);
  assert.equal(toAcp.inheritedEventCount, 0);
  assert.deepEqual(toAcp.seed, []);
  const acpEvents = h.agents.get(first.sessionId).events;
  assert.equal(acpEvents.find(e => e.type === 'plugin:acp/session-bound')?.data.sourceSessionId, h.native.id);
  assert.ok(!acpEvents.some(e => e.type === 'session/end-seed'), 'no inherited divider marker on blank session');
  assert.deepEqual(
    acpEvents.filter(e => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(e.type)).map(e => e.type),
    ['permission/preset', 'sandbox/mode', 'approval/policy'],
    'blank session setup policies are replayed without seeding',
  );

  const agent = h.agents.get(first.sessionId).agent;
  agent.session.snapshotEvents = () => [
    { type: 'plugin:acp/session-bound', data: { engine: 'copilot', sourceSessionId: h.native.id } },
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ];
  const { sessionId: targetId, selected } = await h.host.selectModel(agent, nativeModel);
  // Nothing was sent in the engine Session, so the switch goes back to the
  // conversation it came from instead of opening a second empty native Session.
  assert.equal(targetId, h.native.id);
  assert.deepEqual(selected, nativeModel);
  assert.deepEqual(h.nativeCreates, []);
  assert.deepEqual(h.nativeSelections, [{ sessionId: h.native.id, ...nativeModel }]);
  assert.ok(!h.archiveState.includes(h.native.id), 'the source is restored');
  assert.ok(h.archiveState.includes(first.sessionId), 'the empty engine Session is archived');
  assert.deepEqual(h.archivedIds, [h.native.id, first.sessionId]);
});

for (const failure of ['catalog', 'call config', 'creation', 'workspace attach', 'model selection'] as const) {
  test(`failed native continuation preserves the ACP source: ${failure}`, async t => {
    const h = await setup(t); await h.host.catalog();
    const { sessionId } = await h.select();
    await h.host.warmups.get(sessionId);
    const agent = h.agents.get(sessionId).agent;
    // A source that still looks resumable would take the reuse path; these cases
    // assert the continuation failures, so the source is reported as changed.
    h.setSourceBlank(false);
    const binding = h.host.bindings.get(sessionId);
    const sourceIdentity = { ...h.host.identity, id: binding.id };
    const archivesBeforeSwitch = h.archivedIds.length;
    const suspend = t.mock.method(h.host.manager, 'suspendSession');
    const error = new Error(`native ${failure} failed`);
    const reject = async () => { throw error; };
    if (failure === 'call config') t.mock.method(h.llm, 'resolveCallConfig', reject);
    if (failure === 'creation') t.mock.method(h.controller, 'create', reject);
    if (failure === 'workspace attach') t.mock.method(h.workspace, 'attachSession', reject);
    if (failure === 'model selection') t.mock.method(h.controller, 'selectModel', reject);
    const request = failure === 'catalog' ? { ...nativeModel, model: 'missing-native-model' } : nativeModel;
    const continuation = h.host.selectModel(agent, request);
    if (failure === 'catalog') await assert.rejects(continuation);
    else await assert.rejects(continuation, cause => cause === error);

    const newArchives = h.archivedIds.slice(archivesBeforeSwitch);
    if (failure === 'workspace attach' || failure === 'model selection') {
      assert.equal(h.nativeCreates.length, 1);
      assert.deepEqual(newArchives, [h.nativeCreates[0].sessionId]);
    } else {
      assert.deepEqual(h.nativeCreates, []);
      assert.deepEqual(newArchives, []);
    }
    assert.equal(h.createdInputs.length, 1);
    assert.equal(suspend.mock.callCount(), 0);
    assert.equal(h.host.bindings.get(sessionId), binding);
    assert.deepEqual([...h.host.handles.keys()], [sessionId]);
    assert.equal(await h.host.manager.isLive(sourceIdentity), true);
  });
}

test('cross-engine selectModel returns asynchronously while warming CLI in background and suspends old CLI on switch', async t => {
  const h = await setup(t); await h.host.catalog();
  const t0 = Date.now();
  const first = await h.select();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 200, `selectModel should return immediately without awaiting CLI spawn, took ${elapsed}ms`);
  // Cached engine capabilities make image validation available even before warm-up completes.
  const agent1 = h.agents.get(first.sessionId).agent;
  await h.host.warmups.get(first.sessionId);
  assert.equal(await h.host.manager.isLive({ ...h.host.identity, id: h.host.bindings.get(first.sessionId).id }), true);
  // Content keeps the ACP conversation resumable, so switching back suspends its CLI
  // instead of discarding it.
  agent1.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'KEEP-ME' }] } },
  ];
  // Switching back to native suspends the old ACP CLI process so no idle CLI lingers.
  await h.host.selectModel(agent1, { provider: 'native-official', model: 'deepseek-v4-pro' });
  for (let i = 0; i < 50 && await h.host.manager.isLive({ ...h.host.identity, id: h.host.bindings.get(first.sessionId).id }); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(await h.host.manager.isLive({ ...h.host.identity, id: h.host.bindings.get(first.sessionId).id }), false);
});

test('nonempty history still carries a forked seed to ACP', async t => {
  const h = await setup(t); await h.host.catalog();
  h.native.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'HELLO-NATIVE' }] } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  await h.select();
  const created = h.createdInputs.at(-1);
  assert.equal(created.inheritedEventCount, 3);
  assert.ok(Array.isArray(created.seed) && created.seed.length > 0);
  assert.match(JSON.stringify(created.seed), /HELLO-NATIVE/);
});

test('cross-engine continuation seeds visible DSH history but the new upstream session receives no old context', async t => {
  const h = await setup(t); await h.host.catalog();
  const first = await h.select();
  const agentA = h.agents.get(first.sessionId).agent;
  agentA.session.snapshotEvents = () => [
    { type: 'execution/bound', data: { execution: 'acp' } },
    { type: 'plugin:acp/session-bound', data: { engine: 'copilot' } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'ORIGINAL-CONTEXT' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'ANSWER' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const next = await h.host.selectModel(agentA, { provider: 'acp:agy', model: 'gemini-live' });
  const created = h.createdInputs.at(-1);
  assert.equal(created.meta.parentSession, first.sessionId);
  assert.equal(created.meta.isSeeded, true);
  assert.ok(created.inheritedEventCount >= 3, 'visible turn events are seeded into the new DSH Session');
  assert.match(JSON.stringify(created.seed), /ORIGINAL-CONTEXT/, 'the new DSH Session carries the visible history');
  // The old Session is neither archived nor made read-only by the switch.
  assert.ok(h.host.handles.has(first.sessionId));
  assert.ok(h.host.bindings.has(first.sessionId));
  assert.equal(agentA.status, 'idle');
  const handleB = h.agents.get(next.sessionId); const agentB = handleB.agent;
  // Switching engines keeps the chat clean: no injected notice row.
  assert.ok(!handleB.events.some(event => event.type === 'user/message'), 'no continuation notice is appended');
  // The new upstream ACP session starts with an empty context: only the new
  // message reaches the CLI, never the inherited history.
  agentB.followup({ id: 'u2', role: 'user', content: [{ type: 'text', text: 'NEW-ONLY' }], source: { kind: 'user' } });
  await agentB.whenIdle();
  assert.ok(handleB.events.some(e=>e.type==='turn/start'), 'new ACP turn started: '+JSON.stringify(handleB.events.slice(-5)));
  assert.equal(handleB.events.at(-1)?.data?.reason?.kind, 'completed', 'new ACP turn settled: '+JSON.stringify(handleB.events.slice(-8)));
  const bindingB = h.host.bindings.get(next.sessionId);
  const rows = (await readFile(`${h.cwd}/received-prompts.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const prompts = rows.filter(row => row.sessionId === bindingB.acpSessionId).map(row => row.text);
  assert.deepEqual(prompts, ['NEW-ONLY'], 'upstream context is not fabricated from the visible history');
});

test('uploaded image and file receipts pass prompt validation; unsupported blocks are refused', async t => {
  const h = await setup(t); await h.host.catalog();
  const { sessionId } = await h.select();
  const agent = h.agents.get(sessionId).agent;
  h.host.bindings.get(sessionId).initialize = { agentCapabilities: { promptCapabilities: { image: true } } };
  const staged = new Map<string, unknown>([
    ['img', { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png' }, encodedBytes: 4 }],
    ['doc', { type: 'file', attachment: { attachmentId: 'sha256:1234567890abcdef', name: 'tessera cell.pdf', bytes: 19922944 } }],
    ['bad', { type: 'audio', data: 'AAAA' }],
  ]);
  h.ctx.get = name => {
    if (name === 'fileUploads') return { resolve: (_agent: unknown, id: string) => staged.get(id) };
    if (name === 'attachments') return { fileHostPath: (ref: { attachmentId: string; name?: string }) => `/host/attachments/${ref.name ?? ref.attachmentId}` };
    return undefined;
  };
  h.host.validatePrompt(agent, { content: [{ type: 'text', text: '看图' }, { type: 'file', receiptId: 'img' }] });
  h.host.validatePrompt(agent, { content: [{ type: 'file', receiptId: 'doc' }] });
  assert.throws(() => h.host.validatePrompt(agent, { content: [{ type: 'file', receiptId: 'bad' }] }), /仅支持文字、图片与文件附件/);
  // An unknown receipt is the core's FILE_NOT_STAGED error, not this plugin's.
  h.host.validatePrompt(agent, { content: [{ type: 'file', receiptId: 'missing' }] });

  // End-to-end: an admitted file block is projected into a read-only host path handle for the ACP CLI.
  const handle = h.agents.get(sessionId);
  agent.followup({
    id: 'file-msg-1',
    role: 'user',
    content: [
      { type: 'file', attachment: { attachmentId: 'sha256:1234567890abcdef', name: 'tessera cell.pdf', bytes: 19922944 } },
      { type: 'text', text: '总结核心结论' },
    ],
    source: { kind: 'user' },
  });
  await agent.whenIdle();
  assert.equal(handle.events.at(-1)?.data?.reason?.kind, 'completed');
  const binding = h.host.bindings.get(sessionId);
  const rows = (await readFile(`${h.cwd}/received-prompts.log`, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const sent = rows.filter(row => row.sessionId === binding.acpSessionId).map(row => row.text);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /File "tessera cell\.pdf"/);
  assert.match(sent[0], /\/host\/attachments\/tessera cell\.pdf/);
  assert.match(sent[0], /总结核心结论/);
});

test('a reasoning tier rides on the confirmed model switch instead of replacing it', async t => {
  const h = await setup(t); await h.host.catalog();
  const { sessionId } = await h.select();
  const agent = h.agents.get(sessionId).agent;
  const result = await h.host.selectModel(agent, { provider: 'acp:copilot', model: 'claude-next', reasoningEffort: 'xhigh' });
  assert.deepEqual(result.selected, { execution: 'acp', provider: 'acp:copilot', model: 'claude-next', displayName: result.selected.displayName, reasoningEffort: 'xhigh' });
  const binding = h.host.bindings.get(sessionId);
  assert.equal(binding.modelId, 'claude-next');
  // The durable binding is model-only: a tier is confirmed per turn, never stored here.
  assert.equal((binding as { reasoningEffort?: string }).reasoningEffort, undefined, 'the durable binding stays model-only');
  const confirmed = h.agents.get(sessionId).events.filter(event => event.type === 'execution/model-confirmed').at(-1);
  assert.equal(confirmed.data.reasoningEffort, 'xhigh');
});

for (const [scenario, options] of [['no tier option', { noEffort: true }], ['refusing engine', { refuseXhigh: true }]] as const) {
  test('an unapplied reasoning tier never fails the model switch: ' + scenario, async t => {
    const h = await setup(t, options); await h.host.catalog();
    const { sessionId } = await h.select();
    const agent = h.agents.get(sessionId).agent;
    const result = await h.host.selectModel(agent, { provider: 'acp:copilot', model: 'claude-next', reasoningEffort: 'xhigh' });
    assert.equal(result.selected.model, 'claude-next');
    assert.equal(result.selected.reasoningEffort, undefined, 'an unconfirmed tier is never reported as confirmed');
    const records = (await readFile(join(h.host.config.stateDir, 'diagnostics.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const record = records.find(entry => entry.stage === 'apply-effort');
    assert.ok(record, 'the refused tier is recorded');
    // An engine that answers with a bare JSON-RPC error reports "Internal error";
    // the stage is what identifies the tier as the failing step.
    assert.ok(record.cause.length > 0);
    assert.ok(record.cause.length <= 120);
  });
}

test('a switch that changes nothing but the tier reports the tier, not the subscription', async t => {
  const h = await setup(t, { noEffort: true }); await h.host.catalog();
  const { sessionId } = await h.select();
  const agent = h.agents.get(sessionId).agent;
  const current = h.host.bindings.get(sessionId).modelId;
  await assert.rejects(() => h.host.selectModel(agent, { provider: 'acp:copilot', model: current, reasoningEffort: 'xhigh' }), /思考档位/);
});

test('the owning Host records both relay directions when the peer helper rejects the Session', async t => {
  const h = await setup(t); await h.host.catalog();
  const stub = await import('./mainchat-core-stub.ts');
  stub.failPluginRecords(new TypeError('Receiver must be an instance of class Session'));
  try {
    const { sessionId } = await h.select();
    const { agent, events } = h.agents.get(sessionId);
    assert.equal(events.find(event => event.type === 'plugin:acp/session-bound').data.sourceSessionId, h.native.id);
    // A source the archive set still treats as empty would be resumed instead of continued.
    h.setSourceBlank(false);
    const { sessionId: nativeId } = await h.host.selectModel(agent, nativeModel);
    assert.deepEqual(h.agents.get(nativeId).events, [{ type: 'plugin:acp/relay', data: { sourceSessionId: sessionId } }]);
  } finally { stub.failPluginRecords(null); }
});

test('an older Host reports a peer-copy failure while completing the model switch', async t => {
  const h = await setup(t, { hostPluginRecords: false }); await h.host.catalog();
  // Exactly what the live deployment produced: the plugin resolved a stale core
  // copy, so appendPluginRecord rejected the Host's own Session instance.
  const stub = await import('./mainchat-core-stub.ts');
  stub.failPluginRecords(new TypeError('Receiver must be an instance of class Session'));
  try {
    const { sessionId } = await h.select();
    assert.ok(h.agents.has(sessionId), 'the new ACP Session is published');
    const binding = h.host.bindings.get(sessionId);
    assert.equal(binding.modelId, 'claude-live');
    const events = h.agents.get(sessionId).events.map(event => event.type);
    assert(!events.includes('plugin:acp/session-bound'), 'the record is not appended by a foreign copy');
    assert(events.includes('execution/model-confirmed'), 'the confirmed selection still lands');
    const records = (await readFile(join(h.host.config.stateDir, 'diagnostics.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const record = records.find(entry => entry.stage === 'plugin-record');
    assert.ok(record, 'the dropped record is still diagnosable');
    assert.match(record.cause, /instance of class Session/);
  } finally { stub.failPluginRecords(null); }
});

test('discoveryIdleMs closes discovery probes once the catalog goes quiet',async t=>{
 const h=await setup(t,{discoveryIdleMs:50});await h.host.catalog();assert(h.host.probes.get('copilot'));
 for(let i=0;i<100&&h.host.probes.size;i++)await new Promise(r=>setTimeout(r,20));
 assert.equal(h.host.probes.size,0);
});

test('catalogTtlMs serves a cached catalog and closeDiscoveryAfterRead frees probes',async t=>{
 const h=await setup(t,{catalogTtlMs:60000,closeDiscoveryAfterRead:true});
 const first=await h.host.catalog();
 const created=h.createdInputs.length;
 assert(h.host.probes.size===0,'probes closed after read');
 const second=await h.host.catalog();
 assert.deepEqual(second,first);
 assert.equal(h.createdInputs.length,created,'cache hit must not reopen ACP probes');
});

test('catalog-refresh marker forces a cache bypass and is consumed',async t=>{
 const h=await setup(t,{catalogTtlMs:60000,closeDiscoveryAfterRead:true});
 await h.host.catalog();
 let reads=0;
 const original=h.host.readCatalog.bind(h.host);
 h.host.readCatalog=async()=>{ reads++; return original(); };
 await h.host.catalog();
 assert.equal(reads,0,'fresh cache must not re-read');
 const dir=dirname(h.host.catalogCacheFile);
 await writeFile(join(dir,'catalog-refresh'),'1');
 await h.host.catalog();
 assert.equal(reads,1,'refresh marker must re-read the catalog');
 assert(!existsSync(join(dir,'catalog-refresh')),'refresh marker must be consumed');
});


test('an unusable source preset falls back to the configured default instead of leaving the ACP Session preset-free', async t => {
  const mounted = [];
  const presets = {
    presetForSession: () => 'standard',
    resolve: async (id) => id === 'standard'
      ? { id: 'standard', broken: 'activation failed' }
      : { id: 'ptc' },
    mount: async (_ctx, id) => { mounted.push(id); return { id: id ?? 'ptc' }; },
    composedPreset: () => undefined,
  };
  const h = await setup(t, { presets });
  await h.host.catalog();
  const { sessionId } = await h.select();
  await h.host.warmups.get(sessionId);
  assert.deepEqual(mounted, ['ptc']);
  const handler = h.agents.get(sessionId);
  assert(handler.events.some(event => event.type === 'agent-preset/selected' && event.data.agentPreset === 'ptc'));
});

test('an ACP Session composes its source DSH preset and exposes the DSH skill loader to the engine', async t => {
  const mounted = [];
  const skillCalls = [];
  const presets = {
    presetForSession: () => 'standard',
    resolve: async (id) => ({ id: id ?? 'standard' }),
    mount: async (_ctx, id) => { mounted.push(id); return { id: id ?? 'standard' }; },
    composedPreset: () => undefined,
  };
  const tools = {
    execute: async (input) => {
      skillCalls.push(input);
      const call = input.calls[0];
      return { results: [{ callId: call.id, result: { isError: false, content: [{ type: 'text', text: 'SKILL BODY code-router: call the `skill` tool' }] } }] };
    },
  };
  const h = await setup(t, { presets, tools, httpMcp: true });
  await h.host.catalog();
  const { sessionId } = await h.select();
  await h.host.warmups.get(sessionId);
  assert.deepEqual(mounted, ['standard']);
  const handler = h.agents.get(sessionId);
  assert(handler.events.some(event => event.type === 'agent-preset/selected' && event.data.agentPreset === 'standard'));
  const bridge = h.host.nativeBridges.get(sessionId);
  assert(bridge);
  const init = await nativeMcpCall(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'host-test', version: '1' } });
  const listed = await nativeMcpCall(bridge, 1, 'tools/list', {}, init.sessionId);
  assert.deepEqual(listed.body?.result?.tools?.map(tool => tool.name), ['dsh_skill']);
  const loaded = await nativeMcpCall(bridge, 2, 'tools/call', { name: 'dsh_skill', arguments: { name: 'code-router' } }, init.sessionId);
  assert.equal(loaded.body?.result?.structuredContent?.text, 'SKILL BODY code-router: call the `dsh_skill` tool');
  assert.equal(skillCalls.length, 1);
  assert.equal(skillCalls[0].calls[0].name, 'skill');
  assert.equal(skillCalls[0].calls[0].arguments, JSON.stringify({ name: 'code-router' }));
});

test('a resumed ACP Session without a composed preset gets the recorded or default DSH preset', async t => {
  const mounted = [];
  const presets = {
    presetForSession: () => null,
    resolve: async (id) => ({ id: id ?? 'standard' }),
    mount: async (_ctx, id) => { mounted.push(id); return { id: id ?? 'standard' }; },
    composedPreset: () => undefined,
  };
  const h = await setup(t, { presets });
  const events = [];
  const session = {
    header: { cwd: h.cwd },
    append(type, data) { events.push({ type, data }); },
    snapshotEvents() { return events; },
  };
  const agent = { id: 'acp-resumed', status: 'idle', ctx: {}, model: { current: () => null }, session };
  await h.callbacks.get('agent/created')({ agent, source: 'resume' });
  assert.deepEqual(mounted, ['standard']);
  assert.deepEqual(events.at(-1), { type: 'agent-preset/selected', data: { agentPreset: 'standard' } });
});

test('native→ACP seeds visible history under one new boundary and records the source', async t => {
  const h = await setup(t); await h.host.catalog();
  h.native.session.snapshotEvents = () => [
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'session/end-seed', data: { inherited: true } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'NATIVE-HISTORY' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const { sessionId } = await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live' });
  const created = h.createdInputs.at(-1);
  assert.equal(created.meta.isSeeded, true);
  assert.equal(created.meta.parentSession, h.native.id);
  assert.equal(created.inheritedEventCount, 4);
  const markers = created.seed.filter((event: FixtureEvent) => event.type === 'session/end-seed');
  assert.equal(markers.length, 1, 'the source boundary does not travel with the seed');
  assert.equal((markers[0] as { seq?: number }).seq, created.inheritedEventCount);
  assert.equal((markers[0].data as { inherited?: boolean }).inherited, true);
  assert.match(JSON.stringify(created.seed), /NATIVE-HISTORY/);
  const bound = h.agents.get(sessionId).events.find(event => event.type === 'plugin:acp/session-bound');
  assert.equal(bound?.data.sourceSessionId, h.native.id);
  assert.ok(!h.archiveState.includes(h.native.id), 'source with history stays');
});

test('ACP→ACP records the immediate source and keeps only the new inherited boundary', async t => {
  const h = await setup(t); await h.host.catalog();
  const first = await h.select();
  await h.host.warmups.get(first.sessionId);
  const source = h.agents.get(first.sessionId).agent;
  source.session.snapshotEvents = () => [
    { type: 'session/end-seed', data: { inherited: true } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'ACP-HISTORY' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'plugin:acp/session-bound', data: { engine: 'copilot', sourceSessionId: h.native.id } },
    { type: 'plugin:acp/relay', data: { sourceSessionId: 'other' } },
    { type: 'execution/model-confirmed', data: { execution: 'acp', provider: 'acp:copilot', model: 'claude-live' } },
  ];
  const next = await h.host.selectModel(source, { provider: 'acp:agy', model: 'gemini-live' });
  const created = h.createdInputs.at(-1);
  assert.equal(created.meta.isSeeded, true);
  assert.equal(created.meta.parentSession, first.sessionId);
  assert.equal(created.inheritedEventCount, 3);
  const markers = created.seed.filter((event: FixtureEvent) => event.type === 'session/end-seed');
  assert.equal(markers.length, 1);
  assert.equal((markers[0] as { seq?: number }).seq, created.inheritedEventCount);
  assert.equal((markers[0].data as { inherited?: boolean }).inherited, true);
  const seedText = JSON.stringify(created.seed);
  assert.match(seedText, /ACP-HISTORY/);
  assert.doesNotMatch(seedText, /plugin:acp\//);
  const bound = h.agents.get(next.sessionId).events.find(event => event.type === 'plugin:acp/session-bound');
  assert.equal(bound?.data.sourceSessionId, first.sessionId);
  assert.ok(!h.archiveState.includes(first.sessionId), 'source ACP with history stays');
});

test('a failed engine-session creation archives its published target and keeps the source', async t => {
  const h = await setup(t, { attachFails: true }); await h.host.catalog();
  h.native.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'KEEP-SOURCE' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  await assert.rejects(() => h.select(), /订阅暂时不可用/);
  const targetId = h.createdInputs[0]?.sessionId;
  assert.ok(targetId);
  assert.ok(h.archiveState.includes(targetId), 'the failed replacement is archived');
  assert.ok(!h.archiveState.includes(h.native.id), 'the source stays visible');
  assert.equal(h.host.handles.size, 0);
  assert.equal(h.host.bindings.size, 0);
});

test('a native source this Host cannot enumerate is not archived on a switch to ACP', async t => {
  const h = await setup(t); await h.host.catalog();
  delete (h.native.session as { snapshotEvents?: unknown }).snapshotEvents;
  const { sessionId } = await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live' });
  const created = h.createdInputs.at(-1);
  assert.equal(created.meta.isSeeded, false);
  assert.equal(created.meta.parentSession, undefined);
  assert.equal(created.inheritedEventCount, 0);
  assert.deepEqual(created.seed, []);
  assert.ok(!h.archiveState.includes(h.native.id), 'an unenumerable source cannot be proven empty');
  const bound = h.agents.get(sessionId).events.find(event => event.type === 'plugin:acp/session-bound');
  assert.equal(bound?.data.sourceSessionId, h.native.id);
});

test('a deferred switch to ACP materializes one seeded target with its source record', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  h.native.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'DEFER-HISTORY' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live', defer: true });
  assert.equal(h.createdInputs.length, 0);
  const handoff = await h.host.handoffPrompt(h.native as HostAgentDouble, { content: [{ type: 'text', text: 'hi' }] });
  assert.ok(handoff);
  const created = h.createdInputs.at(-1);
  assert.equal(created.meta.isSeeded, true);
  assert.equal(created.meta.parentSession, h.native.id);
  assert.equal(created.inheritedEventCount, 3);
  const markers = created.seed.filter((event: FixtureEvent) => event.type === 'session/end-seed');
  assert.equal(markers.length, 1);
  assert.equal((markers[0] as { seq?: number }).seq, created.inheritedEventCount);
  assert.equal((markers[0].data as { inherited?: boolean }).inherited, true);
  const bound = h.agents.get(handoff.sessionId).events.find(event => event.type === 'plugin:acp/session-bound');
  assert.equal(bound?.data.sourceSessionId, h.native.id);
  assert.ok(!h.archiveState.includes(h.native.id), 'a nonblank source stays');
});

test('a deferred switch to native creates an unseeded target with a relay record', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  const first = await h.select();
  const source = h.agents.get(first.sessionId).agent;
  source.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'ACP-HISTORY' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  await h.host.selectModel(source, { ...nativeModel, defer: true });
  assert.equal(h.nativeCreates.length, 0);
  const handoff = await h.host.handoffPrompt(source, { content: [{ type: 'text', text: 'back' }] });
  assert.ok(handoff);
  assert.notEqual(handoff.sessionId, first.sessionId);
  assert.deepEqual(h.nativeCreates.map(request => request.sessionId), [handoff.sessionId]);
  assert.deepEqual(h.agents.get(handoff.sessionId).events, [{ type: 'plugin:acp/relay', data: { sourceSessionId: first.sessionId } }]);
  assert.equal(h.agents.get(handoff.sessionId).injected.length, 1);
  assert.ok(!h.archiveState.includes(first.sessionId), 'the source ACP Session with history stays');
  assert.ok(!h.archiveState.includes(handoff.sessionId));
});

test('a blank ACP Session continued into native keeps its relay record and no seed marker', async t => {
  const h = await setup(t); await h.host.catalog();
  const first = await h.select();
  await h.unarchive(h.native.id);
  const source = h.agents.get(first.sessionId).agent;
  source.session.snapshotEvents = () => [
    { type: 'plugin:acp/session-bound', data: { engine: 'copilot', sourceSessionId: h.native.id } },
  ];
  const { sessionId: targetId, selected } = await h.host.selectModel(source, nativeModel);
  assert.deepEqual(selected, nativeModel);
  assert.notEqual(targetId, first.sessionId);
  assert.deepEqual(h.agents.get(targetId).events, [{ type: 'plugin:acp/relay', data: { sourceSessionId: first.sessionId } }]);
  assert.ok(h.archiveState.includes(first.sessionId), 'the empty ACP source is archived');
  assert.ok(!h.archiveState.includes(targetId));
});

test('switching back to the engine a Session already runs retires a pending cross-engine choice', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  const first = await h.select();
  const source = h.agents.get(first.sessionId).agent;
  const events = h.agents.get(first.sessionId).events;
  await h.host.selectModel(source, { ...nativeModel, defer: true });
  assert.equal(events.at(-1)?.type, 'model/selection');
  assert.equal(events.at(-1)?.data?.provider, nativeModel.provider);
  await h.host.selectModel(source, { provider: 'acp:copilot', model: 'claude-next' });
  assert.equal(events.at(-1)?.type, 'execution/model-confirmed');
  assert.equal(events.filter(event => event.type === 'model/selection').at(-1)?.data?.provider, 'acp:copilot');
  await h.host.warmups.get(first.sessionId);
  const handoff = await h.host.handoffPrompt(source, { content: [{ type: 'text', text: 'stay here' }] });
  assert.equal(handoff, undefined);
  assert.equal(h.nativeCreates.length, 0);
  assert.equal(h.createdInputs.length, 1);
});

test('two concurrent prompts on a deferred source share one replacement Session', async t => {
  const h = await setup(t, { handoff: true }); await h.host.catalog();
  h.native.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'WAIT' }], source: { kind: 'user' } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  await h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live', defer: true });
  const [first, second] = await Promise.all([
    h.host.handoffPrompt(h.native as HostAgentDouble, { content: [{ type: 'text', text: 'one' }] }),
    h.host.handoffPrompt(h.native as HostAgentDouble, { content: [{ type: 'text', text: 'two' }] }),
  ]);
  assert.ok(first && second);
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.agent, second.agent);
  assert.equal(h.createdInputs.length, 1);
  const records = h.agents.get(first.sessionId).events.filter(event => event.type === 'plugin:acp/session-bound');
  assert.equal(records.length, 1);
});

test('restoring bindings after a restart opens no Session and rewrites no relay record', async t => {
  const h = await setup(t); await h.host.catalog();
  const first = await h.select();
  const eventsBefore = [...h.agents.get(first.sessionId).events];
  const createdBefore = h.createdInputs.length;
  const archivedBefore = [...h.archiveState];
  h.host.bindings.clear();
  await h.host.restoreBindings();
  assert.ok(h.host.bindings.has(first.sessionId));
  assert.equal(h.createdInputs.length, createdBefore);
  assert.deepEqual(h.archiveState, archivedBefore);
  assert.deepEqual(h.agents.get(first.sessionId).events, eventsBefore);
});

test('a failed low-level Host creation archives any stored replacement', async t => {
  const h = await setup(t); await h.host.catalog();
  let attempted;
  t.mock.method(h.ctx.agents, 'create', async request => { attempted = request.sessionId; throw new Error('host create failed'); });
  await assert.rejects(() => h.host.selectModel(h.native as HostAgentDouble, { provider: 'acp:copilot', model: 'claude-live' }), /订阅暂时不可用/);
  assert.ok(attempted);
  assert.ok(h.archiveState.includes(attempted), 'a stored but unusable target is archived');
  assert.ok(!h.archiveState.includes(h.native.id));
});

test('a switch that cannot unarchive its blank source falls back to a native continuation', async t => {
  const h = await setup(t); await h.host.catalog();
  const first = await h.select();
  const registry = (h.ctx as unknown as { workspaceRegistry: { unarchiveSession: () => Promise<void> } }).workspaceRegistry;
  t.mock.method(registry, 'unarchiveSession', async () => { throw new Error('unarchive failed'); });
  const source = h.agents.get(first.sessionId).agent;
  source.session.snapshotEvents = () => [
    { type: 'plugin:acp/session-bound', data: { engine: 'copilot', sourceSessionId: h.native.id } },
  ];
  const { sessionId } = await h.host.selectModel(source, nativeModel);
  assert.notEqual(sessionId, h.native.id);
  assert.deepEqual(h.agents.get(sessionId).events, [{ type: 'plugin:acp/relay', data: { sourceSessionId: first.sessionId } }]);
  assert.ok(h.archiveState.includes(first.sessionId), 'the empty engine source is archived');
  assert.ok(h.archiveState.includes(h.native.id), 'the source that could not be restored stays archived');
});
