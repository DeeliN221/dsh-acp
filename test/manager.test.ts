import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {CopilotManager,subscriptionEnvironment} from '../src/manager.ts';
const fixture=resolve('test/mock-agent.ts');
async function setup(t,extra={}) {const dir=await mkdtemp(join(tmpdir(),'dsh-acp-test-'));const m=new CopilotManager({workspaceRoot:join(dir,'work'),stateDir:join(dir,'state'),executable:process.execPath,args:[fixture],...extra});await m.ready;t.after(()=>m.close());return m;}
/** A second manager over the same state directory, as a Host restart would build it. */
async function reopen(t,m,args=[fixture]){const restored=new CopilotManager({workspaceRoot:m.workspaceRoot,stateDir:m.stateDir,executable:process.execPath,args});await restored.ready;t.after(()=>restored.close());return restored;}
async function until(fn){for(let i=0;i<200;i++){const r=fn();if(r)return r;await new Promise(r=>setTimeout(r,10));}throw new Error('condition timeout');}
const approval=(s,p,optionId)=>({id:s.id,acpSessionId:s.acpSessionId,requestId:p.requestId,turnId:p.turnId,optionId});
test('stdio initialize/new, streamed events, same active session and persisted archive',async t=>{const m=await setup(t);const s=await m.create();assert.equal(s.state,'idle');await m.prompt(s.id,'hello');await m.get(s.id).work;const events=m.snapshot(s.id).events;assert.equal(events.filter(e=>e.type==='session_update').length,2);assert.equal(m.snapshot(s.id).acpSessionId,s.acpSessionId);await m.close();const restored=await reopen(t,m);assert.equal(restored.snapshot(s.id).state,'suspended');assert.equal(restored.snapshot(s.id).acpSessionId,s.acpSessionId);});
test('a recovered session reopens instead of turning read-only',async t=>{const m=await setup(t);const s=await m.create();await m.prompt(s.id,'hello');await m.get(s.id).work;await m.close();const restored=await reopen(t,m);
 const receipt=await restored.prompt(s.id,'continue after restart',{continuation:'HISTORY MARKER'});
 await restored.get(s.id).work;
 // The fixture declares loadSession:false, so the engine side is rebuilt and the caller's preamble seeds it.
 assert.equal(receipt.resumed,'new');assert.notEqual(receipt.acpSessionId,s.acpSessionId);
 assert.equal(restored.snapshot(s.id).state,'idle');
 assert.deepEqual(restored.snapshot(s.id).events.filter(e=>['session_resumed','history_injected'].includes(e.type)).map(e=>e.type),['session_resumed','history_injected']);});
test('an engine that declares loadSession reuses the same upstream session id',async t=>{const m=await setup(t,{args:[fixture,'--load-session']});const s=await m.create();await m.prompt(s.id,'hello');await m.get(s.id).work;await m.close();
 const restored=await reopen(t,m,[fixture,'--load-session']);
 const receipt=await restored.prompt(s.id,'continue after restart',{continuation:'HISTORY MARKER'});await restored.get(s.id).work;
 assert.equal(receipt.resumed,'load');assert.equal(receipt.acpSessionId,s.acpSessionId);
 assert.deepEqual(restored.snapshot(s.id).events.filter(e=>e.type==='session_resumed').map(e=>e.data),[{via:'load',sessionId:s.acpSessionId}]);
 // The engine kept its own context: a load must never re-inject a handoff preamble.
 assert.ok(!restored.snapshot(s.id).events.some(e=>e.type==='history_injected'));});
