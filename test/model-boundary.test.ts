// The engine-model boundary: an ACP model cannot run in the Session that picks
// it, so a selection either opens a replacement Session the caller adopts or it
// fails with a declared, actionable code. Real Host facade + real stdio
// manager/driver against the synthetic ACP fixture; only the Cordis shell is a
// fixture (same shape as test/mainchat-host.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {mkdtemp,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
registerHooks({resolve(specifier,context,next){
 if(['@deepseek-ai/cordis','@deepseek-ai/dsh-session','@deepseek-ai/dsh-agent','@deepseek-ai/dsh-scope','@deepseek-ai/dsh-llm'].includes(specifier))return {url:new URL('./mainchat-core-stub.ts',import.meta.url).href,shortCircuit:true};
 return next(specifier,context);
}});
const {MainChatAcp,AcpModelMetadata,AcpSelectionCode,isAcpSelectionFailure}=await import('../src/mainchat-host.ts');
const {Service}=await import('./mainchat-core-stub.ts');

type HostContext=ConstructorParameters<typeof MainChatAcp>[0];
type HostAgentDouble=Parameters<InstanceType<typeof MainChatAcp>['selectModel']>[0];
interface FixtureEvent{type:string;data:unknown}
interface FixtureSession{header:{cwd?:string};events:FixtureEvent[];append(type:string,data:unknown):FixtureEvent;appendPluginRecord?(type:string,data:unknown):unknown}

const nativeModel={provider:'native-official',model:'deepseek-v4-pro'};

/** One Host shell around the real Host facade; only what this plugin calls. */
async function setup(t,{missing=false,attachFails=false,denyModels=[],cwd=true}={}){
 const root=await mkdtemp(join(tmpdir(),'acp-model-boundary-')),home=join(root,'home'),dir=join(root,'cwd');
 await mkdir(home);await mkdir(dir);
 const callbacks=new Map(),effects=[],agents=new Map(),createdInputs=[],archivedIds=[],archiveState=[],events=[];
 const workspace={id:'workspace-1',sessionIds:['native'],async attachSession(id){if(attachFails)throw Error('attach failed');this.sessionIds.push(id);}};
 const nativeSessions=new Set();
 let provider;
 const record=(session:FixtureSession,type:string,data:unknown)=>{const event={type,data,seq:session.events.length+1,time:Date.now()};session.events.push(event);events.push(event);return event;};
 const ctx={get(){return undefined;},logger:{error(){}},effect(fn){effects.push(fn());return()=>{};},on(name,fn){callbacks.set(name,fn);return()=>callbacks.delete(name);},emit(){},
  sessionProjections:{async register(){return {stateOf:()=>({approval:null,sandbox:null})};}},
  llm:{register(){return()=>{};},async isModelInCatalog(p:string,m:string){return p===nativeModel.provider&&m===nativeModel.model;},async resolveCallConfig(request:unknown){return request;}},
  workspaceRegistry:{list:()=>[workspace],archivedSessionIds:archiveState,
   async archiveSession(id:string){archivedIds.push(id);if(!archiveState.includes(id))archiveState.push(id);await callbacks.get('workspace/session-archived')?.({sessionId:id});},
   async unarchiveSession(id:string){const at=archiveState.indexOf(id);if(at>=0)archiveState.splice(at,1);}},
  agents:{executionOf:session=>nativeSessions.has(session)?undefined:'acp',get:id=>agents.get(id)?.agent,registerDriver(_name,p){provider=p;return()=>{};},
   async create(input){
    createdInputs.push(input);
    const inboxState={'next-turn':[],'next-step':[]};
    const session:FixtureSession={header:input.meta,events:[],append(type,data){return record(this as FixtureSession,type,data);},appendPluginRecord(type,data){return record(this as FixtureSession,type,data);}};
    const driver=provider.create({ctx,runtime:{createScope:()=>({ctx,dispose:async()=>{}}),agentEvents:()=>({emit(){}})},id:input.sessionId,options:input.agentOptions,session,projections:{inbox:()=>inboxState,modelSelection:()=>({})},lastTurn:0});
    let disposal;
    const handle={agent:driver,events:session.events,dispose(){return disposal??=(async()=>{driver.cancel({kind:'disposed'});await driver.whenIdle();await driver.scope.dispose();agents.delete(input.sessionId);})();}};
    agents.set(input.sessionId,handle);await input.setup?.(ctx,driver);return handle;}}};
 const fixture=resolve('test/unified-mock-agent.ts');
 const engine=(agy:boolean)=>({home,executable:missing?join(root,'missing'):process.execPath,args:[fixture,...(agy?['--agy']:[])]});
 const engines:Record<string,Record<string,unknown>>={agy:engine(true),copilot:engine(false)};
 if(denyModels.length)engines.copilot={...engines.copilot,models:{deny:denyModels}};
 const host=new MainChatAcp(ctx as unknown as HostContext,{ownerIdentity:{userId:'alice',device:'home'},homeForIdentity:()=>home,workspaceRoot:join(root,'work'),stateDir:join(root,'state'),publishFlushMs:0,catalogTtlMs:0,closeDiscoveryAfterRead:true,engines:engines as never});
 await host[Service.init]();
 t.after(async()=>{for(const dispose of effects.reverse())await dispose?.();await host.manager.close();});
 const nativeSession:FixtureSession={header:{cwd:cwd?dir:undefined},events:[],append(type,data){return record(nativeSession,type,data);},appendPluginRecord(type,data){return record(nativeSession,type,data);}};
 nativeSessions.add(nativeSession);
 const native={id:'native',status:'idle',session:nativeSession} as unknown as HostAgentDouble;
 return {host,native,nativeSession,agents,createdInputs,archivedIds,events,dir};
}

