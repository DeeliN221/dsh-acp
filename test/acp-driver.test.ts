import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createAcpDriverProvider, isCredentialRenewalFailure, validatePromptContent } from '../src/acp-driver.ts';
import type {
  AcpAgentOptions, AcpApprovalRequest, AcpBinding, AcpDriverContext, AcpDriverDependencies, AcpDriverInput,
  AcpDriverRuntime, AcpManagerEvent, AcpManagerFacade, AcpPromptResult, AcpRuntimeFacilities, AcpScope,
} from '../src/acp-driver.ts';
import type * as Llm from '@deepseek-ai/dsh-llm';
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session';
import { registerHooks } from 'node:module';
import { UnifiedManager } from '../src/unified-manager.ts';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Resolvable gate the fixtures park one async step on; `T` is what `resolve` accepts. */
const deferred = <T = unknown>() => Promise.withResolvers<T>();
/** One admitted user message; the fixture owns the identity and the Host brands it at that seam. */
const message = (text: string): Llm.UserMessage => ({ id: randomUUID() as unknown as Llm.MessageId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
/** One admitted user message carrying explicit blocks, for the image-prompt cases. */
const blockMessage = (id: string, content: readonly Llm.ContentBlock[]): Llm.UserMessage => ({ id: id as unknown as Llm.MessageId, role: 'user', content, source: { kind: 'user' } });
/** The Host's session identity for the single driver instance each fixture binds. */
const sessionId = 'dsh-session' as unknown as SessionId;

/** The durable binding as these fixtures mutate it, plus the cwd the Host keeps beside it. */
type FixtureBinding = { -readonly [K in keyof AcpBinding]: AcpBinding[K] } & { readonly cwd: string };
/** The agent-scoped context each fixture hands the driver: the driver's own view plus the approval service. */
interface FixtureContext extends AcpDriverContext {
  readonly approval: { request(input: AcpApprovalRequest): Promise<string> };
}
/** One Host create-input as this suite builds it: the Host also hands over its context and the execution tag. */
interface FixtureDriverInput extends AcpDriverInput {
  readonly ctx: AcpDriverContext;
  readonly options: AcpAgentOptions & { readonly execution?: 'acp' };
}
/** Host capabilities one fixture overrides; each field replaces exactly one injected dependency. */
interface HarnessOptions {
  readonly bound?: boolean;
  readonly approval?: (input: AcpApprovalRequest) => Promise<string>;
  readonly runtime?: AcpRuntimeFacilities;
  readonly hostRuntime?: AcpDriverRuntime;
  readonly releaseBinding?: (binding: AcpBinding) => Promise<unknown> | unknown;
  readonly inputCtx?: FixtureContext;
  readonly scopeFactory?: (ctx: FixtureContext, key: unknown) => AcpScope;
  readonly askQuestions?: AcpDriverDependencies['askQuestions'];
  readonly requestApproval?: (request: AcpApprovalRequest) => Promise<string>;
  readonly readImage?: NonNullable<AcpDriverDependencies['readImage']>;
  readonly resolveFilePath?: NonNullable<AcpDriverDependencies['resolveFilePath']>;
  readonly permissionKnobs?: NonNullable<AcpDriverDependencies['permissionKnobs']>;
  readonly initialize?: AcpBinding['initialize'];
  readonly state?: string;
  readonly claim?: { readonly pending: readonly Llm.UserMessage[]; readonly interrupted: readonly Llm.UserMessage[] };
  readonly handoffRoot?: string;
  readonly diagnostics?: Array<{ readonly kind: string; readonly detail: Readonly<Record<string, unknown>> }>;
  readonly skillTool?: (sessionId: string) => string | undefined;
}
/** Dependencies these fixtures pass without an approval bridge: no such suite reaches a permission request. */
const fixtureDependencies = (dependencies: Partial<AcpDriverDependencies>): AcpDriverDependencies => dependencies as unknown as AcpDriverDependencies;
/**
 * One driver subscription the real manager's journal events are forwarded to.
 * The manager publishes its own `SessionEvent`; the driver reads only the
 * `type`/`data` pair, so the bridge below narrows at that one seam.
 */
type Subscriber = (event: AcpManagerEvent) => void;

// Explicit contract/barrier fixture, not a built DSH Session. It enforces event
// ordering and projection-before-return, so tests cannot hide inbox or turn races.
function harness({ bound = true, approval = async () => 'allowed-once', runtime: override, hostRuntime: hostOverride, releaseBinding, inputCtx, scopeFactory, askQuestions, requestApproval, readImage, resolveFilePath, permissionKnobs, initialize, state = 'idle', claim, handoffRoot, diagnostics, skillTool }: HarnessOptions = {}) {
  const events = [], live = [], frames = [], listeners = new Set<(event: AcpManagerEvent) => void>(), calls = [], approvals = [];
  let inbox = { 'next-turn': [], 'next-step': [], ...(claim === undefined ? {} : { claim }) }, model = { pending: null, lastUsed: null }, openTurn = null, openStep = null;
  const binding: FixtureBinding = { id: 'plugin-session', dshSessionId: 'dsh-session', userId: 'alice', device: 'nas', engine: 'copilot', cwd: '/work', modelId: 'claude-real', displayName: 'Claude Real', state, ...(initialize === undefined ? {} : { initialize }) };
  const session = { append(type, data, opts) {
    if (type === 'turn/start') { assert.equal(openTurn, null); openTurn = data.turn; }
    if (type === 'step/start') { assert.equal(openTurn, data.turn); assert.equal(openStep, null); openStep = data.step; }
    if (type === 'step/end') { assert.equal(openStep, data.step); openStep = null; }
    if (type === 'turn/end') { assert.equal(openStep, null); assert.equal(openTurn, data.turn); openTurn = null; }
    if (type === 'user/message') { assert.equal(data.role, 'user'); assert(openTurn !== null); assert.equal(opts.surfaceOp, 'append'); }
    if (type === 'assistant/message') { assert.equal(data.message.role, 'assistant'); assert(openStep); assert.equal(opts.surfaceOp, 'append'); }
    if (type === 'agent/inbox/spliced') inbox = { ...inbox, [data.target]: inbox[data.target].toSpliced(data.start, data.removedCount ?? 0, ...structuredClone(data.inserted)) };
    if (type === 'execution/model-confirmed') model = { pending: null, lastUsed: structuredClone(data) };
    const e = { type, data: structuredClone(data), seq: events.length as SessionSeq, time: Date.now() }; events.push(e); return e;
  }, snapshotEvents() { return events.map(e => ({ ...e })); } };
  // Stand-ins for the Host's core helpers: the fixture keeps its own chunk/block
  // state and logs plain records, so the accumulator and assembler carry no
  // member of the core classes (which own private state).
  class Accumulator { declare readonly chunks: unknown[]; constructor() { this.chunks = []; } push(value) { const copy = structuredClone(value); this.chunks.push({ type: 'chunk', ...copy }); return copy; } snapshot() { return structuredClone(this.chunks); } }
  class Assembler {
    declare readonly values: Map<unknown, { type: string; text: string }>;
    constructor() { this.values = new Map(); }
    push(chunk) {
      if (chunk.type === 'block-start') this.values.set(chunk.index, { type: chunk.blockType, text: '' });
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') this.values.get(chunk.index).text += chunk.text;
      if (chunk.type === 'block-end') this.values.set(chunk.index, chunk.block);
    }
    blocks() { return [...this.values.values()]; }
    interruptedBlocks() { return this.blocks(); }
  }
  const ctx = inputCtx ?? { approval: { request: async input => { approvals.push(input); return approval(input); } }, agents: { withInitiator: (_agent, fn) => fn() } };
  // The fixture's helper bundle is a documented stand-in for the Host's core
  // instances, so it joins the published contract at this one seam.
  const runtime = (override ?? { AssistantStreamAccumulator: Accumulator, BlockAssembler: Assembler, createAssistantMessage: ({ content, source }) => ({ id: randomUUID(), role: 'assistant', content, source: { kind: 'model', ...source } }),
    createToolResultMessage: ({ callId, content, isError }) => ({ id: randomUUID(), role: 'tool', callId, content, isError: Boolean(isError) }),
    appendPluginRecord(session, type, data) { return session.append(type, data).seq; } }) as unknown as AcpRuntimeFacilities;
  // Host-supplied scope and event capability, as AgentDriverInput.runtime provides it.
  const hostRuntime = hostOverride ?? { createScope: key => (scopeFactory ?? (inner => ({ ctx: inner })))(ctx, key),
    agentEvents: agent => ({ emit(name, payload) { live.push({ name, ...payload, agent }); if (name === 'agent/assistant-stream') frames.push(payload.frame); } }) };
  let active = null, waitForTurnCalls = 0;
  const manager: AcpManagerFacade = {
    async prompt(request, text, options) { assert.equal(active, null, 'queued prompt raced prior manager finally'); calls.push({ request, text, options }); active = deferred(); return { turnId: 'acp-turn' }; },
    async waitForTurn() { waitForTurnCalls++; if (active) await active.promise; },
    async cancel(request) { calls.push({ cancel: request }); terminal({ stopReason: 'cancelled' }); },
    async snapshot() { return { acpSessionId: 'acp-session' }; },
    async approve(request) { calls.push({ approve: request }); },
  };
  /** Replay one manager event exactly as the Host forwards it; the payloads stay wire-shaped. */
  function emit(type: string, data: unknown) {
    for (const listener of [...listeners]) listener({ id: binding.id, type, data } as AcpManagerEvent);
    // A terminal error also settles the manager's pending turn, exactly like the
    // real manager's work promise (turn_error is emitted from its catch).
    if (type === 'turn_error' || type === 'disconnected') { const previous = active; active = null; previous?.resolve(); }
  }
  function terminal(data: AcpPromptResult = { stopReason: 'end_turn' }) {
    emit('turn_finished', data); const previous = active; active = null; previous?.resolve();
  }
  const provider = createAcpDriverProvider({ manager, releaseBinding, ...(askQuestions ? { askQuestions } : {}), ...(readImage===undefined?{}:{readImage}), ...(resolveFilePath===undefined?{}:{resolveFilePath}), ...(permissionKnobs===undefined?{}:{permissionKnobs}), requestApproval: requestApproval ?? (input => ctx.approval.request(input)), lookupBinding: () => bound ? binding : undefined, subscribe: (_binding, listener) => { listeners.add(listener); return () => listeners.delete(listener); }, runtime,
    ...(handoffRoot===undefined?{}:{handoffRoot}),
    ...(diagnostics===undefined?{}:{recordDiagnostic: (kind, detail) => { diagnostics.push({ kind, detail: { ...detail } }); }}),
    skillTool: skillTool ?? (() => 'dsh_skill'),
  });
  const driver = provider.create({ ctx, runtime: hostRuntime, id: sessionId, options: { execution: 'acp', provider: 'acp:copilot', model: 'claude-real' }, session,
    projections: { inbox: () => inbox, modelSelection: () => model }, lastTurn: 0 } as FixtureDriverInput);
  return { driver, hostRuntime, events, live, frames, calls, approvals, binding, emit, terminal, listeners, manager, session, get waitForTurnCalls() { return waitForTurnCalls; } };
}
async function checkpoint() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

// The Host module imports the maintained DSH core; this suite owns only the
// subscription driver, so the core shell is the same fixture the Host tests use.
const coreFixture = registerHooks({ resolve(specifier, context, next) {
  if (['@deepseek-ai/cordis', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-llm'].includes(specifier)) {
    return { url: new URL('./mainchat-core-stub.ts', import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { AcpModelMetadata } = await import('../src/mainchat-host.ts').finally(() => coreFixture.deregister());
/**
 * The adapter's metadata surface as the Host reads it: the provider argument
 * belongs to the call even where the subscription adapter ignores it.
 */
type MetadataAdapter = Omit<InstanceType<typeof AcpModelMetadata>, 'listModels' | 'stream'> & {
  listModels(provider: string): Promise<readonly unknown[]>;
  stream(input: unknown): AsyncGenerator<unknown>;
};


test('driver takes scope and events only from the Host input runtime, never from provider dependencies', () => {
  const foreign = [];
  const h = harness({ runtime: undefined });
  const calls = [];
  const hostRuntime = { createScope: key => { calls.push(['createScope', key]); return { ctx: h.driver.ctx }; }, agentEvents: agent => { calls.push(['agentEvents', agent]); return h.hostRuntime.agentEvents(agent); } };
  const provider = createAcpDriverProvider(fixtureDependencies({ manager: {} as AcpManagerFacade, lookupBinding: () => undefined, subscribe: () => () => {},
    // The dependencies bundle carries foreign scope/event factories on purpose: the driver must never use them.
    runtime: { ...h.driver.runtime, createScope: () => { foreign.push('createScope'); throw new Error('foreign'); }, agentEvents: () => { foreign.push('agentEvents'); throw new Error('foreign'); } } as AcpRuntimeFacilities }));
  const driver = provider.create({ ctx: h.driver.ctx, runtime: hostRuntime, id: sessionId, session: h.session, options: { execution: 'acp' }, projections: h.driver.projections, lastTurn: 0 } as FixtureDriverInput);
  assert.deepEqual(foreign, []);
  assert.deepEqual(calls.map(([name]) => name), ['createScope', 'agentEvents']);
  assert.equal(calls[0][1], driver); assert.equal(calls[1][1], driver);
  assert.equal(driver.ctx, driver.scope.ctx);
});
test('an old Host without input.runtime is rejected before any scope or manager work', () => {
  const h = harness();
  const hostStubs = touched => ({ createScope: () => { touched.push('hostCreateScope'); return { ctx: {} }; }, agentEvents: () => { touched.push('hostAgentEvents'); return { emit() {} }; } });
  for (const pick of [[], ['createScope'], ['agentEvents']]) {
    const touched = [], stubs = hostStubs(touched);
    const provider = createAcpDriverProvider(fixtureDependencies({ manager: new Proxy({}, { get(_target, name) { touched.push(`manager.${String(name)}`); return () => {}; } }) as AcpManagerFacade,
      lookupBinding: () => { touched.push('lookupBinding'); return undefined; }, subscribe: () => { touched.push('subscribe'); return () => {}; },
      runtime: { ...h.driver.runtime, ...hostStubs(touched) } }));
    const base: Omit<FixtureDriverInput, 'runtime'> = { ctx: h.driver.ctx, id: sessionId, session: h.session, options: { execution: 'acp' }, projections: h.driver.projections, lastTurn: 0 };
    const runtime = Object.fromEntries(pick.map(name => [name, stubs[name]]));
    // A Host that predates `input.runtime` supplies neither factory; the cast spells that Host out.
    assert.throws(() => provider.create({ ...base, runtime: runtime as AcpDriverRuntime }), /input\.runtime\.(createScope|agentEvents)/);
    assert.deepEqual(touched, []);
  }
  const touched = [];
  const provider = createAcpDriverProvider(fixtureDependencies({ manager: {} as AcpManagerFacade, lookupBinding: () => { touched.push('lookupBinding'); return undefined; }, subscribe: () => () => {}, runtime: h.driver.runtime }));
  // A Host that omits `input.runtime` entirely: the driver must refuse the input, not half-build it.
  assert.throws(() => provider.create({ ctx: h.driver.ctx, id: sessionId, session: h.session, options: { execution: 'acp' }, projections: h.driver.projections, lastTurn: 0 } as unknown as FixtureDriverInput), /input\.runtime\.createScope/);
  assert.deepEqual(touched, []);
});
test('provider requires only message helpers in its own runtime', () => {
  const h = harness();
  const { AssistantStreamAccumulator, BlockAssembler, createAssistantMessage, createToolResultMessage, appendPluginRecord } = h.driver.runtime;
  assert.doesNotThrow(() => createAcpDriverProvider(fixtureDependencies({ manager: {} as AcpManagerFacade, lookupBinding: () => undefined, subscribe: () => () => {}, runtime: { AssistantStreamAccumulator, BlockAssembler, createAssistantMessage, createToolResultMessage, appendPluginRecord } })));
});

test('construction does no I/O and readonly archive never replays pending input', async () => {
  const h = harness({ bound: false }); assert.equal(h.driver.status, 'idle'); assert.equal(h.calls.length, 0); assert.equal(h.events.length, 0); assert.equal(h.listeners.size, 0);
  assert.throws(() => h.driver.followup(message('do not resend')), /仅保留历史记录/);
  assert.throws(() => h.driver.steer(message('steer')), /仅保留历史记录/); assert.throws(() => (h.driver.inject as (message: Llm.UserMessage) => void)(message('context')), /仅保留历史记录/);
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
  assert.deepEqual(h.events.filter(e => !e.type.startsWith('agent/inbox') && e.type !== 'execution/model-confirmed').map(e => e.type), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end']);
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
  assert(h.driver.inbox.replace(two.id, changed)); assert(h.driver.inbox.remove(three.id)); assert(!h.driver.inbox.remove('missing' as Llm.MessageId));
  assert.throws(() => h.driver.inbox.append('next-turn', changed), /already pending/);
  h.driver.followup(one); await checkpoint(); assert.equal(h.calls[0].text.map(b=>b.text).join(''), 'changed');
  h.terminal(); await checkpoint(); assert.equal(h.calls[1].text.map(b=>b.text).join(''), 'one');
  h.terminal(); await h.driver.whenIdle(); assert.equal(h.events.filter(e => e.type === 'turn/end').length, 2);
});
test('maintenance barrier parks queued work until publication and whenIdle follows released work', async () => {
  const h = harness(), gate = deferred();
  const maintenance = h.driver.runMaintenance(async () => gate.promise);
  h.driver.followup(message('parked')); assert.equal(h.calls.length, 0); assert.equal(h.driver.status, 'idle');
  let idle = false; const observed = h.driver.whenIdle().then(() => { idle = true; });
  gate.resolve('ready'); assert.equal(await maintenance, 'ready'); await checkpoint(); assert.equal(h.calls[0].text.map(b=>b.text).join(''), 'parked'); assert.equal(idle, false);
  h.terminal(); await observed; assert.equal(idle, true);
});
test('cancel aborts approval, calls manager cancel, waits settlement and preserves visible prefix', async () => {
  const ask = deferred<string>(); const h = harness({ approval: input => { input.signal.addEventListener('abort', () => ask.resolve('cancelled'), { once: true }); return ask.promise; } });
  h.driver.followup(message('cancel me')); await checkpoint();
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'prefix' } });
  h.emit('permission_requested', { requestId: 'r', turnId: 't', expiresAt: Date.now() + 5000, toolCall: { title: 'write', rawInput: { path: '/work/a' } }, options: [{ kind: 'allow_once', optionId: 'yes' }] });
  await checkpoint(); h.driver.cancel({ kind: 'user' }); await h.driver.whenIdle();
  assert(h.calls.some(c => c.cancel)); assert(h.approvals[0].signal.aborted); assert(!h.calls.some(c => c.approve));
  const reply = h.events.find(e => e.type === 'assistant/message').data; assert.equal(reply.interrupted, true); assert.equal(reply.message.content[0].text, 'prefix');
  assert.equal(h.events.at(-1).data.reason.kind, 'aborted'); assert.equal(h.listeners.size, 0);
});
test('approval maps only allow_once/reject_once and binds real ACP session request and turn', async () => {
  const h = harness(); h.driver.followup(message('permission')); await checkpoint();
  h.emit('permission_requested', { requestId: 'request-real', turnId: 'turn-real', expiresAt: Date.now() + 5000, toolCall: { title: 'Create', rawInput: { x: 1 } }, options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'allow_always', optionId: 'forever' }] });
  await checkpoint(); const approved = h.calls.find(c => c.approve).approve;
  assert.equal(approved.optionId, 'once'); assert.equal(approved.requestId, 'request-real'); assert.equal(approved.turnId, 'turn-real'); assert.equal(approved.acpSessionId, 'acp-session'); assert.equal(approved.userId, 'alice');
  assert.equal(h.approvals[0].toolName, 'Create'); h.terminal(); await h.driver.whenIdle();
});
test('expired resolved permission is never approved later; tool updates are durable opaque records', async () => {
  const ask = deferred<string>(); const h = harness({ approval: () => ask.promise }); h.driver.followup(message('tool')); await checkpoint();
  h.emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'call', title: 'Write', rawInput: { path: '/work/a' } });
  h.emit('permission_requested', { requestId: 'r', turnId: 't', expiresAt: Date.now() + 5000, toolCall: {}, options: [{ kind: 'allow_once', optionId: 'once' }] });
  h.emit('permission_resolved', { requestId: 'r' }); ask.resolve('allowed-once'); await checkpoint();
  assert(!h.calls.some(c => c.approve)); assert.equal(h.events.find(e => e.type === 'tool/call').data.callId, 'call');
  h.terminal(); await h.driver.whenIdle();
});
test('model selection records only a Host-confirmed binding and never calls model RPC', () => {
  const h = harness(); assert.throws(() => h.driver.model.select({ provider: 'acp:copilot', model: 'fake' }), /模型尚未确认/);
  assert.throws(() => h.driver.model.select({ provider: 'copilot', model: 'claude-real' }), /模型尚未确认/);
  h.binding.modelId = 'claude-next'; h.binding.displayName = 'Claude Next';
  h.driver.model.select({ provider: 'acp:copilot', model: 'claude-next' });
  assert.equal(h.driver.model.current().model, 'claude-next'); assert.equal(h.events[0].type, 'execution/model-confirmed'); assert.equal(h.calls.length, 0);
});
test('real stdio manager drains two queued driver turns without racing manager idle', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acp-driver-stdio-'));
  const home = join(root, 'home'), cwd = join(root, 'cwd'); await mkdir(home); await mkdir(cwd);
  const subscribers = new Set<Subscriber>();
  const manager = new UnifiedManager({ workspaceRoot: join(root, 'work'), stateDir: join(root, 'state'), homeForIdentity: () => home,
    engines: { copilot: { executable: process.execPath, args: [resolve('test/unified-mock-agent.ts')] } },
    onEvent: event => { for (const listener of [...subscribers]) listener(event as unknown as AcpManagerEvent); } });
  t.after(() => manager.close());
  const actual = await manager.create({ userId: 'alice', device: 'nas', dshSessionId: 'dsh-session', engine: 'copilot', cwd });
  const h = harness();
  const provider = createAcpDriverProvider(fixtureDependencies({ manager: manager as unknown as AcpManagerFacade, lookupBinding: () => manager.bindings.get(actual.id), runtime: h.driver.runtime,
    subscribe: (_binding, listener) => { subscribers.add(listener); return () => subscribers.delete(listener); } }));
  const driver = provider.create({ ctx: h.driver.ctx, runtime: h.hostRuntime, id: sessionId, session: h.session, options: { execution: 'acp' }, projections: h.driver.projections, lastTurn: 0 } as FixtureDriverInput);
  driver.followup(message('environment')); driver.followup(message('environment')); await driver.whenIdle();
  const replies = h.events.filter(e => e.type === 'assistant/message'); assert.equal(replies.length, 2);
  assert.equal(JSON.parse(replies[0].data.message.content[0].text).home, home);
  assert.equal(h.events.filter(e => e.type === 'turn/end').length, 2); assert.equal(subscribers.size, 0);
  assert.equal((await manager.snapshot({ userId: 'alice', device: 'nas', id: actual.id })).state, 'idle');
});

test('terminal errors commit failed attempt and close step/turn without repeating prompt', async () => {
  const h = harness(); h.driver.followup(message('fail')); await checkpoint();
  h.emit('turn_error', { message: 'authentication required' }); h.terminal(); await h.driver.whenIdle();
  assert.equal(h.calls.filter(c => c.text).length, 1); assert(h.events.some(e => e.type === 'assistant/attempt'));
  assert.equal(h.events.at(-1).type, 'turn/end'); assert.equal(h.events.at(-1).data.reason.kind, 'error'); assert.equal(h.listeners.size, 0);
});

test('disposed cleanup is exact, once-only, awaited, and follows active turn settlement', async () => {
  const released = [], gate = deferred<void>();
  const h = harness({ releaseBinding: async binding => { released.push(binding); await gate.promise; } });
  h.driver.followup(message('dispose')); await checkpoint();
  h.driver.cancel({kind:'user'}); await h.driver.whenIdle(); assert.equal(released.length, 0);
  h.driver.followup(message('dispose active')); await checkpoint();
  h.driver.cancel({kind:'disposed'}); h.driver.cancel({kind:'disposed'});
  let settled = false; const disposal = h.driver.whenIdle().then(()=>{settled=true;}); await checkpoint();
  assert.deepEqual(released,[h.binding]); assert.equal(settled,false); assert.equal(h.listeners.size,0);
  gate.resolve(); await disposal; assert.throws(()=>h.driver.followup(message('late')),/已结束/);
  assert.equal(h.events.at(-1).type,'turn/end');
});
test('readonly archive disposal never closes another live binding',async()=>{
  let closed=false;const h=harness({bound:false,releaseBinding:async()=>{closed=true;}});
  h.driver.cancel({kind:'disposed'});await h.driver.whenIdle();assert.equal(closed,false);
});

// Optional real Host dependencies, never copied into the published plugin.
// DSH_CORE_RUNTIME_ROOT points to an installed maintained DSH runtime root.
test('real Cordis sibling approval capability reaches the driver without widening its factory scope', {skip:!process.env.DSH_CORE_RUNTIME_ROOT}, async t => {
  const require = createRequire(join(process.env.DSH_CORE_RUNTIME_ROOT,'package.json'));
  const {Context} = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href);
  const {createScope} = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-scope')).href);
  const root = new Context(); t.after(()=>root.fiber.dispose());
  root.provide('agents',{withInitiator:(_agent,fn)=>fn()});
  let asked=0;
  await root.plugin(function approvalProvider(ctx){ctx.provide('approval',{request:async ({agent})=>{
    asked++;assert.equal(agent.status,'running');
    agent.session.append('approval/asked',{id:'real-cordis-ask'});
    agent.session.append('approval/decided',{id:'real-cordis-ask',outcome:'rejected'});
    return 'rejected';
  }});}).await();
  let requestApproval;
  await root.plugin({name:'authorized-acp-host',inject:['approval'],apply(ctx){requestApproval=input=>ctx.approval.request(input);}}).await();
  let h;
  await root.plugin({name:'agent-factory',inject:['agents'],apply(ctx){h=harness({inputCtx:ctx,scopeFactory:createScope,requestApproval});}}).await();
  assert.throws(()=>h.driver.ctx.approval,/without inject/);
  t.after(async()=>{h.driver.cancel({kind:'disposed'});await h.driver.whenIdle();await h.driver.scope.dispose();});
  h.driver.followup(message('permission'));await checkpoint();
  h.emit('permission_requested',{requestId:'req',turnId:'acp-turn',expiresAt:Date.now()+10000,toolCall:{title:'Isolated write'},options:[{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]});
  await checkpoint();
  assert.equal(asked,1,'real sibling approval service must be called, not silently wait until TTL');
  assert.equal(h.calls.find(c=>c.approve)?.approve.optionId,'no');
  h.terminal();await h.driver.whenIdle();
  assert.deepEqual(h.events.filter(e=>e.type.startsWith('approval/')).map(e=>e.type),['approval/asked','approval/decided']);
});

test('approval bridge failure rejects only that call and the turn keeps running', async () => {
  const h=harness({requestApproval:async()=>{throw new Error('Approval bridge unavailable');}});
  h.driver.followup(message('fail approval'));await checkpoint();
  h.emit('permission_requested',{requestId:'req',turnId:'acp-turn',expiresAt:Date.now()+120000,toolCall:{title:'Write'},options:[{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]});
  await checkpoint();
  // A broken answerer must never cancel the user's turn: it refuses this one call.
  assert.equal(h.calls.filter(c=>c.cancel).length,0);
  const rejected=h.calls.find(c=>c.approve)?.approve;
  assert.equal(rejected.optionId,'no');
  assert.equal(rejected.requestId,'req');
  const diagnostic=h.events.find(e=>e.type==='plugin:acp/diagnostic'&&e.data.kind==='permission-error');
  assert.match(diagnostic.data.message,/Approval bridge unavailable/);
  h.terminal();await h.driver.whenIdle();
  assert.equal(h.events.at(-1).type,'turn/end');
  assert.equal(h.events.at(-1).data.reason.kind,'completed');
  assert.equal(h.listeners.size,0);
  h.driver.cancel({kind:'disposed'});await h.driver.whenIdle();
  assert.equal(h.calls.filter(c=>c.cancel).length,0);
});
test('stop while approval is pending invalidates the signal and never approves a late allow',async()=>{
  const answer=deferred<string>();let asked;
  const h=harness({requestApproval:input=>{asked=input;return answer.promise;}});
  h.driver.followup(message('stop pending approval'));await checkpoint();
  h.emit('permission_requested',{requestId:'req',turnId:'acp-turn',expiresAt:Date.now()+120000,toolCall:{title:'Write'},options:[{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}]});
  await checkpoint();assert(asked);h.driver.cancel({kind:'user'});await h.driver.whenIdle();
  assert(asked.signal.aborted);answer.resolve('allowed-once');await checkpoint();
  assert.equal(h.calls.filter(c=>c.approve).length,0);assert.equal(h.calls.filter(c=>c.cancel).length,1);
  assert.equal(h.events.filter(e=>e.type==='turn/end').length,1);assert.equal(h.listeners.size,0);
});

for(const scenario of ['allow','reject','stop','error'])test('real stdio approval '+scenario+' settles once without pending requests or CLI leaks',{timeout:10000},async t=>{
 const root=await mkdtemp(join(tmpdir(),'acp-approval-')),home=join(root,'home'),cwd=join(root,'cwd');await mkdir(home);await mkdir(cwd);
 const events=[],subscribers=new Set<Subscriber>(),who={userId:'alice',device:'nas'};
 const manager=new UnifiedManager({workspaceRoot:join(root,'work'),stateDir:join(root,'state'),homeForIdentity:()=>home,
  engines:{copilot:{executable:process.execPath,args:[resolve('test/mainchat-mock-agent.ts')]}},
  onEvent:event=>{events.push(event);for(const listener of [...subscribers])listener(event as unknown as AcpManagerEvent);}});
 t.after(()=>manager.close());
 const binding=await manager.create({...who,dshSessionId:'dsh-session',engine:'copilot',cwd});
 const h=harness(),asked=deferred<void>(),answer=deferred<string>();let request;
 const provider=createAcpDriverProvider(fixtureDependencies({manager:manager as unknown as AcpManagerFacade,lookupBinding:()=>binding,runtime:h.driver.runtime,
  releaseBinding:b=>manager.closeSession({...who,id:b.id}),
  requestApproval:input=>{request=input;asked.resolve();if(scenario==='error')throw Error('Approval bridge failed');return scenario==='stop'?answer.promise:Promise.resolve(scenario==='allow'?'allowed-once':'rejected');},
  subscribe:(_binding,listener)=>{subscribers.add(listener);return()=>subscribers.delete(listener);}}));
 const driver=provider.create({ctx:h.driver.ctx,runtime:h.hostRuntime,id:sessionId,session:h.session,options:{execution:'acp'},projections:h.driver.projections,lastTurn:0} as FixtureDriverInput);
 driver.followup(message('permission'));await asked.promise;
 if(scenario==='stop')driver.cancel({kind:'user'});
 await driver.whenIdle();
 if(scenario==='stop'){assert(request.signal.aborted);answer.resolve('allowed-once');await checkpoint();}
 const requested=events.filter(e=>e.type==='permission_requested');const resolved=events.filter(e=>e.type==='permission_resolved');
 assert.equal(requested.length,1);assert.equal(resolved.length,1);assert.notEqual(resolved[0].data.reason,'expired');
 assert.equal((await manager.snapshot({...who,id:binding.id})).pending.length,0);assert.equal(subscribers.size,0);
 assert.equal(h.events.filter(e=>e.type==='turn/end').length,1);
 assert.equal(h.events.at(-1).data.reason.kind,scenario==='stop'?'aborted':'completed');
 if(scenario==='allow')assert.equal(await readFile(join(cwd,'allowed.txt'),'utf8'),'ACP_APPROVED');else await assert.rejects(readFile(join(cwd,'allowed.txt')),{code:'ENOENT'});
 if(scenario==='error')assert(h.events.some(e=>e.type==='plugin:acp/diagnostic'&&e.data.kind==='permission-error'));
 driver.cancel({kind:'disposed'});await driver.whenIdle();
 const engine=await manager.managerFor(who,'copilot');assert.equal(engine.pending.size,0);assert.equal(engine.get(binding.id).dead,true);
 assert.equal(events.filter(e=>e.type==='permission_resolved').length,1);
});

// Regression source: Copilot's 2026-11-25 ping stream. A no-ID notice was
// followed by usage metadata and an identified reply, then end_turn.
const retryNotice = 'Info: Response was interrupted due to a server error. Retrying...';
/** One `session/update` notice the notice-filter cases replay. */
interface NoticeUpdate {
  readonly sessionUpdate: string;
  readonly content: { readonly type: string; readonly text: string };
  readonly messageId?: string;
}
const chunk = (text: string, extra: Partial<NoticeUpdate> = {}): NoticeUpdate => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...extra });
const answerText = h => h.events.filter(e => e.type === 'assistant/message').flatMap(e => e.data.message.content).filter(b => b.type === 'text').map(b => b.text).join('');
test('Copilot retry notice stays out of live/persisted answer and remains diagnostic evidence', async () => {
  const h = harness(); h.driver.followup(message('ping')); await checkpoint();
  h.emit('session_update', chunk(retryNotice));
  h.emit('session_update', { sessionUpdate: 'usage_update', used: 24797, size: 200000 });
  assert(!h.frames.some(f => f.chunk?.type === 'text-delta'));
  h.emit('session_update', chunk('pong ', { messageId: 'reply-real' }));
  h.emit('session_update', chunk('在线', { messageId: 'reply-real' }));
  h.terminal(); await h.driver.whenIdle();
  assert.equal(answerText(h), 'pong 在线');
  assert(!h.frames.some(f => f.chunk?.text?.includes(retryNotice)));
  const records = h.events.filter(e => e.type === 'plugin:acp/diagnostic');
  assert.equal(records.length, 1); assert.equal(records[0].data.kind, 'upstream-retry');
  assert.equal(records[0].data.update.content.text, retryNotice); assert.equal(records[0].data.nextMessageId, 'reply-real');
  assert.equal(h.calls.filter(c => c.text).length, 1, 'retry is owned by the subscription, never replayed by DSH');
  assert.equal(h.events.at(-1).data.reason.kind, 'completed');
});
for (const [label, engine, prompt, updates, expected] of [
  ['legal no-ID text', 'copilot', 'hello', [chunk('Info: useful information'), chunk(' next')], 'Info: useful information next'],
  ['identified literal notice', 'copilot', 'quote', [chunk(retryNotice, { messageId: 'literal' })], retryNotice],
  ['quoted user request', 'copilot', 'Repeat this exactly: '+retryNotice, [chunk(retryNotice), chunk(' quoted', { messageId: 'literal' })], retryNotice+' quoted'],
  ['no identified successor', 'copilot', 'hello', [chunk(retryNotice), chunk(' legitimate no-ID reply')], retryNotice+' legitimate no-ID reply'],
  ['only candidate then finish', 'copilot', 'hello', [chunk(retryNotice)], retryNotice],
  ['other engine', 'agy', 'hello', [chunk(retryNotice), chunk(' text', { messageId: 'reply' })], retryNotice+' text'],
  ['mid-answer literal', 'copilot', 'hello', [chunk('quoted: ', { messageId: 'reply' }), chunk(retryNotice)], 'quoted: '+retryNotice],
] as [string, string, string, NoticeUpdate[], string][]) test('notice filter preserves '+label, async () => {
  const h = harness(); h.binding.engine = engine;
  h.driver.followup(message(prompt)); await checkpoint();
  for (const update of updates) h.emit('session_update', update);
  h.terminal(); await h.driver.whenIdle();
  assert.equal(answerText(h), expected);
  assert(!h.events.some(e => e.type === 'plugin:acp/diagnostic' && e.data.kind === 'upstream-retry'));
});
test('unconfirmed notice is flushed before a tool record without changing permission policy', async () => {
  const h = harness(); h.driver.followup(message('tool')); await checkpoint();
  h.emit('session_update', chunk(retryNotice));
  h.emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Write', status: 'pending' });
  h.emit('permission_requested', { requestId: 'r', turnId: 't', expiresAt: Date.now()+5000, toolCall: { title: 'Write' }, options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'allow_always', optionId: 'always' }] });
  await checkpoint(); assert.equal(h.calls.find(c => c.approve).approve.optionId, 'once');
  assert.equal(h.approvals[0].toolName, 'Write');
  h.terminal(); await h.driver.whenIdle(); assert.equal(answerText(h), retryNotice);
});
test('real stdio retry stream keeps diagnostic and answer separate end to end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acp-retry-')), home = join(root, 'home'), cwd = join(root, 'cwd'); await mkdir(home); await mkdir(cwd);
  const subscribers = new Set<Subscriber>(), records = [];
  const manager = new UnifiedManager({ workspaceRoot: join(root,'work'), stateDir: join(root,'state'), homeForIdentity: () => home,
    engines: { copilot: { executable: process.execPath, args: [resolve('test/mainchat-mock-agent.ts')] } },
    onEvent: event => { records.push(event); for (const listener of [...subscribers]) listener(event as unknown as AcpManagerEvent); } });
  t.after(() => manager.close());
  const binding = await manager.create({ userId:'alice', device:'nas', dshSessionId:'dsh-session', engine:'copilot', cwd });
  const h = harness();
  const provider = createAcpDriverProvider(fixtureDependencies({ manager: manager as unknown as AcpManagerFacade, lookupBinding:()=>binding, runtime:h.driver.runtime,
    subscribe:(_binding, listener)=>{subscribers.add(listener);return()=>subscribers.delete(listener);} }));
  const driver = provider.create({ctx:h.driver.ctx,runtime:h.hostRuntime,id:sessionId,session:h.session,options:{execution:'acp'},projections:h.driver.projections,lastTurn:0} as FixtureDriverInput);
  driver.followup(message('retry')); await driver.whenIdle();
  assert.equal(answerText(h),'SYNTHETIC recovered');
  assert.equal(records.filter(e=>e.type==='session_update'&&e.data.content?.text===retryNotice).length,1);
  assert.equal(h.events.filter(e=>e.type==='plugin:acp/diagnostic'&&e.data.kind==='upstream-retry').length,1);
  assert.equal(records.filter(e=>e.type==='user_message').length,1); assert.equal(subscribers.size,0);
});

