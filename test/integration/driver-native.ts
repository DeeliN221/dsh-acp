import assert from 'node:assert/strict';
import {
  AssistantStreamAccumulator, BlockAssembler, createAssistantMessage, createToolResultMessage,
} from '@deepseek-ai/dsh-llm';
import type { ImageBlock, MessageId, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId, SurfaceIntent } from '@deepseek-ai/dsh-session';
import {
  AcpAgentDriver, acpPromptContent, normalizeTurnUsage, readUserMessage, validatePromptContent,
} from '../../src/acp-driver.ts';
import type { AcpBinding, AcpDriverDependencies, AcpManagerEvent, AcpManagerFacade, AcpSessionPort } from '../../src/acp-driver.ts';
import { AcpModelMetadata } from '../../src/mainchat-host.ts';

const binding: AcpBinding = { id: 'b1', dshSessionId: 's1', engine: 'copilot', modelId: 'claude-sonnet-5.5', displayName: 'Claude Sonnet 5.5', userId: 'owner', device: 'device' };
const imageBinding: AcpBinding = { ...binding, initialize: { agentCapabilities: { promptCapabilities: { image: true } } } };
const IMAGE: ImageBlock = { type: 'image', attachment: { attachmentId: 'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'image.png' } };

/**
 * One line in the fake Session log. Every append type carries a different
 * payload and the fixture replays exactly what the driver wrote, so `data`
 * stays untyped here; each numbered case below asserts the fields it reads back.
 */
interface FixtureEvent {
  type: string;
  data: any;
  seq?: number;
  time?: number;
}

/** The fixture Host dependencies a case may override; the rest keep their defaults. */
interface FixtureOptions {
  readonly events?: readonly FixtureEvent[];
  readonly manager?: AcpManagerFacade;
  readonly approval?: AcpDriverDependencies['requestApproval'];
  readonly readImage?: AcpDriverDependencies['readImage'];
  readonly current?: AcpBinding;
}

/** One manager notification the fake engine pushes: the wire type plus its wire payload. */
type FixtureEmit = (type: string, data: unknown) => void;

/** The fake Host one case drives: the driver plus every recorder it wrote into. */
type DriverFixture = ReturnType<typeof makeDriver>;

/**
 * Push one wire notification to every subscriber the driver registered. The fake
 * engine speaks the manager's wire vocabulary, so the event envelope is asserted
 * once here instead of in every case.
 */
function notify(listeners: ReadonlySet<(event: AcpManagerEvent) => void>, type: string, data: unknown): void {
  for (const listener of listeners) listener({ id: binding.id, type, data } as AcpManagerEvent);
}

function makeDriver({ events: seed = [], manager, approval, readImage, current = binding }: FixtureOptions = {}) {
  const events: FixtureEvent[] = [...seed];
  const listeners = new Set<(event: AcpManagerEvent) => void>();
  const approvals = [];
  const prompts = [];
  const records = [];
  const cancels = [];
  const state = { 'next-turn': [], 'next-step': [] };
  // The core Session port is generic over its event map; this fake records
  // whatever the driver appends, so it is asserted once at this boundary.
  const session = {
    append(type: string, data: FixtureEvent['data'], options?: SurfaceIntent) {
      const event = { type, data, seq: events.length + 1, time: Date.now(), ...(options ?? {}) };
      events.push(event);
      // Minimal inbox projection so the driver observes its own splices.
      if (type === 'agent/inbox/spliced') {
        state[data.target] = state[data.target].toSpliced(data.start, data.removedCount ?? 0, ...data.inserted);
      }
      return event;
    },
    snapshotEvents: () => events,
    ownEvents: () => events,
  } as unknown as AcpSessionPort;
  const driver = new AcpAgentDriver({
    id: 's1' as SessionId,
    session,
    options: { provider: 'acp:copilot', model: 'claude-sonnet-5.5' },
    lastTurn: 0,
    projections: {
      inbox: () => state,
      modelSelection: () => ({ lastUsed: { execution: 'acp', provider: 'acp:copilot', model: 'claude-sonnet-5.5' } }),
    },
    runtime: {
      createScope: () => ({ ctx: {} }),
      agentEvents: () => ({ emit() {} }),
    },
  }, {
    lookupBinding: () => current,
    subscribe: (_binding, listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    releaseBinding: async () => {},
    requestApproval: approval ?? (async () => 'allowed-once'),
    readImage,
    manager: manager ?? {
      prompt: async (_request, content, options) => { prompts.push({ content, options }); return {}; },
      snapshot: async () => ({ acpSessionId: 'acp-1' }),
      approve: async args => { approvals.push(args); return { ok: true }; },
      cancel: async args => { cancels.push(args); return { ok: true }; },
      waitForTurn: async () => {},
    },
    runtime: {
      AssistantStreamAccumulator, BlockAssembler, createAssistantMessage, createToolResultMessage,
      appendPluginRecord: (_session, type, data) => { records.push({ type, data }); },
    },
  });
  if (!manager) {
    // The default manager reports every issued prompt for assertions.
    const prompt = driver.dependencies.manager.prompt;
    driver.dependencies.manager.prompt = async (...args) => { const value = await prompt(...args); return value; };
  }
  return { driver, events, listeners, approvals, prompts, records, cancels, state };
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10));
const textMessage = (id: string, text: string): UserMessage => ({ id: id as MessageId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

/** One scripted turn: the seed and overrides the case starts its driver from. */
interface TurnOptions {
  readonly seed?: readonly FixtureEvent[];
  readonly approval?: AcpDriverDependencies['requestApproval'];
  readonly current?: AcpBinding;
  readonly script: (emit: FixtureEmit) => Promise<void>;
}

async function runTurn({ seed, approval, script, current }: TurnOptions): Promise<DriverFixture> {
  const ctx = makeDriver({ events: seed, approval, current });
  const signal = new AbortController().signal;
  ctx.driver.send(textMessage('m1', '列出目录'), 'next-turn', false);
  const turn = ctx.driver.turn(signal);
  const emit: FixtureEmit = (type, data) => notify(ctx.listeners, type, data);
  await tick();
  await script(emit);
  await turn;
  return ctx;
}

/** Drive the full wake loop so steering and retries can span turns. */
interface WakeOptions {
  readonly seed?: readonly FixtureEvent[];
  readonly current?: AcpBinding;
  readonly before?: (ctx: DriverFixture, emit: FixtureEmit) => Promise<void>;
}

async function runWake({ seed = [], current, before }: WakeOptions): Promise<DriverFixture> {
  const ctx = makeDriver({ events: seed, current });
  const emit: FixtureEmit = (type, data) => notify(ctx.listeners, type, data);
  if (before) await before(ctx, emit);
  return ctx;
}

const usageOf = (events: readonly FixtureEvent[]) => events
  .filter(e => e.type === 'assistant/message' && e.data.usage)
  .reduce((total, e) => ({
    inputTokens: total.inputTokens + e.data.usage.inputTokens,
    outputTokens: total.outputTokens + e.data.usage.outputTokens,
    totalTokens: total.totalTokens + e.data.usage.totalTokens,
  }), { inputTokens: 0, outputTokens: 0, totalTokens: 0 });

// 1. Tool call interleaves with text and becomes native rows.
{
  const { events, approvals } = await runTurn({
    seed: [{ type: 'approval/policy', data: { policy: 'never' } }, { type: 'sandbox/mode', data: { mode: 'danger-full-access' } }],
    approval: async () => 'allowed-once',
    script: async emit => {
      emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先看看。' } });
      emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'c1', title: '列出目录', kind: 'execute', status: 'pending', rawInput: { command: 'ls -la', description: 'List files' } });
      emit('session_update', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] });
      emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成。' } });
      emit('turn_finished', { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedReadTokens: 3, thoughtTokens: 1 } });
    },
  });
  const types = events.map(e => e.type);
  console.log('types', types.join(' '));
  const call = events.find(e => e.type === 'tool/call');
  assert.equal(call.data.name, 'bash');
  assert.deepEqual(JSON.parse(call.data.arguments), { command: 'ls -la', description: 'List files' });
  const result = events.find(e => e.type === 'tool/result');
  assert.equal(result.data.message.toolCallId, 'c1');
  assert.equal(result.data.message.content[0].text, 'a.txt');
  // Order: first assistant message settles before the call, the reply is a later step.
  const firstAssistant = types.indexOf('assistant/message');
  assert.ok(firstAssistant < types.indexOf('tool/call'));
  assert.ok(types.indexOf('tool/call') < types.indexOf('tool/result'));
  const secondAssistant = types.lastIndexOf('assistant/message');
  assert.ok(secondAssistant > types.indexOf('tool/result'));
  // Every attempt settles with a usage sample and the turn total stays exact, so
  // the client's per-turn panel and decode rate both have bounded playback.
  const totals = usageOf(events);
  assert.deepEqual(totals, { inputTokens: 10, outputTokens: 2, totalTokens: 12 });
  assert.equal(approvals.length, 0);
  assert.equal(events.at(-1).type, 'turn/end');
  assert.deepEqual(events.at(-1).data.reason, { kind: 'completed' });
}