test('permission reject has no file; allow once writes file; no always permissions',async t=>{const m=await setup(t),s=await m.create();await m.prompt(s.id,'permission');let p=await until(()=>m.snapshot(s.id).pending[0]);assert.equal(p.options.length,2);assert.throws(()=>m.approve(approval(s,p,'forever')));m.approve(approval(s,p,'no'));await m.get(s.id).work;await assert.rejects(access(join(s.cwd,'allowed.txt')));await m.prompt(s.id,'permission');p=await until(()=>m.snapshot(s.id).pending[0]);m.approve(approval(s,p,'yes'));await m.get(s.id).work;assert.equal(await readFile(join(s.cwd,'allowed.txt'),'utf8'),'approved through ACP');assert.throws(()=>m.approve(approval(s,p,'yes')));});
test('cross session/turn requests cannot approve; cancel invalidates pending permission',async t=>{const m=await setup(t),s=await m.create(),other=await m.create();await m.prompt(s.id,'permission');const p=await until(()=>m.snapshot(s.id).pending[0]);assert.throws(()=>m.approve({...approval(s,p,'yes'),id:other.id}));assert.throws(()=>m.approve({...approval(s,p,'yes'),turnId:'wrong'}));await m.cancel(s.id);await m.get(s.id).work;assert.throws(()=>m.approve(approval(s,p,'yes')));await assert.rejects(access(join(s.cwd,'allowed.txt')));});
test('expired approval fails closed',async t=>{const m=await setup(t,{permissionTtlMs:40}),s=await m.create();await m.prompt(s.id,'permission');const p=await until(()=>m.snapshot(s.id).pending[0]);await m.get(s.id).work;assert.throws(()=>m.approve(approval(s,p,'yes')));assert(m.snapshot(s.id).events.some(e=>e.type==='permission_resolved'&&e.data.reason==='expired'));await assert.rejects(access(join(s.cwd,'allowed.txt')));});
test('cancel active task returns same session to idle',async t=>{const m=await setup(t),s=await m.create();await m.prompt(s.id,'wait');await new Promise(r=>setTimeout(r,30));await m.cancel(s.id);await m.get(s.id).work;assert.equal(m.snapshot(s.id).state,'idle');await m.prompt(s.id,'hello');await m.get(s.id).work;});
test('process exit invalidates pending and the next prompt reopens the session',async t=>{const m=await setup(t),s=await m.create();await m.prompt(s.id,'permission');const p=await until(()=>m.snapshot(s.id).pending[0]);m.get(s.id).process.kill('SIGTERM');await until(()=>m.snapshot(s.id).state==='disconnected');assert.equal(m.snapshot(s.id).pending.length,0);assert.throws(()=>m.approve(approval(s,p,'yes')));
 const receipt=await m.prompt(s.id,'hello again');await m.get(s.id).work;
 assert.equal(receipt.resumed,'new');assert.equal(m.snapshot(s.id).state,'idle');});