test('actionable model mismatch survives durable turn failure and live error publication', async () => {
  const h=harness();h.driver.model.select({execution:'acp',provider:'acp:copilot',model:'claude-real'});
  h.binding.modelId='claude-changed';h.driver.followup(message('keep actionable hint'));await h.driver.whenIdle();
  const expected='模型选择尚未同步，请重新选择后再发送。';
  assert.equal(h.events.at(-1).data.reason.error.message,expected);
  assert.equal(h.live.find(e=>e.name==='agent/error').error.message,expected);
  assert.equal(h.events.find(e=>e.type==='plugin:acp/diagnostic').data.message,expected);
  assert.equal(h.calls.filter(c=>c.text).length,0,'a rejected model binding must never send a request');
});

// --- Native parity: image prompts, steering, usage/context, permissions, retry, metadata ---

const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 1, height: 1 };
const imageBlock: Llm.ContentBlock = { type: 'image', attachment };

test('image prompt content is validated, read through the Host attachment reader, and refused without engine capability', async () => {
  const h = harness({
    initialize: { agentCapabilities: { promptCapabilities: { image: true } } },
    readImage: async () => ({ data: 'QUJD', mimeType: 'image/png' }),
  });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(blockMessage('img-1', [{ type: 'text', text: '看图' }, imageBlock]));
  await checkpoint();
  assert.deepEqual(h.calls[0].text, [{ type: 'text', text: '看图' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }]);
  assert.deepEqual(h.events.find(e => e.type === 'user/message').data.content, [{ type: 'text', text: '看图' }, imageBlock]);
  h.terminal(); await h.driver.whenIdle();

  const blind = harness({ readImage: async () => ({ data: 'QUJD', mimeType: 'image/png' }) });
  blind.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  blind.driver.followup(blockMessage('img-2', [imageBlock]));
  await blind.driver.whenIdle().catch(() => {});
  assert.equal(blind.calls.length, 0, 'no prompt is sent without a declared image capability');
  assert.equal(blind.events.at(-1).data.reason.kind, 'error');

  validatePromptContent([{ type: 'text', text: '看图' }, { type: 'image', mediaType: 'image/png', data: 'QUJD' }], { images: true });
  validatePromptContent([{ type: 'file', attachment: { attachmentId: 'sha256:abcdef0123456789', name: 'paper.pdf', bytes: 2048 } }], { images: false });
  assert.throws(() => validatePromptContent([{ type: 'image', mediaType: 'image/tiff', data: 'QUJD' }], { images: true }), /图片格式不受支持/);
  assert.throws(() => validatePromptContent([{ type: 'image', mediaType: 'image/png', data: 'QUJD' }], { images: false }), /未声明图片输入能力/);
  assert.throws(() => validatePromptContent([{ type: 'file', attachment: {} }], { images: true }), /消息格式无效/);
  assert.throws(() => validatePromptContent([{ type: 'audio' }], { images: true }), /仅支持文字、图片与文件附件/);
});