/** The declaration a client can branch on: the structural Remote marker plus its code. */
function failureOf(error:unknown){
 assert.ok(isAcpSelectionFailure(error),`expected a declared selection failure, got ${String((error as Error)?.message ?? error)}`);
 const failure=error as Error&{code:string;details:Record<string,unknown>;isDSHRemoteError:boolean};
 assert.equal(failure.isDSHRemoteError,true);
 assert.equal(failure.name,'RemoteError');
 assert.equal(typeof failure.code,'string');
 return failure;
}

test('an ordinary Session selecting an engine model opens the replacement Session the browser adopts',async t=>{
 const h=await setup(t);
 // A catalog read is what teaches the Host the engine's display name.
 await h.host.catalog();
 const result=await h.host.selectModel(h.native,{provider:'acp:copilot',model:'claude-live'});
 // The caller adopts the replacement: the selection names the engine, and the
 // new Session id is what the browser opens.
 assert.deepEqual({...result.selected as object},{execution:'acp',provider:'acp:copilot',model:'claude-live',displayName:'Claude Live'});
 assert.match(String(result.sessionId),/^session-/);
 assert.notEqual(result.sessionId,h.native.id);
 assert.equal(h.createdInputs.length,1);
 assert.equal(h.createdInputs[0].agentOptions.execution,'acp');
 // The source Session keeps its own model: nothing writes an engine route into
 // the conversation that cannot execute it.
 assert.equal(h.nativeSession.events.some(event=>event.type==='execution/model-confirmed'),false);
});

test('a Session without a working directory refuses the engine model with a declared code',async t=>{
 const h=await setup(t,{cwd:false});
 const failure=failureOf(await h.host.selectModel(h.native,{provider:'acp:copilot',model:'claude-live'}).then(()=>null,error=>error));
 assert.equal(failure.code,AcpSelectionCode.requiresEngineSession);
 // Actionable on its own: says which model, why, and what to do next.
 assert.match(failure.message,/GitHub Copilot/);
 assert.match(failure.message,/工作目录/);
 assert.match(failure.message,/本机模型|换一个/);
 assert.equal(h.createdInputs.length,0);
});

test('a model hidden by the deployment visibility policy is refused as unavailable',async t=>{
 const h=await setup(t,{denyModels:['claude-live']});
 const failure=failureOf(await h.host.selectModel(h.native,{provider:'acp:copilot',model:'claude-live'}).then(()=>null,error=>error));
 assert.equal(failure.code,AcpSelectionCode.modelUnavailable);
 assert.match(failure.message,/可见性策略|登录/);
 assert.equal(h.createdInputs.length,0);
});

test('a replacement that never becomes usable keeps the source model and names the stage',async t=>{
 const h=await setup(t,{attachFails:true});
 const failure=failureOf(await h.host.selectModel(h.native,{provider:'acp:copilot',model:'claude-live'}).then(()=>null,error=>error));
 assert.equal(failure.code,AcpSelectionCode.engineUnavailable);
 assert.match(failure.message,/建立引擎会话/);
 assert.match(failure.message,/attach-workspace/);
 assert.match(failure.message,/当前对话保持原模型/);
 assert.equal(h.nativeSession.events.some(event=>event.type==='execution/model-confirmed'),false);
 assert.equal(h.host.bindings.size,0);
});

test('a running turn refuses the switch with the busy code and no engine spawn',async t=>{
 const h=await setup(t);
 (h.native as unknown as {status:string}).status='running';
 const failure=failureOf(await h.host.selectModel(h.native,{provider:'acp:copilot',model:'claude-live'}).then(()=>null,error=>error));
 assert.equal(failure.code,AcpSelectionCode.busy);
 assert.match(failure.message,/结束|停止/);
 assert.equal(h.createdInputs.length,0);
});

test('engine models carry an engine tag and never enter the native provider catalog',async t=>{
 const h=await setup(t);
 const catalog=await h.host.catalog();
 assert.ok(catalog.groups.length>=1);
 for(const group of catalog.groups){
  assert.match(group.id,/^acp:/);
  for(const model of group.models){
   // The shared selector lists these rows beside native ones; the tag and the
   // description are what keep a mis-selection visible before the failure.
   assert.deepEqual(model.badge,{text:{en:'ACP engine',zh:'ACP 引擎'},tone:'info'});
   assert.match(model.description,/新建会话/);
  }
 }
 // An engine route is execution metadata only: the provider advertises no
 // models, so no ordinary Session can inherit one from the native catalog and
 // the deployment default is untouched.
 const metadata=new AcpModelMetadata(new Map(),new Map());
 assert.deepEqual(await metadata.listModels(),[]);
 const resolved=await metadata.resolveModel('acp:copilot','claude-live');
 assert.equal(resolved.id,'claude-live');
 const stream=metadata.stream();
 await assert.rejects(async()=>{for await(const chunk of stream)void chunk;},/订阅模型通过外部 CLI 执行/);
});

test('a declared failure survives as a plain-error shape the Host core rethrows',async t=>{
 const h=await setup(t,{cwd:false});
 const error=await h.host.selectModel(h.native,{provider:'acp:copilot',model:'claude-live'}).then(()=>null,error=>error);
 const failure=failureOf(error);
 assert.ok(failure instanceof Error);
 // Cross-realm marking only: the core identifies the failure by the marker and
 // code, never by instanceof, so the code reaches the browser as `code: message`.
 assert.equal(Object.getPrototypeOf(failure),Error.prototype);
 assert.deepEqual(Object.keys(failure.details).includes('provider'),true);
 assert.equal(JSON.parse(JSON.stringify(failure.details)).provider,'acp:copilot');
});
