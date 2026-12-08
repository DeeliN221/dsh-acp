
import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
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
interface FixtureSession{header:{cwd:string};snapshotEvents?():readonly FixtureEvent[]}
/** The Agent fields the Host reads before an ACP-backed Session exists. */
interface FixtureAgent{id:string;status:string;session:FixtureSession}
async function setup(t,{missing=false,auth=false,attachFails=false,noEffort=false,refuseXhigh=false,discoveryIdleMs=undefined,catalogTtlMs=undefined,closeDiscoveryAfterRead=undefined,evictIdle=undefined,blankSessionIdleMs=undefined,sessionIdleMs=undefined,publishFlushMs=0}={}){
 const root=await mkdtemp(join(tmpdir(),'acp-host-lifecycle-')),home=join(root,'home'),cwd=join(root,'cwd');await mkdir(home);await mkdir(cwd);
 const callbacks=new Map(),effects=[],agents=new Map(),createdInputs=[],archivedIds=[];let provider,refreshes=0;
 const workspace={sessionIds:['native'],async attachSession(id){if(attachFails)throw Error('attach failed');this.sessionIds.push(id);}};
 const ctx={get(){return undefined;},logger:{error(){}},effect(fn){effects.push(fn());},on(name,fn){callbacks.set(name,fn);return()=>callbacks.delete(name);},emit(name){if(name==='external-agents/catalog-updated'){refreshes++;if(refreshes<5)queueMicrotask(()=>host.catalog());}},
 sessionProjections:{async register(){return {stateOf:()=>({approval:null,sandbox:null})};}},llm:{register(){return ()=>{};}},workspaceRegistry:{list:()=>[workspace],archivedSessionIds:archivedIds},agents:{executionOf:()=> 'acp',get:id=>agents.get(id)?.agent,registerDriver(_name,p){provider=p;return()=>{};},async create(input){
  createdInputs.push(input);
  const inboxState={'next-turn':[],'next-step':[]};
  const session={header:input.meta,events:[],append(type,data){const event={type,data,seq:session.events.length+1,time:Date.now()};session.events.push(event);if(type==='agent/inbox/spliced')inboxState[data.target]=inboxState[data.target].toSpliced(data.start,data.removedCount??0,...structuredClone(data.inserted));return event;}};
  const driver=provider.create({ctx,runtime:{createScope:()=>({ctx,dispose:async()=>{}}),agentEvents:()=>({emit(){}})},id:input.sessionId,options:input.agentOptions,session,projections:{inbox:()=>inboxState,modelSelection:()=>({})},lastTurn:0});
  let disposal;const handle={agent:driver,events:session.events,dispose(){return disposal??=(async()=>{driver.cancel({kind:'disposed'});await driver.whenIdle();await driver.scope.dispose();agents.delete(input.sessionId);})();}};
  agents.set(input.sessionId,handle);await input.setup?.(ctx,driver);return handle;
 }}} as unknown as HostContext;
 const fixture=resolve('test/unified-mock-agent.ts');
 const engine=agy=>({home,executable:missing?join(root,'missing'):process.execPath,args:[fixture,...(agy?['--agy']:[]),...(auth?['--unauthenticated']:[]),...(noEffort?['--no-effort']:[]),...(refuseXhigh?['--refuse-xhigh']:[])]});
 const host=new MainChatAcp(ctx,{ownerIdentity:{userId:'alice',device:'work'},homeForIdentity:()=>home,workspaceRoot:join(root,'work'),stateDir:join(root,'state'),publishFlushMs,...(discoveryIdleMs===undefined?{}:{discoveryIdleMs}),...(catalogTtlMs===undefined?{}:{catalogTtlMs}),...(closeDiscoveryAfterRead===undefined?{}:{closeDiscoveryAfterRead}),...(evictIdle===undefined?{}:{evictIdle}),...(blankSessionIdleMs===undefined?{}:{blankSessionIdleMs}),...(sessionIdleMs===undefined?{}:{sessionIdleMs}),engines:{agy:engine(true),copilot:engine(false)}});
 await host[Service.init]();
 t.after(async()=>{for(const dispose of effects.reverse())await dispose?.();await host.manager.close();});
 const native:FixtureAgent={id:'native',status:'idle',session:{header:{cwd}}};
 // The workspace registry is authoritative for archival: record before the
 // archive event so binding release sees it, exactly like a real Host.
 const archive=async id=>{archivedIds.push(id);return callbacks.get('workspace/session-archived')({sessionId:id});};
 return {host,ctx,agents,native,cwd,createdInputs,callbacks,archive,get refreshes(){return refreshes},select:()=>host.selectModel(native as HostAgentDouble,{provider:'acp:copilot',model:'claude-live'})};
}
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
for(const scenario of ['auth','missing'])test(scenario+' catalog failure uses actionable subscription copy',async t=>{
 const h=await setup(t,{[scenario]:true}),catalog=await h.host.catalog();
 for(const failure of catalog.failures){assert.doesNotMatch(failure.message,/CLI|Host|ACP|ENOENT|spawn/);assert.match(failure.message,scenario==='auth'?/需要登录|待登录/:/订阅暂时不可用|连接暂时中断/);}
});