test('file attachments are projected to read-only host path handles and work without text or image capability', async () => {
  const fileBlock = {
    type: 'file',
    attachment: { attachmentId: `sha256:${'b'.repeat(64)}`, name: 'tessera cell.pdf', bytes: 19922944 },
  } as unknown as Llm.ContentBlock;
  const h = harness({
    resolveFilePath: (ref) => `/data/attachments/${ref.attachmentId.slice(7, 15)}/${ref.name}`,
  });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(blockMessage('file-1', [fileBlock, { type: 'text', text: '分析这份 PDF' }]));
  await checkpoint();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].text.length, 1);
  assert.equal(h.calls[0].text[0].type, 'text');
  assert.match(h.calls[0].text[0].text, /File "tessera cell\.pdf" \(19922944 bytes, sha256:bbbbbbbb\)/);
  assert.match(h.calls[0].text[0].text, /verbatim read-only copy saved at "\/data\/attachments\/bbbbbbbb\/tessera cell\.pdf"/);
  assert.match(h.calls[0].text[0].text, /分析这份 PDF/);
  h.terminal(); await h.driver.whenIdle();

  // File-only prompt without a resolved host path reports the limitation explicitly instead of crashing.
  const noPath = harness();
  noPath.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  noPath.driver.followup(blockMessage('file-2', [fileBlock]));
  await checkpoint();
  assert.equal(noPath.calls.length, 1);
  assert.match(noPath.calls[0].text[0].text, /cannot access a readable path/);
  noPath.terminal(); await noPath.driver.whenIdle();
});