test('missing executable reports failure without hanging',async t=>{const m=await setup(t,{executable:'/nonexistent/dsh-acp'});await assert.rejects(m.create());});
test('parallel create respects hard session limit',async t=>{const m=await setup(t,{maxSessions:1});const results=await Promise.allSettled([m.create(),m.create(),m.create()]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(m.starting,0);});
test('second cancellation still enforces grace timeout',async t=>{const m=await setup(t,{cancelGraceMs:80}),s=await m.create();await m.prompt(s.id,'wait');await new Promise(r=>setTimeout(r,30));await m.cancel(s.id);await m.get(s.id).work;await m.prompt(s.id,'ignore-cancel');await new Promise(r=>setTimeout(r,30));await m.cancel(s.id);await until(()=>m.snapshot(s.id).state==='disconnected');assert.equal(m.snapshot(s.id).pending.length,0);});
test('manager close during startup cannot leave active process',async t=>{const m=await setup(t);const creating=m.create();await m.close();await assert.rejects(creating);assert.equal(m.starting,0);assert([...m.sessions.values()].every(s=>!s.process||s.dead));});
test('model snapshot and archived display follow actual config option updates',async t=>{const m=await setup(t),s=await m.create();await m.prompt(s.id,'model-update');await m.get(s.id).work;assert.equal(m.snapshot(s.id).models.currentModelId,'mock-current-model');await m.close();const archive=new CopilotManager({workspaceRoot:m.workspaceRoot,stateDir:m.stateDir});await archive.ready;t.after(()=>archive.close());assert.equal(archive.snapshot(s.id).models.currentModelId,'mock-current-model');});
test('session notifications received before session new response retain matching ID only',async t=>{const m=await setup(t,{args:[fixture,'--early-update']}),s=await m.create();const updates=s.events.filter(e=>e.type==='session_update');assert.equal(updates.length,1);assert.equal(updates[0].data.availableCommands[0].name,'usage');});
test('DSH tokens and BYOK env are not passed into official CLI',()=>{const env=subscriptionEnvironment({PATH:'/bin',HOME:'/safe',GITHUB_TOKEN:'secret',GH_TOKEN:'secret',COPILOT_GITHUB_TOKEN:'secret',COPILOT_PROVIDER_API_KEY:'secret',COPILOT_PROVIDERS_CONFIG:'secret',OPENAI_API_KEY:'secret'});assert.deepEqual(env,{PATH:'/bin',HOME:'/safe'});});
test('a rebuilt engine session re-applies the confirmed model and reasoning tier',async t=>{const m=await setup(t);const s=await m.create();await m.prompt(s.id,'hello');await m.get(s.id).work;await m.close();
 const restored=await reopen(t,m);
 const receipt=await restored.prompt(s.id,'continue',{modelId:'mock-preferred',reasoningEffort:'high'});await restored.get(s.id).work;
 assert.equal(receipt.resumed,'new');
 const events=restored.snapshot(s.id).events;
 const model=events.filter(e=>e.type==='resume_selection'&&e.data.modelId).at(-1);
 const tier=events.filter(e=>e.type==='resume_selection'&&e.data.reasoningEffort).at(-1);
 assert.equal(model?.data.modelId,'mock-preferred');assert.equal(tier?.data.reasoningEffort,'high');
 assert.equal(restored.snapshot(s.id).models.currentModelId,'mock-preferred');});

test('createDeferred spawns no CLI until warmed and coalesces concurrent prompt with in-flight warmup',async t=>{
  const m=await setup(t);
  const s=await m.createDeferred({modelId:'mock-preferred'});
  assert.equal(s.state,'suspended');
  assert.equal(m.get(s.id).process,undefined);
  const warming=m.resume(s.id,{modelId:'mock-preferred'});
  const receipt=await m.prompt(s.id,'hello while warming',{modelId:'mock-preferred'});
  await warming;
  await m.get(s.id).work;
  assert.equal(m.snapshot(s.id).state,'idle');
  assert.equal(receipt.id,s.id);
});

test('idle reaper suspends unused blank and idle sessions while keeping them resumable',async t=>{
  const m=await setup(t,{blankSessionIdleMs:60,sessionIdleMs:120});
  const s=await m.create();
  assert.equal(s.state,'idle');
  await until(()=>m.snapshot(s.id).state==='suspended'&&!m.get(s.id).process);
  const receipt=await m.prompt(s.id,'wake up');
  await m.get(s.id).work;
  assert.equal(receipt.resumed,'new');
  assert.equal(m.snapshot(s.id).state,'idle');
  await until(()=>m.snapshot(s.id).state==='suspended'&&!m.get(s.id).process);
});

test('evictIdle LRU-suspends oldest idle session when maxSessions is reached, but rejects when all are running',async t=>{
  const m=await setup(t,{maxSessions:1,evictIdle:true});
  const first=await m.create();
  assert.equal(first.state,'idle');
  const second=await m.create();
  assert.equal(second.state,'idle');
  assert.equal(m.snapshot(first.id).state,'suspended');
  assert.equal(m.get(first.id).process,undefined);
  await m.prompt(second.id,'wait');
  await assert.rejects(m.create(),/Active session limit reached/);
  await m.cancel(second.id);
  await m.get(second.id).work;
});

test('process group termination reaps grandchild subprocesses on suspend and close',async t=>{
  if(process.platform==='win32')return;
  const dir=await mkdtemp(join(tmpdir(),'dsh-acp-pgroup-'));
  const pidFile=join(dir,'grandchild.pid');
  const wrapper=join(dir,'wrapper.mjs');
  const {writeFile}=await import('node:fs/promises');
  await writeFile(wrapper,`
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
    writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
    await import(${JSON.stringify(fixture)});
  `);
  const m=new CopilotManager({workspaceRoot:join(dir,'work'),stateDir:join(dir,'state'),executable:process.execPath,args:[wrapper],killGraceMs:150});
  await m.ready;t.after(()=>m.close());
  const s=await m.create();
  const gcPid=Number((await until(async()=>{try{return await readFile(pidFile,'utf8');}catch{return '';}})).trim());
  assert.ok(Number.isInteger(gcPid)&&gcPid>0,'grandchild pid recorded');
  assert.doesNotThrow(()=>process.kill(gcPid,0),'grandchild is alive before suspend');
  m.suspendSession(s.id,'test_reap');
  await until(()=>{try{process.kill(gcPid,0);return false;}catch{return true;}});
});

for (const restart of [false, true]) {
  test(`a prewarmed blank conversation consumes the preamble once (reopened: ${restart})`, async t => {
    const first = await setup(t, {args:[fixture,'--load-session']});
    const session = await first.createDeferred();
    await first.resume(session.id);
    if (restart) await first.close();
    const manager = restart ? await reopen(t, first, [fixture,'--load-session']) : first;
    await manager.prompt(session.id, 'first prompt', {continuation:'HISTORY MARKER'});
    await manager.get(session.id).work;
    await manager.prompt(session.id, 'second prompt', {continuation:'HISTORY MARKER'});
    await manager.get(session.id).work;
    assert.equal(manager.snapshot(session.id).events.filter(e => e.type === 'history_injected').length, 1);
  });
}