test('selecting a native model from a subscription Session continues in a new native Session with visible history only', async t => {
  const h = await setup(t); await h.host.catalog();
  const { sessionId } = await h.select();
  const agent = h.agents.get(sessionId).agent;
  // Engine-bound records must not travel; visible messages and tool rows must.
  agent.session.snapshotEvents = () => [
    { type: 'execution/bound', data: { execution: 'acp' } },
    { type: 'plugin:acp/session-bound', data: { engine: 'copilot' } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '继续' }] } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const create = h.ctx.agents.create;
  let created;
  h.ctx.agents.create = async input => { created = input; return create(input); };
  const result = await h.host.selectModel(agent, { provider: 'native-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' });
  assert.deepEqual(result.selected, { provider: 'native-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' });
  assert.notEqual(result.sessionId, sessionId);
  assert.equal(created.meta.parentSession, sessionId);
  assert.equal(created.meta.isSeeded, true);
  assert.equal(created.inheritedEventCount, 3, 'only engine-neutral turn events travel (turn, user, end)');
  assert.equal(created.agentOptions.execution, undefined, 'the new Session is native, not ACP');
  assert.equal(created.agentOptions.model, 'deepseek-v4-pro');
  assert.equal(created.agentOptions.reasoningEffort, 'max');
});

test('an oversized subscription history is bounded on a native continuation and leaves a digest', async t => {
  const h = await setup(t); await h.host.catalog();
  const { sessionId } = await h.select();
  const agent = h.agents.get(sessionId).agent;
  // A working conversation whose tool output alone dwarfs any context window.
  const events: { type: string; data: Record<string, unknown> }[] = [{ type: 'execution/bound', data: { execution: 'acp' } }];
  for (let turn = 1; turn <= 100; turn++) {
    events.push({ type: 'turn/start', data: { turn } });
    events.push({ type: 'user/message', data: { id: `u${turn}`, role: 'user', content: [{ type: 'text', text: `instruction ${turn}` }] } });
    events.push({ type: 'tool/result', data: { turn, step: 1, message: { role: 'tool', content: [{ type: 'text', text: `tool output ${turn} ` + 'z'.repeat(5000) }] } } });
    events.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  }
  agent.session.snapshotEvents = () => events;
  const create = h.ctx.agents.create;
  const injected = [];
  h.ctx.agents.create = async input => {
    const handle = await create(input);
    // The fixture creates an ACP driver for every handle; stand in for the
    // native Agent's own next-step context queue here.
    if (handle.agent) handle.agent.inject = message => { injected.push(message); };
    return handle;
  };
  await h.host.selectModel(agent, { provider: 'native-official', model: 'deepseek-v4-pro' });
  const created = h.createdInputs.at(-1);
  assert.equal(created.meta.isSeeded, true);
  const seeded = JSON.stringify(created.seed);
  assert.equal(created.inheritedEventCount, events.length - 1, 'every turn travels; only the engine-bound record is dropped');
  assert.ok(seeded.length < 300_000, `the inherited payload stays bounded, got ${seeded.length}`);
  assert.ok(seeded.length < JSON.stringify(events).length, 'the unbounded transcript does not travel');
  assert.match(seeded, /已按会话接力预算截断/, 'long tool output says it was capped');
  assert.match(seeded, /instruction 1"/, 'the oldest turn stays visible');
  assert.match(seeded, /instruction 100/, 'the newest turn travels');
  // The model still learns the goal, the bound and where to read the rest.
  assert.equal(injected.length, 1, 'one digest message is queued as model-facing context');
  const digest = injected[0].content[0].text;
  assert.match(digest, /^【会话续跑交接摘要】/);
  assert.match(digest, /会话最初指令：instruction 1/);
  assert.match(digest, /接力预算/);
  assert.match(digest, /完整原文（需要时按需读取）：/);
  const pointer = /完整原文（需要时按需读取）：(\/[^\n]+)/.exec(digest)[1];
  assert.match(await readFile(pointer, 'utf8'), /tool output 1 /, 'the export keeps the original conversation');
  // The bound is durable evidence, not a silent truncation.
  let diagnostics = [];
  for (let index = 0; index < 50 && !diagnostics.some(entry => entry.stage === 'continue-on-native'); index++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    diagnostics = (await readFile(join(h.host.config.stateDir, 'diagnostics.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  }
  const record = diagnostics.find(entry => entry.stage === 'continue-on-native');
  assert.ok(record, 'diagnostics.jsonl records the relay bound');
  assert.ok(record.sourceChars > record.keptChars);
  assert.ok(record.cappedResults > 0, 'capped tool output is counted in the record');
});

test('empty history or setup-only blank session creates a fresh non-seeded session without inherited banner', async t => {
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
  assert.ok(!acpEvents.some(e => e.type === 'session/end-seed'), 'no inherited divider marker on blank session');
  assert.deepEqual(
    acpEvents.filter(e => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(e.type)).map(e => e.type),
    ['permission/preset', 'sandbox/mode', 'approval/policy'],
    'blank session setup policies are replayed without seeding',
  );

  const agent = h.agents.get(first.sessionId).agent;
  agent.session.snapshotEvents = () => [
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ];
  const create = h.ctx.agents.create;
  let created;
  h.ctx.agents.create = async input => { created = input; return create(input); };
  await h.host.selectModel(agent, { provider: 'native-official', model: 'deepseek-v4-pro' });
  assert.equal(created.meta.parentSession, undefined);
  assert.equal(created.meta.isSeeded, false);
  assert.equal(created.inheritedEventCount, 0);
  assert.deepEqual(created.seed, []);
});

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

test('a foreign plugin-record copy cannot fail the cross-engine model switch', async t => {
  const h = await setup(t); await h.host.catalog();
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
