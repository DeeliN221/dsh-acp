import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAcpDriverProvider } from '../src/acp-driver.mjs';
import { UnifiedManager } from '../src/unified-manager.mjs';
import { mkdtemp, mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const deferred = () => Promise.withResolvers();
const message = text => ({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

// Explicit contract/barrier fixture, not a built DSH Session. It enforces event
// ordering and projection-before-return, so tests cannot hide inbox or turn races.
function harness({ bound = true, approval = async () => 'rejected', runtime: override } = {}) {
  const events = [], live = [], frames = [], listeners = new Set(), calls = [], approvals = [];
  let inbox = { 'next-turn': [], 'next-step': [] }, model = { pending: null, lastUsed: null }, openTurn = null, openStep = null;
  const binding = { id: 'plugin-session', dshSessionId: 'dsh-session', userId: 'alice', device: 'nas', engine: 'copilot', cwd: '/work', modelId: 'claude-real', displayName: 'Claude Real', state: 'idle' };
  const session = { get turnOpen() { return openTurn !== null; }, append(type, data, opts) {
    if (type === 'turn/start') { assert.equal(openTurn, null); openTurn = data.turn; }
    if (type === 'step/start') { assert.equal(openTurn, data.turn); assert.equal(openStep, null); openStep = data.step; }
    if (type === 'step/end') { assert.equal(openStep, data.step); openStep = null; }
    if (type === 'turn/end') { assert.equal(openStep, null); assert.equal(openTurn, data.turn); openTurn = null; }
    if (type === 'user/message') { assert.equal(data.role, 'user'); assert(openStep); assert.equal(opts.surfaceOp, 'append'); }
    if (type === 'assistant/message') { assert.equal(data.message.role, 'assistant'); assert(openStep); assert.equal(opts.surfaceOp, 'append'); }
    if (type === 'agent/inbox/spliced') inbox = { ...inbox, [data.target]: inbox[data.target].toSpliced(data.start, data.removedCount ?? 0, ...structuredClone(data.inserted)) };
    if (type === 'execution/model-confirmed') model = { pending: null, lastUsed: structuredClone(data) };
    const e = { type, data: structuredClone(data), seq: events.length, time: Date.now() }; events.push(e); return e;
  } };
  class Accumulator { constructor() { this.chunks = []; } push(value) { const copy = structuredClone(value); this.chunks.push({ type: 'chunk', ...copy }); return copy; } snapshot() { return structuredClone(this.chunks); } }
  class Assembler {
    constructor() { this.values = new Map(); }
    push(chunk) {
      if (chunk.type === 'block-start') this.values.set(chunk.index, { type: chunk.blockType, text: '' });
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') this.values.get(chunk.index).text += chunk.text;
      if (chunk.type === 'block-end') this.values.set(chunk.index, chunk.block);
    }
    blocks() { return [...this.values.values()]; }
    interruptedBlocks() { return this.blocks(); }
  }
  const ctx = { agents: { withInitiator: (_agent, fn) => fn() } };
  let scopeTarget;
  const runtime = override ?? { createScope: (ctx, target) => { scopeTarget = target; return { ctx }; }, agentEvents: (_ctx, agent) => ({ emit(name, payload) { live.push({ name, ...payload, agent }); if (name === 'agent/assistant-stream') frames.push(payload.frame); } }),
    AssistantStreamAccumulator: Accumulator, BlockAssembler: Assembler, createAssistantMessage: ({ content, source }) => ({ id: randomUUID(), role: 'assistant', content, source: { kind: 'model', ...source } }),
    appendPluginRecord(session, type, data) { return session.append(type, data).seq; } };
  let active = null, waitForTurnCalls = 0;
  const manager = {
    async prompt(request, text) { assert.equal(active, null, 'queued prompt raced prior manager finally'); calls.push({ request, text }); active = deferred(); return { turnId: 'acp-turn' }; },
    async waitForTurn() { waitForTurnCalls++; if (active) await active.promise; },
    async cancel(request) { calls.push({ cancel: request }); terminal({ stopReason: 'cancelled' }); },
    async snapshot() { return { acpSessionId: 'acp-session' }; },
    async approve(request) { calls.push({ approve: request }); },
  };
  function emit(type, data) { for (const listener of [...listeners]) listener({ id: binding.id, type, data }); }
  function terminal(data = { stopReason: 'end_turn' }) {
    emit('turn_finished', data); const previous = active; active = null; previous?.resolve();
  }
  const approvalService = { request: async input => { approvals.push(input); return approval(input); } };
  const provider = createAcpDriverProvider({ manager, approval: approvalService, lookupBinding: () => bound ? binding : undefined, subscribe: (_binding, listener) => { listeners.add(listener); return () => listeners.delete(listener); }, runtime });
  const driver = provider.create({ ctx, id: 'dsh-session', options: { execution: 'acp', provider: 'acp:copilot', model: 'claude-real' }, session,
    projections: { inbox: () => inbox, modelSelection: () => model }, lastTurn: 0 });
  return { driver, events, live, frames, calls, approvals, binding, emit, terminal, listeners, manager, session, scopeTarget, approvalService, get waitForTurnCalls() { return waitForTurnCalls; } };
}
async function checkpoint() { for (let i = 0; i < 12; i++) await Promise.resolve(); }

test('construction does no I/O and readonly archive never replays pending input', async () => {
  const h = harness({ bound: false }); assert.equal(h.driver.status, 'idle'); assert.equal(h.calls.length, 0); assert.equal(h.events.length, 0); assert.equal(h.listeners.size, 0);
  assert.throws(() => h.driver.followup(message('do not resend')), /readonly archive/);
  assert.throws(() => h.driver.steer(message('steer')), /support/); assert.throws(() => h.driver.inject(message('context')), /support/);
  await h.driver.whenIdle(); assert.equal(h.calls.length, 0);
});
test('one user message calls one ACP prompt and commits native stream and turn boundaries', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  const input = message('hello'); h.driver.followup(input); await checkpoint();
  assert.equal(h.driver.status, 'running'); assert.equal(h.calls.filter(c => c.text).length, 1);
  h.emit('session_update', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Think' } });
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } });
  h.terminal(); await h.driver.whenIdle();
  assert.equal(h.driver.status, 'idle'); assert.equal(h.calls.filter(c => c.text).length, 1); assert.equal(h.waitForTurnCalls, 1);
  assert.deepEqual(h.events.filter(e => !e.type.startsWith('agent/inbox') && e.type !== 'execution/model-confirmed').map(e => e.type), ['turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end']);
  const reply = h.events.find(e => e.type === 'assistant/message').data;
  assert.deepEqual(reply.message.content, [{ type: 'reasoning', text: 'Think' }, { type: 'text', text: 'Hello world' }]);
  assert.equal(reply.message.source.model, 'claude-real'); assert.equal(reply.message.source.provider, 'acp:copilot');
  assert.equal(h.driver.model.current().execution, 'acp'); assert(reply.stream.length > 0);
  assert.equal(h.frames[0].type, 'start'); assert.equal(h.frames.at(-1).type, 'end'); assert.equal(h.frames.at(-1).outcome.eventType, 'assistant/message');
  assert(!h.events.some(e => e.type.startsWith('request/'))); assert.equal(h.listeners.size, 0);
});
test('durable queue supports replace/remove and each pending item owns one turn', async () => {
  const h = harness(), one = message('one'), two = message('two'), three = message('three'), changed = message('changed');
  h.driver.send(two, 'next-turn', false); h.driver.send(three, 'next-turn', false);
  assert(h.driver.inbox.replace(two.id, changed)); assert(h.driver.inbox.remove(three.id)); assert(!h.driver.inbox.remove('missing'));
  assert.throws(() => h.driver.inbox.append('next-turn', changed), /already pending/);
  h.driver.followup(one); await checkpoint(); assert.equal(h.calls[0].text, 'changed');
  h.terminal(); await checkpoint(); assert.equal(h.calls[1].text, 'one');
  h.terminal(); await h.driver.whenIdle(); assert.equal(h.events.filter(e => e.type === 'turn/end').length, 2);
});
test('maintenance barrier parks queued work until publication and whenIdle follows released work', async () => {
  const h = harness(), gate = deferred();
  const maintenance = h.driver.runMaintenance(async () => gate.promise);
  h.driver.followup(message('parked')); assert.equal(h.calls.length, 0); assert.equal(h.driver.status, 'idle');
  let idle = false; const observed = h.driver.whenIdle().then(() => { idle = true; });
  gate.resolve('ready'); assert.equal(await maintenance, 'ready'); await checkpoint(); assert.equal(h.calls[0].text, 'parked'); assert.equal(idle, false);
  h.terminal(); await observed; assert.equal(idle, true);
});
test('cancel aborts approval, calls manager cancel, waits settlement and preserves visible prefix', async () => {
  const ask = deferred(); const h = harness({ approval: input => { input.signal.addEventListener('abort', () => ask.resolve('cancelled'), { once: true }); return ask.promise; } });
  h.driver.followup(message('cancel me')); await checkpoint();
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'prefix' } });
  h.emit('permission_requested', { requestId: 'r', turnId: 't', expiresAt: Date.now() + 5000, toolCall: { title: 'write', rawInput: { path: '/work/a' } }, options: [{ kind: 'allow_once', optionId: 'yes' }] });
  await checkpoint(); h.driver.cancel({ kind: 'user' }); await h.driver.whenIdle();
  assert(h.calls.some(c => c.cancel)); assert(h.approvals[0].signal.aborted); assert(!h.calls.some(c => c.approve));
  const reply = h.events.find(e => e.type === 'assistant/message').data; assert.equal(reply.interrupted, true); assert.equal(reply.message.content[0].text, 'prefix');
  assert.equal(h.events.at(-1).data.reason.kind, 'aborted'); assert.equal(h.listeners.size, 0);
});
test('approval uses the Host-injected service with the scoped ACP agent and an open DSH turn', async () => {
  let h, request;
  h = harness({ approval: async input => {
    request = input;
    assert.equal(input.agent, h.driver);
    assert.equal(input.agent, h.scopeTarget);
    assert.equal(input.agent.session, h.session);
    assert.equal(input.agent.session.turnOpen, true);
    assert.equal(h.driver.ctx.approval, undefined, 'the driver scope does not provide the Host approval service');
    return 'rejected';
  } });
  h.driver.followup(message('permission contract')); await checkpoint();
  h.emit('permission_requested', { requestId: 'request-contract', turnId: 'turn-contract', expiresAt: Date.now() + 5000,
    toolCall: { title: 'Create', rawInput: { path: '/work/a' } }, options: [{ kind: 'reject_once', optionId: 'no' }] });
  await checkpoint();
  assert(request, 'native approval service should receive the permission');
  assert.equal(h.calls.find(c => c.approve)?.approve.optionId, 'no');
  h.terminal(); await h.driver.whenIdle();
});
test('approval service failure cancels the ACP prompt instead of waiting for permission expiry', async () => {
  const h = harness({ approval: async () => { throw new Error('approval scope unavailable'); } });
  h.driver.followup(message('permission failure')); await checkpoint();
  h.emit('permission_requested', { requestId: 'request-failure', turnId: 'turn-failure', expiresAt: Date.now() + 5000,
    toolCall: { title: 'Create', rawInput: { path: '/work/a' } }, options: [{ kind: 'allow_once', optionId: 'yes' }] });
  await h.driver.whenIdle();
  assert(h.calls.some(c => c.cancel), 'failed approval must cancel the pending ACP request');
  assert(!h.calls.some(c => c.approve), 'failed approval must never approve a tool call');
  assert.equal(h.events.at(-1).data.reason.error.message, 'approval scope unavailable');
});