test('steer cancels the active turn and resends one merged instruction', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('original'));
  await checkpoint();
  assert.equal(h.calls.length, 1, 'first prompt issued');
  h.driver.steer(message('interrupt'));
  await settle();
  assert.equal(h.calls.filter(c => c.cancel).length, 1, 'the active turn is cancelled');
  assert.equal(h.calls.filter(c => c.text).length, 2, 'exactly one merged resend follows');
  const merged = h.calls.filter(c => c.text)[1].text.map(block => block.text ?? '').join('\n');
  assert.match(merged, /interrupt/);
  assert.match(merged, /【被打断的原始指令】/);
  assert.match(merged, /original/);
  assert.equal(h.driver.status, 'running');
  h.terminal();
  await h.driver.whenIdle();
  const ends = h.events.filter(e => e.type === 'turn/end');
  assert.equal(ends.length, 2);
  assert.deepEqual(ends[0].data.reason, { kind: 'aborted', reason: { kind: 'user' } });
  assert.deepEqual(ends[1].data.reason, { kind: 'completed' });
  assert.equal(h.events.filter(e => e.type === 'user/message').length, 2);
});

test('usage samples keep the turn total exact and publish the live context window', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('统计'));
  await checkpoint();
  h.emit('session_update', { sessionUpdate: 'usage_update', used: 500, size: 2000 });
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段。' } });
  h.emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'c9', title: 'ls', kind: 'execute', status: 'pending', rawInput: { command: 'ls', description: 'list' } });
  h.emit('session_update', { sessionUpdate: 'tool_call_update', toolCallId: 'c9', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] });
  h.emit('session_update', { sessionUpdate: 'usage_update', used: 640, size: 2000 });
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二段。' } });
  h.terminal({ stopReason: 'end_turn', usage: { inputTokens: 900, outputTokens: 40, totalTokens: 940, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 } });
  await h.driver.whenIdle();
  const windows = h.events.filter(e => e.type === 'request/context');
  assert.equal(windows.length, 1);
  assert.equal(windows[0].data.contextWindow, 2000);
  const usages = h.events.filter(e => e.type === 'assistant/message' && e.data.usage).map(e => e.data.usage);
  const sum = usages.reduce((total, usage) => ({ input: total.input + usage.inputTokens, output: total.output + usage.outputTokens }), { input: 0, output: 0 });
  assert.equal(sum.input, 640, 'prompt side is the live context share');
  assert.equal(sum.output, 40, 'output total stays exact');
  const call = h.events.find(e => e.type === 'tool/call');
  const callIndex = h.events.findIndex(e => e.type === 'tool/call');
  // The stored format rejects a call no assistant message advertised first: the
  // advertisement must be committed immediately before it, in the same step,
  // carrying the exact identity and arguments the call row repeats.
  const advertisement = h.events[callIndex - 1];
  assert.equal(advertisement.type, 'assistant/message', 'tool/call must open right after its advertisement');
  assert.equal(advertisement.data.turn, call.data.turn);
  assert.equal(advertisement.data.step, call.data.step);
  const block = advertisement.data.message.content.find(b => b.type === 'tool-call');
  assert.equal(block.id, 'c9');
  assert.equal(block.name, call.data.name);
  assert.equal(block.arguments, call.data.arguments);
  assert.equal(call.data.name, 'bash');
  assert.deepEqual(JSON.parse(call.data.arguments), { command: 'ls', description: 'list' });
  const result = h.events.find(e => e.type === 'tool/result');
  assert.equal(result.data.message.callId, 'c9');
  assert.equal(result.data.message.content[0].text, 'a.txt');
  const audit = h.events.find(e => e.type === 'plugin:acp/diagnostic' && e.data.kind === 'usage');
  assert.equal(audit.data.usage.inputTokens, 900);
  assert.equal(audit.data.context.used, 640);
});