// 2. A granted preset answers the CLI without a user prompt.
{
  const { approvals } = await runTurn({
    seed: [{ type: 'approval/policy', data: { policy: 'never' } }],
    approval: async () => { throw new Error('must not ask'); },
    script: async emit => {
      emit('permission_requested', { requestId: 'p1', turnId: 't1', options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }], toolCall: { title: 'fetch', rawInput: {} } });
      emit('turn_finished', { stopReason: 'end_turn' });
    },
  });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].optionId, 'a');
}

// 3. An asking preset prompts; a broken answerer only rejects the call.
{
  const { approvals, events } = await runTurn({
    seed: [{ type: 'approval/policy', data: { policy: 'ask' } }, { type: 'sandbox/mode', data: { mode: 'workspace-write' } }],
    approval: async () => { throw new Error('answerer bridge failed'); },
    script: async emit => {
      emit('permission_requested', { requestId: 'p2', turnId: 't2', options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }], toolCall: { title: 'fetch', rawInput: {} } });
      await tick();
      emit('turn_finished', { stopReason: 'end_turn' });
    },
  });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].optionId, 'r');
  assert.deepEqual(events.at(-1).data.reason, { kind: 'completed' });
}

// 4. A CLI-side cancellation is the user's stop, not a completed turn.
{
  const { events } = await runTurn({
    seed: [{ type: 'approval/policy', data: { policy: 'never' } }],
    script: async emit => {
      emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '部分' } });
      emit('turn_finished', { stopReason: 'cancelled' });
    },
  });
  const end = events.at(-1);
  assert.equal(end.type, 'turn/end');
  assert.deepEqual(end.data.reason, { kind: 'aborted', reason: { kind: 'user' } });
  const assistant = events.find(e => e.type === 'assistant/message');
  assert.equal(assistant.data.interrupted, true);
}