test('approval maps only allow_once/reject_once and binds real ACP session request and turn', async () => {
  const h = harness({ approval: async () => 'allowed-once' }); h.driver.followup(message('permission')); await checkpoint();
  h.emit('permission_requested', { requestId: 'request-real', turnId: 'turn-real', expiresAt: Date.now() + 5000, toolCall: { title: 'Create', rawInput: { x: 1 } }, options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'allow_always', optionId: 'forever' }] });
  await checkpoint(); const approved = h.calls.find(c => c.approve).approve;
  assert.equal(approved.optionId, 'once'); assert.equal(approved.requestId, 'request-real'); assert.equal(approved.turnId, 'turn-real'); assert.equal(approved.acpSessionId, 'acp-session'); assert.equal(approved.userId, 'alice');
  assert.equal(h.approvals[0].toolName, 'ACP: Create'); h.terminal(); await h.driver.whenIdle();
});
test('expired resolved permission is never approved later; tool updates are durable opaque records', async () => {
  const ask = deferred(); const h = harness({ approval: () => ask.promise }); h.driver.followup(message('tool')); await checkpoint();
  h.emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'call', title: 'Write', rawInput: { path: '/work/a' } });
  h.emit('permission_requested', { requestId: 'r', turnId: 't', expiresAt: Date.now() + 5000, toolCall: {}, options: [{ kind: 'allow_once', optionId: 'once' }] });
  h.emit('permission_resolved', { requestId: 'r' }); ask.resolve('allowed-once'); await checkpoint();
  assert(!h.calls.some(c => c.approve)); assert.equal(h.events.find(e => e.type === 'plugin:acp/tool').data.update.toolCallId, 'call');
  h.terminal(); await h.driver.whenIdle();
});
test('model selection records only a Host-confirmed binding and never calls model RPC', () => {
  const h = harness(); assert.throws(() => h.driver.model.select({ provider: 'acp:copilot', model: 'fake' }), /Host-confirmed/);
  assert.throws(() => h.driver.model.select({ provider: 'copilot', model: 'claude-real' }), /Host-confirmed/);
  h.binding.modelId = 'claude-next'; h.binding.displayName = 'Claude Next';
  h.driver.model.select({ provider: 'acp:copilot', model: 'claude-next' });
  assert.equal(h.driver.model.current().model, 'claude-next'); assert.equal(h.events[0].type, 'execution/model-confirmed'); assert.equal(h.calls.length, 0);
});
test('real stdio manager drains two queued driver turns without racing manager idle', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acp-driver-stdio-'));
  const home = join(root, 'home'), cwd = join(root, 'cwd'); await mkdir(home); await mkdir(cwd);
  const subscribers = new Set();
  const manager = new UnifiedManager({ workspaceRoot: join(root, 'work'), stateDir: join(root, 'state'), homeForIdentity: () => home,
    engines: { copilot: { executable: process.execPath, args: [resolve('test/unified-mock-agent.mjs')] } },
    onEvent: event => { for (const listener of [...subscribers]) listener(event); } });
  t.after(() => manager.close());
  const actual = await manager.create({ userId: 'alice', device: 'nas', dshSessionId: 'dsh-session', engine: 'copilot', cwd });
  const h = harness();
  const provider = createAcpDriverProvider({ manager, approval: h.approvalService, lookupBinding: () => manager.bindings.get(actual.id), runtime: h.driver.runtime,
    subscribe: (_binding, listener) => { subscribers.add(listener); return () => subscribers.delete(listener); } });
  const driver = provider.create({ ctx: h.driver.ctx, id: 'dsh-session', session: h.session, options: { execution: 'acp' }, projections: h.driver.projections, lastTurn: 0 });
  driver.followup(message('environment')); driver.followup(message('environment')); await driver.whenIdle();
  const replies = h.events.filter(e => e.type === 'assistant/message'); assert.equal(replies.length, 2);
  assert.equal(JSON.parse(replies[0].data.message.content[0].text).home, await realpath(home));
  assert.equal(h.events.filter(e => e.type === 'turn/end').length, 2); assert.equal(subscribers.size, 0);
  assert.equal((await manager.snapshot({ userId: 'alice', device: 'nas', id: actual.id })).state, 'idle');
});

test('terminal errors commit failed attempt and close step/turn without repeating prompt', async () => {
  const h = harness(); h.driver.followup(message('fail')); await checkpoint();
  h.emit('turn_error', { message: 'authentication required' }); h.terminal(); await h.driver.whenIdle();
  assert.equal(h.calls.filter(c => c.text).length, 1); assert(h.events.some(e => e.type === 'assistant/attempt'));
  assert.equal(h.events.at(-1).type, 'turn/end'); assert.equal(h.events.at(-1).data.reason.kind, 'error'); assert.equal(h.listeners.size, 0);
});