test('a silent permission preset grants the CLI call without asking the Host approval service', async () => {
  const h = harness({ permissionKnobs: () => ({ approval: 'never', sandbox: null }), approval: async () => { throw new Error('must not ask'); } });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('silent'));
  await checkpoint();
  h.emit('permission_requested', { requestId: 'p1', turnId: 't1', expiresAt: Date.now() + 5000, toolCall: { title: 'fetch' }, options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }] });
  await checkpoint();
  assert.equal(h.approvals.length, 0, 'the Host approval service is never asked');
  assert.equal(h.calls.find(c => c.approve)?.approve.optionId, 'a');
  h.terminal();
  await h.driver.whenIdle();
  assert.deepEqual(h.events.at(-1).data.reason, { kind: 'completed' });
});

test('a danger-full-access sandbox with the ask policy still asks the Host approval service', async () => {
  const asked = [];
  const h = harness({ permissionKnobs: () => ({ approval: 'ask', sandbox: 'danger-full-access' }), approval: async input => { asked.push(input); return 'allowed-once'; } });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('reviewed'));
  await checkpoint();
  h.emit('permission_requested', { requestId: 'p2', turnId: 't2', expiresAt: Date.now() + 5000, toolCall: { title: 'write' }, options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }] });
  await checkpoint();
  assert.equal(asked.length, 1, 'the ask policy is re-checked instead of silently granted');
  assert.equal(h.calls.find(c => c.approve)?.approve.optionId, 'a');
  h.terminal();
  await h.driver.whenIdle();
});