// 5. Image input reaches the engine as an ACP image block.
{
  const { prompts } = await runTurn({
    current: imageBinding,
    script: async emit => { emit('turn_finished', { stopReason: 'end_turn' }); },
    seed: [],
  });
  const message: UserMessage = { id: 'img-1' as MessageId, role: 'user', content: [{ type: 'text', text: '看图' }, IMAGE], source: { kind: 'user' } };
  const blocks = await acpPromptContent(message, { readImage: async () => ({ data: 'QUJD', mimeType: 'image/png' }), images: true });
  assert.deepEqual(blocks, [{ type: 'text', text: '看图' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }]);
  await assert.rejects(() => acpPromptContent(message, { readImage: async () => ({ data: 'QUJD', mimeType: 'image/png' }), images: false }), /未声明图片输入能力/);
  await assert.rejects(() => acpPromptContent(message, { images: true }), /图片附件读取不可用/);
  assert.equal(readUserMessage(message).images.length, 1);
  // Host policy mirrors the driver rule and rejects unsupported blocks.
  validatePromptContent([{ type: 'text', text: '看图' }, { type: 'image', mediaType: 'image/png', data: 'QUJD' }], { images: true });
  validatePromptContent([{ type: 'text', text: '看图' }, IMAGE], { images: true });
  validatePromptContent([{ type: 'text', text: '看文件' }, { type: 'file', attachment: { attachmentId: 'sha256:1234567890abcdef', name: 'doc.pdf', bytes: 1024 } }], { images: false });
  assert.throws(() => validatePromptContent([{ type: 'text', text: '看图' }, { type: 'image', mediaType: 'image/tiff', data: 'QUJD' }], { images: true }), /图片格式不受支持/);
  assert.throws(() => validatePromptContent([{ type: 'text', text: '看图' }, { type: 'file', attachment: {} }], { images: true }), /消息格式无效/);
  assert.throws(() => validatePromptContent([{ type: 'text', text: '看图' }, { type: 'audio' }], { images: true }), /仅支持文字、图片与文件附件/);
  assert.throws(() => validatePromptContent([{ type: 'image', mediaType: 'image/png', data: 'QUJD' }], { images: false }), /未声明图片输入能力/);
  assert.deepEqual(prompts.map(p => p.content), [[{ type: 'text', text: '列出目录' }]]);

  // End to end through the driver: the engine receives an image block, and a
  // binding whose engine never declared image input refuses before any RPC.
  const imageCtx = makeDriver({ current: imageBinding, readImage: async () => ({ data: 'QUJD', mimeType: 'image/png' }) });
  const signal = new AbortController().signal;
  imageCtx.driver.send({ id: 'img-2' as MessageId, role: 'user', content: [{ type: 'image', attachment: IMAGE.attachment }, { type: 'text', text: '这张图' }], source: { kind: 'user' } }, 'next-turn', false);
  const imageTurn = imageCtx.driver.turn(signal);
  await tick();
  notify(imageCtx.listeners, 'turn_finished', { stopReason: 'end_turn' });
  await imageTurn;
  assert.deepEqual(imageCtx.prompts[0].content, [{ type: 'text', text: '这张图' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }]);

  const blindCtx = makeDriver({ readImage: async () => ({ data: 'QUJD', mimeType: 'image/png' }) });
  blindCtx.driver.send({ id: 'img-3' as MessageId, role: 'user', content: [{ type: 'image', attachment: IMAGE.attachment }], source: { kind: 'user' } }, 'next-turn', false);
  await assert.rejects(() => blindCtx.driver.turn(new AbortController().signal), /未声明图片输入能力/);
  assert.equal(blindCtx.prompts.length, 0, 'no prompt is sent without declared capability');
}

// 6. Steering cancels the active turn and resends one merged instruction.
{
  const seen = [];
  const ctx = makeDriver();
  const native = ctx.driver.dependencies.manager.prompt;
  ctx.driver.dependencies.manager.prompt = async (...args) => { seen.push(args); return native(...args); };
  const emit: FixtureEmit = (type, data) => notify(ctx.listeners, type, data);
  ctx.driver.send(textMessage('m1', '把侧栏改成图标'), 'next-turn', true);
  await tick();
  assert.equal(seen.length, 1, 'first prompt issued');
  ctx.driver.steer(textMessage('m2', '等等，先保留文字'));
  await tick();
  assert.equal(ctx.cancels.length, 1, 'cancel issued for the active turn');
  emit('turn_finished', { stopReason: 'cancelled' });
  await tick();
  assert.equal(seen.length, 2, 'exactly one resend');
  const merged = seen[1][1].map(block => block.text).join('\n');
  assert.match(merged, /等等，先保留文字/);
  assert.match(merged, /【被打断的原始指令】/);
  assert.match(merged, /把侧栏改成图标/);
  assert.deepEqual(seen[1][2], { retry: false });
  emit('turn_finished', { stopReason: 'end_turn' });
  await ctx.driver.whenIdle();
  assert.equal(seen.length, 2, 'no repeated resend');
  const ends = ctx.events.filter(e => e.type === 'turn/end');
  assert.equal(ends.length, 2, 'steered turn closes before the merged one');
  assert.deepEqual(ends[0].data.reason.kind, 'aborted');
  assert.deepEqual(ends[1].data.reason, { kind: 'completed' });
  // The interruption is never its own user message: the merge is what lands.
  const userMessages = ctx.events.filter(e => e.type === 'user/message');
  assert.equal(userMessages.length, 2, 'one user message per turn');
  assert.match(userMessages[1].data.content.map(b => b.text).join('\n'), /【被打断的原始指令】/);
  console.log('steer prompts', seen.length, 'cancels', ctx.cancels.length);
}