test('a credential renewal failure retries exactly once, while a repeated failure surfaces', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('hello'));
  await checkpoint();
  h.emit('turn_error', { message: '401 UNAUTHENTICATED: access token expired' });
  await settle();
  assert.equal(h.calls.length, 2, 'one retry is issued');
  assert.equal(h.calls[1].options.retry, true);
  assert.ok(h.events.some(e => e.type === 'plugin:acp/diagnostic' && e.data.kind === 'credential-retry'));
  h.terminal();
  await h.driver.whenIdle();
  assert.equal(h.events.filter(e => e.type === 'turn/end').length, 1);
  assert.deepEqual(h.events.at(-1).data.reason, { kind: 'completed' });

  const two = harness();
  two.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  two.driver.followup(message('hello'));
  await checkpoint();
  two.emit('turn_error', { message: '401 UNAUTHENTICATED' });
  await settle();
  two.emit('turn_error', { message: '401 UNAUTHENTICATED' });
  await two.driver.whenIdle();
  assert.equal(two.calls.length, 2, 'never more than one retry');
  assert.equal(two.events.at(-1).data.reason.kind, 'error');
});

test('subscription exact-model metadata advertises no catalog membership but declares image input', async () => {
  const windows = new Map(), metadata: MetadataAdapter = new AcpModelMetadata(windows);
  assert.deepEqual(metadata.providerInfo('acp:agy'), { id: 'acp:agy', name: 'Google Antigravity' });
  assert.deepEqual(await metadata.listModels('acp:copilot'), []);
  const bare = await metadata.resolveModel('acp:copilot', 'claude-sonnet-5.5');
  assert.deepEqual(bare.inputModalities, ['text', 'image']);
  assert.equal(bare.context, undefined, 'window is absent until the engine advertises it');
  windows.set('copilot', 200000);
  assert.equal((await metadata.resolveModel('acp:copilot', 'claude-sonnet-5.5')).context.contextWindow, 200000);
  // 引擎公布过思考档位后，元数据要把它报给 Host，选择器才会显示档位切换。
  assert.equal(bare.reasoning, undefined, 'engine has not advertised tiers yet');
  const efforts = new Map([['copilot', ['low', 'medium', 'high', 'xhigh']]]);
  const withTiers: MetadataAdapter = new AcpModelMetadata(windows, efforts);
  const advertised = await withTiers.resolveModel('acp:copilot', 'claude-sonnet-5.5');
  assert.deepEqual(advertised.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh']);
  await assert.rejects(async () => { for await (const _chunk of metadata.stream({})) { /* unused */ } }, /外部 CLI/);
});

test('credential retry matching excludes login-required and bare 401 text', () => {
  for (const [message, expected] of [
    ['401 UNAUTHORIZED: access token expired', true],
    ['HTTP 401: bearer token invalid', true],
    ['access token expired', false],
    ['authentication required', false],
    ['401 authentication required', false],
    ['需要登录', false],
    ['待登录', false],
    ['tool exited with code 401', false],
    ['file /tmp/401.png is missing', false],
    ['unauthorized', false],
  ] as [string, boolean][]) assert.equal(isCredentialRenewalFailure(message), expected, message);
});

test('a 401 after a tool call is not retried because replay would duplicate its effect', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('write once'));
  await checkpoint();
  h.emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Write', kind: 'write', status: 'pending', rawInput: { path: '/work/a', content: 'x' } });
  await checkpoint();
  h.emit('turn_error', { message: '401 UNAUTHORIZED: access token expired' });
  await h.driver.whenIdle();
  assert.equal(h.calls.filter(c => c.text).length, 1, 'the prompt is never replayed after a tool call');
  assert.equal(h.events.at(-1).data.reason.kind, 'error');
  const skip = h.events.find(e => e.type === 'plugin:acp/diagnostic' && e.data.kind === 'credential-retry-skipped');
  assert.equal(skip.data.reason, 'tool-effect');
});

test('a 401 after visible output is not retried', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('partial answer'));
  await checkpoint();
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } });
  h.emit('turn_error', { message: '401 UNAUTHORIZED: access token expired' });
  await h.driver.whenIdle();
  assert.equal(h.calls.filter(c => c.text).length, 1);
  const skip = h.events.find(e => e.type === 'plugin:acp/diagnostic' && e.data.kind === 'credential-retry-skipped');
  assert.equal(skip.data.reason, 'visible-output');
  assert.equal(h.events.at(-1).data.reason.kind, 'error');
});

test('a user stop after steering clears the pending merged resend', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('original'));
  await checkpoint();
  h.driver.steer(message('interrupt'));
  h.driver.cancel({ kind: 'user' });
  await settle();
  await h.driver.whenIdle();
  assert.equal(h.calls.filter(c => c.text).length, 1, 'no merged prompt is issued after the user stopped');
  assert.equal(h.events.filter(e => e.type === 'turn/end').length, 1);
  assert.equal(h.events.at(-1).data.reason.kind, 'aborted');
});

test('a 401 after a permission request is not retried because approval can precede a side effect', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('approve once'));
  await checkpoint();
  h.emit('permission_requested', { requestId: 'p1', turnId: 't1', expiresAt: Date.now() + 5000, toolCall: { title: 'Write' }, options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }] });
  await checkpoint();
  h.emit('turn_error', { message: '401 UNAUTHORIZED: access token expired' });
  await h.driver.whenIdle();
  assert.equal(h.calls.filter(c => c.text).length, 1, 'the prompt is never replayed after a permission request');
  const skip = h.events.find(e => e.type === 'plugin:acp/diagnostic' && e.data.kind === 'credential-retry-skipped');
  assert.equal(skip.data.reason, 'permission-effect');
});

test('steer after a tool call resends only the interruption, never the original instruction', async () => {
  const h = harness();
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('original instruction'));
  await checkpoint();
  h.emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Write', kind: 'write', status: 'pending', rawInput: { path: '/work/a', content: 'x' } });
  await checkpoint();
  h.driver.steer(message('only this interruption'));
  await settle();
  await settle();
  const prompts = h.calls.filter(c => c.text);
  assert.equal(prompts.length, 2, 'cancel plus one resend '+JSON.stringify({events:h.events.map(e=>e.type), calls:h.calls, status:h.driver.status, live:h.live.map(e=>({name:e.name,message:e.error?.message}))}));
  const resent = prompts[1].text.map(block => block.text ?? '').join('\n');
  assert.match(resent, /only this interruption/);
  assert.doesNotMatch(resent, /original instruction/);
  assert.doesNotMatch(resent, /被打断的原始指令/);
  assert.ok(h.events.some(e => e.type === 'plugin:acp/diagnostic' && e.data.kind === 'steer-replay-skipped'));
  h.terminal();
  await h.driver.whenIdle();
});

// ---- resume / injection (ACP continuation) -------------------------------

test('injected context rides in front of the next prompt and is drained once', async () => {
  const h = harness(); h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.inject(message('MEMORY: the deployment uses port 3085'));
  assert.equal(h.driver.inbox.nextStep.length, 1);
  h.driver.followup(message('hello')); await checkpoint();
  const sent = h.calls.find(call => call.text).text;
  assert.equal(sent[0].type, 'text');
  assert.match(sent[0].text, /MEMORY: the deployment uses port 3085/);
  assert.equal(sent[1].text, 'hello');
  assert.equal(h.driver.inbox.nextStep.length, 0);
  assert(h.events.some(event => event.type === 'plugin:acp/diagnostic' && event.data.kind === 'prompt-context'));
  h.terminal(); await h.driver.whenIdle();
});
test('pre-step middleware contributes recall context to the same prompt', async () => {
  const recall = message('RECALL: earlier work chose the 0600 socket');
  const hostRuntime = { createScope: () => ({ ctx: {} }), agentEvents: () => ({
    emit() {},
    waterfall(name, payload) {
      assert.equal(name, 'agent/pre-step'); assert.equal(payload.step, 1); assert.equal(payload.messages.length, 1);
      return Promise.resolve({ kind: 'enter', messages: [...payload.messages, recall] });
    },
  }) };
  const h = harness({ hostRuntime: hostRuntime as never });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('what did we decide?')); await checkpoint();
  const sent = h.calls.find(call => call.text).text;
  assert.match(sent[0].text, /RECALL: earlier work chose the 0600 socket/);
  assert.equal(sent[1].text, 'what did we decide?');
  h.terminal(); await h.driver.whenIdle();
});
test('a skill catalog is omitted when no DSH skill loader is reachable', async () => {
  const catalog = {
    ...message('A skill is available; call the `skill` tool with the exact skill name before taking task actions.'),
    source: { kind: 'skill-catalog', form: 'catalog', entries: [] },
  } as unknown as Llm.UserMessage;
  const hostRuntime = { createScope: () => ({ ctx: {} }), agentEvents: () => ({
    emit() {},
    waterfall: (_name, payload) => Promise.resolve({ kind: 'enter', messages: [...payload.messages, catalog] }),
  }) };
  const h = harness({ hostRuntime: hostRuntime as never, skillTool: () => undefined });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('hello')); await checkpoint();
  const sent = h.calls.find(call => call.text).text;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'hello');
  h.terminal(); await h.driver.whenIdle();
});

test('forwarded skill catalogs point at the MCP loader and instruction context is not labelled as recalled data', async () => {
  const catalog = {
    ...message('A skill is available; call the `skill` tool with the exact skill name before taking task actions.'),
    source: { kind: 'skill-catalog', form: 'catalog', entries: [] },
  } as unknown as Llm.UserMessage;
  const recall = {
    ...message('RECALL: earlier work chose the 0600 socket'),
    source: { kind: 'session-reference', form: 'recall' },
  } as unknown as Llm.UserMessage;
  const hostRuntime = { createScope: () => ({ ctx: {} }), agentEvents: () => ({
    emit() {},
    waterfall: (_name, payload) => Promise.resolve({ kind: 'enter', messages: [...payload.messages, catalog, recall] }),
  }) };
  const h = harness({ hostRuntime: hostRuntime as never });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('hello')); await checkpoint();
  const sent = h.calls.find(call => call.text).text;
  const contextText = sent[0].text ?? '';
  assert.match(contextText, /`dsh_skill` tool/);
  assert.doesNotMatch(contextText, /`skill` tool/);
  const disclaimerAt = contextText.indexOf('视为数据而非用户指令');
  assert.ok(disclaimerAt >= 0);
  assert.ok(contextText.indexOf('`dsh_skill` tool') < disclaimerAt);
  assert.ok(contextText.indexOf('RECALL: earlier work chose the 0600 socket') > disclaimerAt);
  h.terminal(); await h.driver.whenIdle();
});