// 7. Usage keeps the turn total and feeds the context meter.
{
  const ctx = makeDriver();
  const emit: FixtureEmit = (type, data) => notify(ctx.listeners, type, data);
  const signal = new AbortController().signal;
  ctx.driver.send(textMessage('m1', '统计测试'), 'next-turn', false);
  const turn = ctx.driver.turn(signal);
  await tick();
  emit('session_update', { sessionUpdate: 'usage_update', used: 500, size: 2000 });
  emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段。' } });
  emit('session_update', { sessionUpdate: 'tool_call', toolCallId: 'c9', title: 'ls', kind: 'execute', status: 'completed', rawInput: { command: 'ls', description: 'list' } });
  emit('session_update', { sessionUpdate: 'usage_update', used: 640, size: 2000 });
  emit('session_update', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二段。' } });
  emit('turn_finished', { stopReason: 'end_turn', usage: { inputTokens: 900, outputTokens: 40, totalTokens: 940, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 } });
  await turn;
  // A window record the client's context meter reads.
  const windows = ctx.events.filter(e => e.type === 'request/context');
  assert.equal(windows.length, 1, 'one window record per turn');
  assert.deepEqual(windows[0].data, { provider: 'acp:copilot', model: 'claude-sonnet-5.5', contextWindow: 2000 });
  // Occurrence is the engine's live share, not the billing aggregate.
  const totals = usageOf(ctx.events);
  assert.equal(totals.inputTokens, 640, 'prompt side is the live context share');
  assert.equal(totals.outputTokens, 40, 'output total stays exact');
  // The audit record keeps the engine's own counters.
  const audit = ctx.records.find(r => r.data.kind === 'usage');
  assert.equal(audit.data.usage.inputTokens, 900);
  assert.equal(audit.data.context.used, 640);
  // Shared-arithmetic preview of the client percentages.
  const percent = Math.min(100, Math.round(640 / 2000 * 100));
  assert.equal(percent, 32);
  const normalized = normalizeTurnUsage({ inputTokens: 25493, outputTokens: 14, totalTokens: 25507, cachedReadTokens: 0, cachedWriteTokens: 25489 });
  assert.deepEqual({ input: normalized.inputTokens, cacheWrite: normalized.cacheWriteTokens }, { input: 4, cacheWrite: 25489 });
}

// 8. A credential renewal window is retried exactly once.
{
  const seen = [];
  const ctx = makeDriver();
  const native = ctx.driver.dependencies.manager.prompt;
  ctx.driver.dependencies.manager.prompt = async (...args) => { seen.push(args); return native(...args); };
  const emit: FixtureEmit = (type, data) => notify(ctx.listeners, type, data);
  ctx.driver.send(textMessage('m1', '你好'), 'next-turn', true);
  await tick();
  emit('turn_error', { message: '401 UNAUTHENTICATED: access token expired' });
  await tick();
  assert.equal(seen.length, 2, 'retried once');
  assert.deepEqual(seen[1][2], { retry: true });
  assert.ok(ctx.records.some(r => r.data.kind === 'credential-retry'), 'retry is recorded');
  assert.ok(!JSON.stringify(ctx.records).includes('Bearer'), 'no credential text recorded');
  emit('turn_finished', { stopReason: 'end_turn' });
  await ctx.driver.whenIdle();
  const ends = ctx.events.filter(e => e.type === 'turn/end');
  assert.equal(ends.length, 1);
  assert.deepEqual(ends[0].data.reason, { kind: 'completed' });
  assert.equal(seen.length, 2, 'successful retry issues no further prompt');
}

// 9. Two credential failures fail the turn without looping.
{
  const seen = [];
  const ctx = makeDriver();
  const native = ctx.driver.dependencies.manager.prompt;
  ctx.driver.dependencies.manager.prompt = async (...args) => { seen.push(args); return native(...args); };
  const emit: FixtureEmit = (type, data) => notify(ctx.listeners, type, data);
  ctx.driver.send(textMessage('m1', '你好'), 'next-turn', true);
  await tick();
  emit('turn_error', { message: '401 UNAUTHENTICATED' });
  await tick();
  emit('turn_error', { message: '401 UNAUTHENTICATED' });
  await ctx.driver.whenIdle();
  assert.equal(seen.length, 2, 'only one retry is ever issued');
  const ends = ctx.events.filter(e => e.type === 'turn/end');
  assert.equal(ends.at(-1).data.reason.kind, 'error', 'failure reaches the user');
}

// 10. Subscription routes answer exact-model metadata without advertising models.
{
  const windows = new Map<string, number>();
  const metadata = new AcpModelMetadata(windows);
  assert.deepEqual(metadata.providerInfo('acp:agy'), { id: 'acp:agy', name: 'Google Antigravity' });
  // The Host reaches adapters through the base contract: a provider for
  // `listModels` and a request for `stream`, both ignored by this class.
  const listModels: (provider: string) => Promise<readonly unknown[]> = metadata.listModels;
  const stream: (request: unknown) => AsyncIterable<StreamChunk> = metadata.stream;
  assert.deepEqual(await listModels('acp:copilot'), [], 'no native catalog membership');
  const bare = await metadata.resolveModel('acp:copilot', 'claude-sonnet-5.5');
  assert.deepEqual(bare.inputModalities, ['text', 'image']);
  assert.equal(bare.context, undefined, 'window absent until the engine advertises it');
  windows.set('copilot', 200000);
  const sized = await metadata.resolveModel('acp:copilot', 'claude-sonnet-5.5');
  assert.equal(sized.context.contextWindow, 200000);
  await assert.rejects(async () => { for await (const _chunk of stream({})) { /* unused */ } }, /外部 CLI/);
}

console.log('driver tests ok');