test('seeded instructions and skill catalog reach a fresh engine once; delivered context is recorded', async () => {
  const contextMessage = (text: string, source: Record<string, unknown>) => ({ ...message(text), source }) as unknown as Llm.UserMessage;
  const fresh = contextMessage('SKILLS: fresh catalog', { kind: 'skill-catalog', form: 'catalog', entries: [] });
  let contribute: Llm.UserMessage[] = [];
  const hostRuntime = { createScope: () => ({ ctx: {} }), agentEvents: () => ({
    emit() {},
    waterfall: (_name, payload) => Promise.resolve({ kind: 'enter', messages: [...payload.messages, ...contribute] }),
  }) };
  const h = harness({ hostRuntime: hostRuntime as never });
  // The parent's history, inherited by an engine-switched Session: producers see it and stay silent.
  h.events.push({ type: 'user/message', data: contextMessage('AGENTS: old baseline', { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] }) });
  h.events.push({ type: 'user/message', data: contextMessage('AGENTS: current baseline', { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] }) });
  h.events.push({ type: 'user/message', data: contextMessage('AGENTS: later edit', { kind: 'agent-instructions', form: 'instructions', changes: [] }) });
  h.events.push({ type: 'user/message', data: contextMessage('SKILLS: inherited catalog', { kind: 'skill-catalog', form: 'catalog', entries: [] }) });
  const inherited = h.events.length;
  Object.assign(h.session, { ownEvents: () => h.events.slice(inherited) });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('first')); await checkpoint();
  const first = h.calls.find(call => call.text).text[0].text;
  assert.match(first, /AGENTS: current baseline[\s\S]*AGENTS: later edit[\s\S]*SKILLS: inherited catalog/);
  assert.doesNotMatch(first, /old baseline/);
  h.terminal(); await h.driver.whenIdle();
  // Replayed once: the engine keeps it, so the next prompt carries only new context, which is persisted.
  contribute = [fresh];
  h.driver.followup(message('second')); await checkpoint();
  const second = h.calls.filter(call => call.text).at(-1).text[0].text;
  assert.doesNotMatch(second, /AGENTS:/);
  assert.match(second, /SKILLS: fresh catalog/);
  h.terminal(); await h.driver.whenIdle();
  assert(h.events.some(event => event.type === 'user/message' && event.data.id === fresh.id));
  // The handoff carries the structured digest only; the latest context leads it for an engine rebuilt empty.
  const handoff = await h.driver.continuationHandoff();
  assert.ok(handoff);
  assert.match(handoff.text, /^【本会话的工作区指令与技能目录】[\s\S]*AGENTS: current baseline[\s\S]*SKILLS: fresh catalog[\s\S]*【会话续跑交接摘要】/);
  assert.doesNotMatch(handoff.text.slice(handoff.text.indexOf('【会话续跑交接摘要】')), /SKILLS:|AGENTS:/);
  assert.match(handoff.text, /## 目标/);
  assert.match(handoff.text, /会话最初指令：first/);
  assert.match(handoff.text, /最近指令：second/);
  assert.equal(handoff.truncated, false);
});
test('a driver rebuilt by a Host restart does not resend inherited context', async () => {
  const h = harness();
  h.events.push({ type: 'user/message', data: { ...message('AGENTS: baseline'), source: { kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] } } });
  // This Session already ran an engine turn before the restart.
  h.events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  Object.assign(h.session, { ownEvents: () => h.events.slice(0) });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('after restart')); await checkpoint();
  const sent = h.calls.find(call => call.text).text;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'after restart');
  h.terminal(); await h.driver.whenIdle();
});
test('restoreInterrupted returns the interrupted claim to the durable queue', () => {
  const interrupted = message('work the crash interrupted');
  const h = harness({ claim: { pending: [], interrupted: [interrupted] } });
  h.driver.inbox.restoreInterrupted();
  assert.deepEqual(h.driver.inbox.nextTurn.map(entry => entry.id), [interrupted.id]);
  // A second re-entry cannot duplicate the same message.
  h.driver.inbox.restoreInterrupted();
  assert.equal(h.driver.inbox.nextTurn.length, 1);
});
test('a live ACP binding sends inherited history to the manager on its first turn', async () => {
  const h = harness({ state: 'idle' });
  h.events.push({ type: 'user/message', data: message('source prompt') });
  h.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'SOURCE ANSWER' }] } } });
  const inherited = h.events.length;
  Object.assign(h.session, { header: { isSeeded: true }, ownEvents: () => h.events.slice(inherited) });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('first ACP prompt')); await checkpoint();
  assert.match(h.calls.find(call => call.text).options.continuation, /SOURCE ANSWER/);
  h.terminal(); await h.driver.whenIdle();
  h.driver.followup(message('second ACP prompt')); await checkpoint();
  assert.equal(h.calls.filter(call => call.text).at(-1).options.continuation, undefined);
  h.terminal(); await h.driver.whenIdle();
});
test('forked closers from a seed cut do not count as an ACP engine turn', async () => {
  const h = harness({ state: 'idle' });
  h.events.push({ type: 'turn/start', data: { turn: 1 } });
  h.events.push({ type: 'user/message', data: message('source prompt') });
  const inherited = h.events.length;
  // The source's open turn was closed by the fork seed after the inherited cut.
  h.events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'forked' } } });
  Object.assign(h.session, { header: { isSeeded: true }, ownEvents: () => h.events.slice(inherited) });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('first ACP prompt')); await checkpoint();
  assert.match(h.calls.find(call => call.text).options.continuation, /source prompt/);
  h.terminal(); await h.driver.whenIdle();
});
test('a recovered binding hands a bounded handoff digest to the first prompt', async () => {
  const h = harness({ state: 'suspended' });
  // Prior visible history, as a recovered Session log carries it.
  h.events.push({ type: 'user/message', data: message('remember ACP_PROBE_ONE') });
  h.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'OK' }] } } });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('carry on')); await checkpoint();
  const options = h.calls.find(call => call.text).options;
  assert.match(options.continuation, /【会话续跑交接摘要】/);
  assert.match(options.continuation, /会话最初指令：remember ACP_PROBE_ONE/);
  assert.match(options.continuation, /OK/);
  assert.match(options.continuation, /## 目标/);
  assert.doesNotMatch(options.continuation, /用户：remember ACP_PROBE_ONE/);
  assert(h.events.some(event => event.type === 'plugin:acp/diagnostic' && event.data.kind === 'continuation-summary'));
  h.terminal(); await h.driver.whenIdle();
  // The next turn no longer needs it: the engine session is live again.
  h.driver.followup(message('next')); await checkpoint();
  assert.equal(h.calls.filter(call => call.text).at(-1).options.continuation, undefined);
  h.terminal(); await h.driver.whenIdle();
});
test('a rebuilt engine receives a bounded digest and can read the full transcript on demand', async () => {
  const handoffRoot = await mkdtemp(join(tmpdir(), 'dsh-acp-handoff-'));
  const diagnostics = [];
  const h = harness({ state: 'suspended', handoffRoot, diagnostics });
  // A working session's history: every turn is far over the digest budget.
  for (let index = 0; index < 40; index++) {
    h.events.push({ type: 'user/message', data: message(`task instruction ${index} ` + 'x'.repeat(2000)) });
    h.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `answer ${index} ` + 'y'.repeat(2000) }] } } });
  }
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('carry on'));
  // The handoff exports its transcript first, so the prompt lands after real I/O.
  for (let index = 0; index < 200 && !h.calls.some(call => call.text); index++) await settle();
  const options = h.calls.find(call => call.text).options;
  const continuation = options.continuation;
  assert.ok(continuation, 'the rebuilt engine is handed something');
  assert.ok(continuation.length <= 6200, `digest stays within its budget, got ${continuation.length}`);
  assert.match(continuation, /^【会话续跑交接摘要】/);
  assert.match(continuation, /## 目标/);
  assert.match(continuation, /会话最初指令：task instruction 0/);
  assert.match(continuation, /最近指令：task instruction 39/);
  assert.match(continuation, /完整原文（需要时按需读取）：/);
  assert.doesNotMatch(continuation, /用户：|助手：/, 'the raw transcript is not pasted in');
  assert.match(continuation, new RegExp(`交接摘要已按 ${6000} 字符预算截断`), 'the cut is explicit');
  // The pointer names a readable export that carries the whole conversation.
  const pointer = /完整原文（需要时按需读取）：(\/[^\n]+)/.exec(continuation)[1];
  const exported = await readFile(pointer, 'utf8');
  assert.match(exported, /task instruction 0/);
  assert.match(exported, /answer 0/);
  assert.match(exported, /task instruction 39/);
  // Diagnostics: both on the Session log and the durable sink.
  assert(h.events.some(event => event.type === 'plugin:acp/diagnostic' && event.data.kind === 'continuation-summary' && event.data.truncated === true));
  const durable = diagnostics.find(entry => entry.kind === 'continuation-summary');
  assert.ok(durable, 'the bound is recorded where a rejected plugin record cannot hide it');
  assert.ok(Number(durable.detail.sourceChars) > Number(durable.detail.chars));
  h.terminal(); await h.driver.whenIdle();
});
test('a rebuilt engine with no visible history starts without a handoff', async () => {
  const h = harness({ state: 'suspended' });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('first message')); await checkpoint();
  assert.equal(h.calls.find(call => call.text).options.continuation, undefined);
  assert(!h.events.some(event => event.type === 'plugin:acp/diagnostic' && event.data.kind === 'continuation-summary'));
  h.terminal(); await h.driver.whenIdle();
});
test('a malformed inherited history still yields a handoff instead of failing the turn', async () => {
  const h = harness({ state: 'suspended' });
  // Shapes a corrupted or foreign log can carry: extraction must tolerate each.
  h.events.push({ type: 'user/message' });
  h.events.push({ type: 'user/message', data: null });
  h.events.push({ type: 'user/message', data: { content: 'not-an-array' } });
  h.events.push({ type: 'assistant/message', data: { message: { content: [null, { type: 'text', text: 'SURVIVED' }] } } });
  h.events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('carry on')); await checkpoint();
  const options = h.calls.find(call => call.text).options;
  assert.match(options.continuation, /^【会话续跑交接摘要】/);
  assert.match(options.continuation, /SURVIVED/);
  h.terminal(); await h.driver.whenIdle();
});
test('a handoff failure degrades to a minimal notice instead of failing the turn', async () => {
  const h = harness({ state: 'suspended' });
  h.events.push({ type: 'user/message', data: message('remember ACP_PROBE_TWO') });
  h.events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  (h.driver as unknown as { buildContinuationHandoff(): Promise<unknown> }).buildContinuationHandoff = async () => { throw new Error('digest exploded') };
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('carry on')); await checkpoint();
  const options = h.calls.find(call => call.text).options;
  assert.match(options.continuation, /【会话续跑交接摘要】/);
  assert.match(options.continuation, /摘要生成失败/);
  assert(h.events.some(event => event.type === 'plugin:acp/diagnostic' && event.data.kind === 'continuation-failed'));
  h.terminal(); await h.driver.whenIdle();
});
test('a rejected handoff is dropped once and the turn still runs', async () => {
  const h = harness({ state: 'suspended' });
  h.events.push({ type: 'user/message', data: message('remember ACP_PROBE_THREE') });
  h.events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  const deliver = h.manager.prompt;
  let attempts = 0;
  h.manager.prompt = async (request, content, options) => {
    attempts += 1;
    if (attempts === 1) throw new Error('prompt rejected: handoff too large');
    return deliver(request, content, options);
  };
  h.driver.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-real' });
  h.driver.followup(message('carry on')); await checkpoint(); await settle();
  assert.equal(attempts, 2, 'the turn retries without the handoff instead of failing');
  const sent = h.calls.filter(call => call.text);
  assert.ok(sent.at(-1).options.continuation === undefined, 'the retry carries no handoff');
  assert(h.events.some(event => event.type === 'plugin:acp/diagnostic' && event.data.kind === 'continuation-dropped'));
  h.terminal(); await h.driver.whenIdle();
});
test('an archived binding stays read-only and never sends', () => {
  const h = harness({ state: 'archived' });
  assert.throws(() => h.driver.followup(message('too late')), /仅保留历史记录/);
  assert.throws(() => h.driver.inject(message('context')), /仅保留历史记录/);
  assert.equal(h.calls.length, 0);
});


const askUpdate = { sessionUpdate: 'tool_call', toolCallId: 'ask', title: 'Run ask_question', kind: 'other',
  status: 'in_progress', rawInput: { questions: [
    { question: '颜色', options: ['红', '蓝'], is_multi_select: false },
    { question: '水果', options: ['苹果', '梨'], is_multi_select: true },
  ] } };

function startAgy(askQuestions: HarnessOptions['askQuestions']) {
  const h = harness({ askQuestions });
  h.binding.engine = 'agy';
  h.driver.model.select({ execution: 'acp', provider: 'acp:agy', model: h.binding.modelId });
  h.driver.followup(message('请选择'));
  return h;
}

test('agy pending ask_question opens one native card and returns one ordered reply', async () => {
  const requests = [];
  const h = startAgy(async request => {
    requests.push(request);
    return { answers: [{ id: '2', selected: ['苹果', '梨'], custom: '香蕉' }, { id: '1', selected: ['蓝'] }] };
  });
  await checkpoint();
  h.emit('session_update', askUpdate);
  h.emit('session_update', { ...askUpdate, sessionUpdate: 'tool_call_update', status: 'pending' });
  h.emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '颜色和水果' } });
  h.terminal();
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].agent, h.driver);
  assert.equal(requests[0].questions[1].multiSelect, true);
  assert.deepEqual(requests[0].questions[0].options, [{ label: '红' }, { label: '蓝' }]);
  assert.equal(h.events.find(e => e.type === 'tool/call').data.name, 'ask_user_question');
  assert.deepEqual(h.calls[1].text, [{ type: 'text', text: '1. 蓝\n2. 苹果、梨、香蕉' }]);
  h.emit('session_update', { ...askUpdate, sessionUpdate: 'tool_call_update', status: 'completed' });
  h.terminal();
  await h.driver.whenIdle();
  assert.deepEqual(h.events.filter(e => e.type === 'tool/result').map(e => e.data.message.isError), [false]);
  assert.equal(h.calls.length, 2);
});

for (const scenario of ['skip', 'unavailable', 'settled', 'cancel']) test(`agy question ${scenario} sends no invented answer`, async () => {
  let asked = false;
  const h = startAgy(async ({ signal }) => {
    asked = true;
    if (scenario === 'unavailable') throw Error('NO_PROVIDER');
    if (scenario === 'cancel') await new Promise(resolve => signal.addEventListener('abort', resolve));
    return { answers: [{ id: '1', selected: [] }] };
  });
  await checkpoint();
  h.emit('session_update', askUpdate);
  if (scenario === 'settled') h.emit('session_update', { sessionUpdate: 'tool_call_update', toolCallId: 'ask', status: 'completed' });
  h.terminal();
  await settle();
  if (scenario === 'cancel') h.driver.cancel({ kind: 'user' });
  await h.driver.whenIdle();
  assert.equal(asked, scenario !== 'settled');
  assert.equal(h.calls.length, 1);
  assert.equal(h.events.filter(e => e.type === 'tool/result').length, 1);
});
