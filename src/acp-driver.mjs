import { randomUUID } from 'node:crypto';
import { diagnosticMessage, subscriptionFailure } from './subscription-messages.mjs';
import { sessionPermission, autoAllows } from './permission-policy.mjs';
import { nativeToolName, nativeArguments, toolResultBlocks, isSettledToolCall } from './tool-map.mjs';

const COPILOT_RETRY_NOTICE = 'Info: Response was interrupted due to a server error. Retrying...';
const PROMPT_TEXT_LIMIT = 32000;
/** Raster formats the durable attachment service admits. */
export const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
/**
 * Transient credential failures the subscription CLI renews on its own: the
 * request racing the renewal window fails once with 401 and the next succeeds.
 * Matched against the redacted diagnostic text only.
 */
const AUTHN_REQUIRED = /authentication (?:is )?required|login required|not authenticated|invalid authentication|待登录|需要登录/i;
const AUTH_CONTEXT = /unauthori[sz]ed|unauthenticated|access token|bearer|credential|authentication failed|auth(?:entication)? (?:error|failed)|(?:token|credential|auth(?:entication)?)[^.]{0,32}expir/i;
/**
 * Whether one engine error is the transient credential-renewal race that is
 * safe to retry. Login-required errors are excluded first, and a bare `401`
 * outside an authentication context (a file name, a tool exit code) is not an
 * auth failure. Callers additionally require the failed attempt to have produced
 * no output and no tool call, because a retry replays the whole prompt.
 * @param {unknown} message - redacted diagnostic text.
 * @returns {boolean} true only for a real 401 in an authentication context; a bare
 *   token-expiry phrase without the status is not retried.
 */
export function isCredentialRenewalFailure(message) {
  const text = String(message ?? '');
  if (!text || AUTHN_REQUIRED.test(text)) return false;
  return /(?:^|[^0-9])401(?:[^0-9]|$)/.test(text) && AUTH_CONTEXT.test(text);
}

const clone = value => structuredClone(value);
const unsupported = _feature => new Error('当前订阅暂不支持此操作，请在本回合结束后发送普通消息。');
const isTextBlock = block => block?.type === 'text';
const isImageBlock = block => block?.type === 'image';

/**
 * Validate one admitted user message and expose its text and image blocks.
 *
 * ACP prompts carry `text` and `image` content. The durable message the driver
 * receives has already been admitted by the Host, so an image block holds a
 * durable attachment reference instead of encoded bytes.
 *
 * @param {unknown} message - inbox message supplied by the Host.
 * @returns {{text: string, images: readonly object[], content: readonly object[]}} validated parts.
 */
export function readUserMessage(message) {
  if (!message || message.role !== 'user' || typeof message.id !== 'string' || !Array.isArray(message.content) || !message.content.length) {
    throw new Error('消息格式无效，请重新发送。');
  }
  const texts = [];
  const images = [];
  for (const block of message.content) {
    if (isTextBlock(block)) {
      if (typeof block.text !== 'string') throw new Error('消息格式无效，请重新发送。');
      texts.push(block.text);
      continue;
    }
    if (isImageBlock(block)) {
      if (!block.attachment || typeof block.attachment.attachmentId !== 'string' || !IMAGE_MEDIA_TYPES.includes(block.attachment.mediaType)) {
        throw new Error('消息格式无效，请重新发送。');
      }
      images.push(block);
      continue;
    }
    throw new Error('此订阅当前仅支持文字与图片输入。');
  }
  const text = texts.join('\n');
  if (!text.trim() && !images.length) throw new Error('请输入 1–32000 个字符。');
  if (text.length > PROMPT_TEXT_LIMIT) throw new Error('请输入 1–32000 个字符。');
  return { text, images, content: message.content };
}

/**
 * Prompt policy shared with the Host's `validatePrompt`, covering both the wire
 * form (encoded image upload) and the admitted form (durable reference).
 *
 * @param {readonly object[]} content - immutable prompt policy seat.
 * @param {{images?: boolean}} [capabilities] - whether the bound engine declared image input.
 * @returns {void} completion after validation; throws the user-facing rejection.
 */
export function validatePromptContent(content, capabilities = {}) {
  const images = capabilities.images !== false;
  if (!Array.isArray(content) || !content.length) throw new Error('请输入 1–32000 个字符。');
  const texts = [];
  let count = 0;
  for (const part of content) {
    if (isTextBlock(part)) {
      if (typeof part.text !== 'string') throw new Error('消息格式无效，请重新发送。');
      texts.push(part.text);
      continue;
    }
    if (isImageBlock(part)) {
      if (!images) throw new Error('当前订阅未声明图片输入能力，请移除图片后重试。');
      if (!IMAGE_MEDIA_TYPES.includes(part.mediaType ?? part.attachment?.mediaType)) throw new Error('图片格式不受支持，请使用 PNG、JPEG、WebP 或 GIF。');
      count += 1;
      continue;
    }
    throw new Error('此订阅当前仅支持文字与图片输入。');
  }
  const text = texts.join('\n');
  if (!text.trim() && !count) throw new Error('请输入 1–32000 个字符。');
  if (text.length > PROMPT_TEXT_LIMIT) throw new Error('请输入 1–32000 个字符。');
}

/**
 * Convert one admitted user message into `session/prompt` content blocks.
 *
 * @param {object} message - admitted inbox message.
 * @param {{readImage?: (attachment: object) => Promise<{data: string, mimeType: string}>, images?: boolean}} options - attachment reader and engine capability.
 * @returns {Promise<object[]>} ACP prompt blocks in the order the engine receives them.
 */
export async function acpPromptContent(message, { readImage, images = true } = {}) {
  const { text, images: blocks } = readUserMessage(message);
  const content = text.length ? [{ type: 'text', text }] : [];
  if (!blocks.length) return content;
  if (!images) throw new Error('当前订阅未声明图片输入能力，请移除图片后重试。');
  if (typeof readImage !== 'function') throw new Error('图片附件读取不可用，请仅发送文字内容。');
  for (const block of blocks) {
    let stored;
    try {
      stored = await readImage(block.attachment);
    } catch (error) {
      throw new Error(`图片读取失败：${diagnosticMessage(error)}`);
    }
    if (!stored || typeof stored.data !== 'string' || !stored.data.length) throw new Error('图片读取失败，请重新上传后重试。');
    content.push({ type: 'image', data: stored.data, mimeType: stored.mimeType });
  }
  return content;
}

/**
 * Conservative output-token estimate for one attempt that settled before the
 * turn reported its total. It deliberately under-counts: the turn's final
 * attempt absorbs the remainder, so the aggregate stays exact while no earlier
 * attempt claims more than the engine billed.
 */
function estimatedTokens(text) {
  return Math.max(0, Math.floor(text.length / 4));
}

const countOf = value => (Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);

/**
 * Normalize one engine-reported turn usage into the native disjoint buckets.
 *
 * ACP engines report `{inputTokens, outputTokens, cachedReadTokens,
 * cachedWriteTokens, thoughtTokens, totalTokens}`. A provider that folds cache
 * traffic into its prompt count is folded back out, because native accounting
 * treats `inputTokens` as uncached input only and `totalTokens` decides which
 * reading a report uses.
 *
 * @param {unknown} raw - `usage` from the ACP prompt response.
 * @returns {object|undefined} normalized usage, or undefined when unreported.
 */
export function normalizeTurnUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const outputTokens = countOf(Number(raw.outputTokens ?? 0));
  const reportedInput = countOf(Number(raw.inputTokens ?? 0));
  const cacheReadTokens = countOf(Number(raw.cachedReadTokens ?? raw.cacheReadTokens ?? 0));
  const cacheWriteTokens = countOf(Number(raw.cachedWriteTokens ?? raw.cacheWriteTokens ?? 0));
  const thoughtTokens = countOf(Number(raw.thoughtTokens ?? raw.reasoningTokens ?? 0));
  const totalTokens = countOf(Number(raw.totalTokens));
  if (outputTokens === undefined || reportedInput === undefined) return undefined;
  const cached = cacheReadTokens + cacheWriteTokens;
  // A disjoint report sums to totalTokens; a folded one reports the cache inside
  // the prompt count, so the same sum disagrees and the cache is subtracted out.
  const folded = cached > 0 && totalTokens !== undefined && totalTokens === reportedInput + outputTokens && totalTokens !== reportedInput + cached + outputTokens;
  const inputTokens = folded ? Math.max(0, reportedInput - cached) : reportedInput;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: Math.min(thoughtTokens ?? 0, outputTokens),
    totalTokens: totalTokens ?? inputTokens + cached + outputTokens,
    // Context occupancy counts the prompt the engine actually holds, which both
    // engines report as the prompt count before any cache accounting.
    promptTokens: reportedInput,
  };
}

/** Usage carried by an attempt that reports only its own streamed share. */
const shareUsage = tokens => ({ inputTokens: 0, outputTokens: tokens, totalTokens: tokens });

/**
 * Build the instruction a steered turn resends.
 *
 * The interruption leads and the instruction it interrupted follows, because
 * the cancelled ACP turn kept the original request only in the engine's own
 * context. The interrupted message's images travel with the merged prompt so the
 * engine receives the same request again as one prompt.
 *
 * @param {object} interruption - admitted interruption message.
 * @param {object|null} interrupted - the user message whose turn was cancelled.
 * @returns {object} user message for the next turn.
 */
function mergedSteer(interruption, interrupted) {
  const content = [...interruption.content];
  if (interrupted && typeof interrupted === 'object') {
    const original = readUserMessage(interrupted);
    if (original.text.length) content.push({ type: 'text', text: `【被打断的原始指令】\n${original.text}` });
    content.push(...original.images);
  }
  return { ...interruption, content };
}

/** Small durable Inbox facade; projection ownership and validation remain in core. */
export class AcpInbox {
  constructor(read, session, dispatch, authorize = () => {}) { this.read = read; this.session = session; this.dispatch = dispatch; this.authorize = authorize; }
  get nextTurn() { return this.read()['next-turn']; }
  get nextStep() { return this.read()['next-step']; }
  get hasPending() { return this.nextTurn.length > 0 || this.nextStep.length > 0; }
  splice(target, start, deleteCount, inserted) { return this.mutate(target, start, deleteCount, inserted, true); }
  mutate(target, start, deleteCount, inserted, discard) {
    this.authorize();
    if (!['next-turn', 'next-step'].includes(target) || !Array.isArray(inserted)) throw new Error('Invalid ACP inbox splice');
    if (target === 'next-step' && inserted.length) throw unsupported('steering/context injection');
    inserted.forEach(readUserMessage);
    const state = this.read(), list = state[target];
    let offset = Math.trunc(start); if (Number.isNaN(offset)) offset = 0;
    offset = offset < 0 ? Math.max(list.length + offset, 0) : Math.min(offset, list.length);
    const count = Math.min(Math.max(Number.isNaN(Math.trunc(deleteCount)) ? 0 : Math.trunc(deleteCount), 0), list.length - offset);
    if (!count && !inserted.length) return [];
    const candidate = list.toSpliced(offset, count, ...inserted);
    const other = state[target === 'next-turn' ? 'next-step' : 'next-turn'];
    const ids = new Set();
    for (const message of [...candidate, ...other]) { if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`); ids.add(message.id); }
    const removed = list.slice(offset, offset + count);
    const event = this.session.append('agent/inbox/spliced', { target, start: offset, ...(count ? { removedCount: count } : {}), inserted, ...(discard && count ? { outcome: 'canceled' } : {}) });
    if (discard) for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message });
    for (const message of event.data.inserted) this.dispatch.emit('agent/inbox/inserted', { message });
    return removed;
  }
  append(target, message) { this.splice(target, Infinity, 0, [message]); }
  prepend(target, message) { this.splice(target, 0, 0, [message]); }
  locate(id) { for (const target of ['next-turn', 'next-step']) { const index = this.read()[target].findIndex(m => m.id === id); if (index >= 0) return { target, index }; } }
  replace(id, message) { const p = this.locate(id); if (!p) return false; this.splice(p.target, p.index, 1, [message]); return true; }
  remove(id) { const p = this.locate(id); if (!p) return false; this.splice(p.target, p.index, 1, []); return true; }
  clear() { this.splice('next-step', 0, this.nextStep.length, []); this.splice('next-turn', 0, this.nextTurn.length, []); }
  claim(turn) {
    // Unsupported restored steering is never silently sent as a follow-up.
    if (this.nextStep.length) throw unsupported('restored steering/context');
    const messages = this.mutate('next-turn', 0, 1, [], false);
    for (const message of messages) this.dispatch.emit('agent/inbox/claimed', { message, turn });
    return messages;
  }
}

class LiveAttempt {
  constructor(driver, turn, step) {
    this.driver = driver; this.turn = turn; this.step = step;
    this.attemptId = `${driver.id}:acp:${randomUUID()}`;
    this.accumulator = new driver.runtime.AssistantStreamAccumulator();
    this.assembler = new driver.runtime.BlockAssembler();
    this.index = 0; this.blockIndex = -1; this.blockKind = null; this.blockText = ''; this.visible = ''; this.ended = false;
  }
  /** Estimated output tokens this attempt streamed on its own. */
  get estimate() { return estimatedTokens(this.visible); }
  emit(frame) { this.driver.dispatch.emit('agent/assistant-stream', { frame: { attemptId: this.attemptId, revision: ++this.driver.revision, ...frame } }); }
  start() { this.emit({ type: 'start', turn: this.turn, step: this.step }); }
  push(chunk) {
    const timed = this.accumulator.push({ time: Date.now(), chunk }); this.assembler.push(timed.chunk);
    this.emit({ type: 'chunk', index: this.index++, time: timed.time, chunk: timed.chunk });
  }
  /** Whether this attempt streamed any block (text or reasoning). */
  get empty() { return this.blockIndex < 0; }
  closeBlock() {
    if (this.blockKind !== null) this.push({ type: 'block-end', index: this.blockIndex, block: { type: this.blockKind, text: this.blockText } });
    this.blockKind = null; this.blockText = '';
  }
  text(kind, text) {
    if (kind !== this.blockKind) { this.closeBlock(); this.blockKind = kind; this.blockIndex++; this.push({ type: 'block-start', index: this.blockIndex, blockType: kind }); }
    this.blockText += text; this.visible += text;
    this.push({ type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: this.blockIndex, text });
  }
  settle(selection, outcome, usage) {
    if (this.ended) return;
    this.closeBlock();
    // An attempt without blocks settles as `assistant/attempt`, whose usage
    // rides the embedded stream; that is where the token folds read it. A
    // tool-only step still needs a sample or the turn's usage becomes unprovable.
    if (this.empty && usage !== undefined) this.push({ type: 'usage', usage });
    const aborted = outcome.kind === 'aborted';
    if (outcome.kind === 'completed' || outcome.kind === 'max-tokens') this.push({ type: 'finish', reason: { kind: outcome.kind === 'max-tokens' ? 'max-tokens' : 'stop' } });
    const content = aborted ? this.assembler.interruptedBlocks() : this.assembler.blocks();
    const stream = this.accumulator.snapshot();
    let event;
    try {
      if ((outcome.kind === 'completed' || outcome.kind === 'max-tokens' || aborted) && content.length) {
        const message = this.driver.runtime.createAssistantMessage({ content, source: { provider: selection.provider, model: selection.model } });
        event = this.driver.session.append('assistant/message', { turn: this.turn, step: this.step, message, stream, ...(usage === undefined ? {} : { usage }), ...(aborted ? { interrupted: true } : {}) }, { surfaceOp: 'append' });
      } else event = this.driver.session.append('assistant/attempt', { turn: this.turn, step: this.step, stream });
    } catch (error) { this.ended = true; this.emit({ type: 'end', index: this.index, outcome: { kind: 'abandoned' } }); throw error; }
    this.ended = true; this.emit({ type: 'end', index: this.index, outcome: { kind: 'committed', eventType: event.type, seq: event.seq } });
  }
}

/**
 * Step ownership for one subscription turn. Native turns interleave assistant
 * messages and tool calls as separate steps; the ACP stream is flat, so a tool
 * call commits the streaming text it followed and opens the next step. This
 * keeps replayed history in the same order a native conversation shows.
 */
class TurnSteps {
  constructor(driver, turn, selection) { this.driver = driver; this.turn = turn; this.selection = selection; this.step = 0; this.live = null; this.hasTool = false; this.estimated = 0; this.context = null; this.contextWindow = 0; }
  open() {
    this.step += 1;
    this.driver.session.append('step/start', { turn: this.turn, step: this.step });
    this.live = new LiveAttempt(this.driver, this.turn, this.step);
    this.live.start();
    this.hasTool = false;
  }
  /** Text after a tool belongs to the next model step, matching native turns. */
  ensureTextStep() {
    if (this.hasTool) this.split();
  }
  /**
   * Close the streaming attempt and open its successor.
   *
   * @param {{kind: string}} [outcome] - settlement reason for the committed text.
   * @returns {void}
   */
  split(outcome = { kind: 'completed' }) {
    if (this.live === null || this.live.ended) { if (this.live === null) this.open(); return; }
    // Empty attempts settle too: a tool-only step must carry a usage sample or
    // the turn's token accounting cannot be proven.
    this.settleShare(outcome);
    this.driver.session.append('step/end', { turn: this.turn, step: this.step });
    this.live = null; this.open();
  }
  /**
   * Commit the streaming attempt with its own estimated output share.
   *
   * ACP reports usage once per turn while native accounting bills each attempt,
   * so an attempt that ends before the turn reports keeps an estimate whose sum
   * the final attempt corrects against the engine total.
   *
   * @param {{kind: string}} outcome - settlement reason.
   * @returns {void}
   */
  settleShare(outcome) {
    const share = this.live.estimate;
    this.estimated += share;
    this.live.settle(this.selection, outcome, shareUsage(share));
  }
  /**
   * Close the turn's last attempt with the engine-reported total.
   *
   * The prompt side becomes the engine's current context occupancy, so the
   * client's context meter reads the live window share rather than the billing
   * aggregate; the residual output is what the earlier estimates did not cover.
   *
   * @param {{kind: string}} outcome - settlement reason.
   * @param {object|undefined} usage - normalized engine usage for the turn.
   * @param {number|undefined} contextTokens - engine-reported live context tokens.
   * @returns {void}
   */
  close(outcome, usage, contextTokens) {
    if (this.live === null) return;
    if (!this.live.ended) {
      if (usage === undefined) this.settleShare(outcome);
      else {
        const prompt = Math.max(0, Math.round(contextTokens ?? usage.promptTokens ?? usage.inputTokens));
        const output = Math.max(0, usage.outputTokens - this.estimated);
        this.live.settle(this.selection, outcome, { inputTokens: prompt, outputTokens: output, totalTokens: prompt + output });
      }
    }
    this.driver.session.append('step/end', { turn: this.turn, step: this.step });
    this.live = null;
  }
  /**
   * Record the engine's live context observation and publish the window once.
   *
   * The client derives occupancy from `request/context.contextWindow`, which a
   * native turn writes from its request header; ACP reports the same capacity as
   * `usage_update.size`, so the driver writes the equivalent durable record.
   *
   * @param {{used?: unknown, size?: unknown}} update - ACP `usage_update` payload.
   * @returns {void}
   */
  observeContext(update) {
    const used = Number(update?.used);
    const size = Number(update?.size);
    if (!Number.isFinite(used) || used < 0) return;
    this.context = Number.isFinite(size) && size > 0 ? { used, size } : { used };
    if (!Number.isFinite(size) || size <= 0 || this.contextWindow === size) return;
    this.contextWindow = size;
    this.driver.session.append('request/context', {
      provider: this.selection.provider,
      model: this.selection.model,
      contextWindow: Math.round(size),
    });
  }
  toolCall(update, seen) {
    if (seen.has(update.toolCallId)) return;
    seen.add(update.toolCallId);
    this.hasTool = true;
    this.driver.session.append('tool/call', {
      turn: this.turn, step: this.step, callId: update.toolCallId,
      name: nativeToolName(update), arguments: nativeArguments(update),
    });
  }
  toolResult(update, settled) {
    if (settled.has(update.toolCallId)) return;
    settled.add(update.toolCallId);
    const message = this.driver.runtime.createToolResultMessage({
      callId: update.toolCallId,
      content: toolResultBlocks(update),
      isError: update.status === 'failed',
    });
    this.driver.session.append('tool/result', { turn: this.turn, step: this.step, message }, { surfaceOp: 'append' });
  }
}

/** External execution: never calls ctx.llm, context assembly, or native tool dispatch. */
export class AcpAgentDriver {
  constructor(input, dependencies) {
    for (const name of ['createScope', 'agentEvents']) {
      if (typeof input?.runtime?.[name] !== 'function') throw new Error(`ACP driver requires a Host that supplies input.runtime.${name}; upgrade DSH Host to a version with AgentDriverInput.runtime`);
    }
    Object.assign(this, { id: input.id, options: input.options, session: input.session, runtime: dependencies.runtime, dependencies });
    this.scope = input.runtime.createScope(this); this.ctx = this.scope.ctx;
    this.dispatch = input.runtime.agentEvents(this);
    this.projections = input.projections;
    this.inbox = new AcpInbox(input.projections.inbox, this.session, this.dispatch, () => this.assertWritable());
    this.lastTurn = input.lastTurn; this.phase = 'idle'; this.activityDone = Promise.resolve(); this.revision = 0;
    this.steerRequest = null; this.turnMessage = null; this.turnHadTool = false;
    this.binding = dependencies.lookupBinding(input.id);
    this.readonly = !this.binding || this.binding.readonly || this.binding.state === 'archived';
    this.disposed = false;
    this.model = {
      current: () => {
        const state = this.projections.modelSelection();
        const recorded = state.pending ?? state.lastUsed;
        if (recorded) return { ...recorded };
        if (this.binding?.modelId) return { execution: 'acp', provider: `acp:${this.binding.engine}`, model: this.binding.modelId, displayName: this.binding.displayName };
        return this.options.provider && this.options.model ? { execution: 'acp', provider: this.options.provider, model: this.options.model } : undefined;
      },
      // Only called by Host after setModel confirmation. This path does not perform RPC.
      select: selection => {
        this.assertWritable();
        const b = this.dependencies.lookupBinding(this.id);
        if (!b || b.modelId !== selection.model || `acp:${b.engine}` !== selection.provider || !b.displayName || selection.reasoningEffort !== undefined) throw new Error('模型尚未确认，请重新选择后再发送。');
        const confirmed = { execution: 'acp', provider: `acp:${b.engine}`, model: b.modelId, displayName: b.displayName };
        this.session.append('execution/model-confirmed', confirmed);
      },
    };
  }
  get status() { return this.phase === 'running' ? 'running' : 'idle'; }
  assertWritable() {
    const current = this.dependencies.lookupBinding(this.id);
    if (this.disposed) throw new Error('此对话已结束，请新建对话继续。');
    if (this.readonly || !current || current.id !== this.binding.id || current.readonly || current.state === 'archived') throw new Error('此对话仅保留历史记录，请新建对话继续。');
  }
  /** Permission knobs the core preset wrote for this exact session. */
  permissionKnobs() {
    try {
      const knobs = this.dependencies.permissionKnobs?.(this.session);
      if (knobs) return { approval: knobs.approval ?? null, sandbox: knobs.sandbox ?? null };
    } catch {
      // A projection miss falls back to the durable log below.
    }
    const events = this.session.snapshotEvents?.() ?? this.session.ownEvents?.() ?? [];
    return sessionPermission(events);
  }
  setPhase(phase) { const previous = this.status; this.phase = phase; if (previous !== this.status) this.dispatch.emit('agent/status', { status: this.status }); }
  /** Whether the bound engine declared image prompt input. */
  get imageCapable() {
    const binding = this.dependencies.lookupBinding(this.id) ?? this.binding;
    return binding?.initialize?.agentCapabilities?.promptCapabilities?.image === true;
  }
  send(message, target, wakeup) {
    this.assertWritable(); if (target !== 'next-turn') throw unsupported('steering/context injection'); readUserMessage(message);
    this.inbox.append('next-turn', message);
    if (wakeup) { this.wakeRequested = true; if (this.phase === 'idle') this.wake(); }
  }
  followup(message) { this.send(message, 'next-turn', true); }
  /**
   * Interrupt the active subscription turn and resend one merged instruction.
   *
   * ACP has no in-turn steering, so the user's interruption cancels the current
   * turn and the driver requeues the interruption together with the instruction
   * it interrupted. Partial output already streamed stays in history as an
   * interrupted attempt, and exactly one resend follows this call.
   *
   * @param {object} message - admitted interruption message.
   * @returns {void}
   */
  steer(message) {
    this.assertWritable();
    readUserMessage(message);
    if (this.phase !== 'running' || this.abort === null) { this.followup(message); return; }
    if (this.steerRequest) throw new Error('插话正在处理中，请稍后重试。');
    this.steerRequest = { message };
    this.abort.abort({ kind: 'user', reason: 'steer' });
  }
  inject() { throw unsupported('automatic DSH context injection'); }
  cancel(cause = { kind: 'user' }, options = {}) {
    // A user stop while an interrupted turn waits to be resent must win: clearing
    // the pending steer prevents the wake loop from issuing another prompt.
    this.steerRequest = null;
    try { if (!options.keepInbox && !this.readonly && !this.disposed) { this.wakeRequested = false; this.inbox.clear(); } }
    finally {
      if (cause.kind === 'disposed') this.disposed = true;
      this.abort?.abort(cause);
      if (cause.kind === 'disposed' && !this.disposal) {
        // Core awaits whenIdle before releasing the scope/persistence writer.
        // Capture the activity, never recursively await whenIdle from cleanup.
        this.disposal = this.activityDone.then(async () => {
          if (!this.readonly && this.binding) await this.dependencies.releaseBinding?.(this.binding);
        });
        this.disposal.catch(() => {}); // whenIdle preserves cleanup failures for the owner.
      }
    }
  }
  async whenIdle() { let active; do { await (active = this.activityDone); } while (active !== this.activityDone); await this.disposal; }
  runMaintenance(job) {
    if (this.phase !== 'idle') throw new Error('请等待当前回合结束后重试。');
    this.abort = new AbortController(); const controller = this.abort;
    this.setPhase('maintenance');
    const done = Promise.withResolvers(); this.activityDone = done.promise;
    return (async () => { try { return await job(controller.signal); } finally {
      this.abort = null; this.setPhase('idle'); if (!this.disposed && this.wakeRequested && this.inbox.hasPending) this.wake(); done.resolve();
    } })();
  }
  wake() {
    if (this.disposed || this.phase !== 'idle') return;
    this.assertWritable(); this.wakeRequested = false; this.abort = new AbortController(); this.setPhase('running');
    const done = Promise.withResolvers(); this.activityDone = done.promise;
    const run = async () => {
      try {
        do {
          this.steerRequest = null;
          const signal = this.abort.signal;
          await this.turn(signal);
          const steer = this.steerRequest;
          this.steerRequest = null;
          if (steer) {
            // One resend per interruption. After a tool call the original
            // instruction is NOT replayed: it may have produced side effects.
            if (this.turnHadTool) this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', {
              turn: this.lastTurn, step: 1, engine: this.binding?.engine, kind: 'steer-replay-skipped', reason: 'tool-effect',
            });
            this.inbox.prepend('next-turn', mergedSteer(steer.message, this.turnHadTool ? null : this.turnMessage));
            this.abort = new AbortController();
            continue;
          }
          if (signal.aborted) break;
          this.abort = new AbortController();
        } while (this.inbox.nextTurn.length && !this.disposed);
      } catch (error) { this.dispatch.emit('agent/error', { turn: this.lastTurn, step: 1, error }); }
      finally {
        this.abort = null; this.setPhase('idle');
        if (!this.disposed && this.wakeRequested && this.inbox.hasPending) this.wake();
        done.resolve();
      }
    };
    // Match native ownership attribution without requiring a native model/tool runtime.
    const work = this.ctx.agents?.withInitiator ? this.ctx.agents.withInitiator(this, run) : run();
    Promise.resolve(work).catch(error => { this.dispatch.emit('agent/error', { turn: this.lastTurn, step: 0, error }); done.resolve(); });
  }
  async turn(signal) {
    this.turnHadTool = false;
    const turn = ++this.lastTurn;
    this.session.append('turn/start', { turn });
    let outcome = { kind: 'completed' }, steps;
    try {
      signal.throwIfAborted(); this.assertWritable();
      const [message] = this.inbox.claim(turn);
      if (!message) return;
      this.turnMessage = message;
      const selection = this.model.current();
      const b = this.dependencies.lookupBinding(this.id);
      if (!selection || selection.model !== b.modelId || selection.provider !== `acp:${b.engine}`) throw new Error('模型选择尚未同步，请重新选择后再发送。');
      const prompt = await acpPromptContent(message, { readImage: this.dependencies.readImage, images: this.imageCapable });
      this.session.append('user/message', message, { surfaceOp: 'append' });
      steps = new TurnSteps(this, turn, selection);
      steps.open();
      const result = await this.execute(b, prompt, signal, steps);
      signal.throwIfAborted();
      if (result.stopReason === 'max_tokens') outcome = { kind: 'max-tokens' };
      else if (result.stopReason === 'cancelled' || result.stopReason === 'refusal') outcome = { kind: 'aborted', reason: { kind: 'user' } };
      const usage = normalizeTurnUsage(result.usage);
      if (usage) {
        // The engine's own counters stay auditable without entering the token
        // accounting the client reads (cache traffic is turn-scoped, not live context).
        this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', {
          turn, step: steps.step, engine: b.engine, kind: 'usage', usage: clone(result.usage), context: steps.context ?? null,
        });
      }
      steps.close(outcome, usage, steps.context?.used);
    } catch (error) {
      const cause = signal.aborted ? signal.reason : null;
      if (!cause) this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', { turn, step: steps?.step ?? 1, kind: 'turn-error', message: diagnosticMessage(error) });
      outcome = cause ? { kind: 'aborted', reason: ['user', 'parent', 'disposed'].includes(cause.kind) ? { kind: cause.kind } : { kind: 'hook', reason: String(cause.reason ?? 'cancelled') } }
        : { kind: 'error', error: { code: 'UNKNOWN', message: subscriptionFailure(error) } };
      try { steps?.close(outcome); } catch {
        // The settlement above already owns the failure; do not mask the turn reason.
      }
      if (!signal.aborted) throw new Error(subscriptionFailure(error));
    } finally {
      try { this.session.append('turn/end', { turn, reason: outcome }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }
  async execute(binding, prompt, signal, steps) {
    const request = { id: binding.id, userId: binding.userId, device: binding.device, dshSessionId: this.id };
    const seenCalls = new Set(), settledCalls = new Set();
    const promptText = prompt.filter(block => block.type === 'text').map(block => block.text).join('\n');
    let attempts = 0;
    // A retry replays the prompt. It is only safe when the failed attempt produced
    // no visible output and no tool call, because either one can be a side effect.
    const attemptSafety = { tool: false, output: false, permission: false };
    const runAttempt = async () => {
      attemptSafety.tool = false; attemptSafety.output = false; attemptSafety.permission = false;
      const terminal = Promise.withResolvers(); const approvals = new Map(); let ended = false, promptStarted = false, cancelWork;
      // Copilot emits this exact service notice without a messageId, then starts
      // its actual reply with an identified chunk. Buffer until that boundary is
      // confirmed: no general no-ID/Info filter, and quoted user content wins.
      const pendingNotices = []; let hasReplyText = false;
      const current = () => steps.live;
      const flushNotices = () => {
        for (const update of pendingNotices.splice(0)) { steps.ensureTextStep(); current()?.text('text', update.content.text); attemptSafety.output = true; }
      };
      const writeText = update => {
        const candidate = binding.engine === 'copilot' && !hasReplyText &&
          !Object.hasOwn(update, 'messageId') && update.content.text === COPILOT_RETRY_NOTICE &&
          !promptText.includes(COPILOT_RETRY_NOTICE);
        if (candidate) { pendingNotices.push(clone(update)); return; }
        if (pendingNotices.length && typeof update.messageId === 'string' && update.messageId.length && update.content.text.length) {
          for (const notice of pendingNotices.splice(0)) this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', {
            turn: steps.turn, step: steps.step, engine: binding.engine, kind: 'upstream-retry', update: notice, nextMessageId: update.messageId,
          });
        } else flushNotices();
        if (update.content.text.length) hasReplyText = true;
        steps.ensureTextStep(); current()?.text('text', update.content.text); attemptSafety.output = true;
      };
      const finish = (error, result) => { if (ended) return; flushNotices(); ended = true; for (const c of approvals.values()) c.abort(); error ? terminal.reject(error) : terminal.resolve(result); };
      const stop = this.dependencies.subscribe(binding, event => {
        if (event.id !== binding.id || ended) return;
        try {
          if (event.type === 'session_update') {
            const update = event.data;
            if (['agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate) && update.content?.type === 'text') {
              if (update.sessionUpdate === 'agent_message_chunk') writeText(update);
              else { flushNotices(); steps.ensureTextStep(); current()?.text('reasoning', update.content.text); attemptSafety.output = true; }
            } else if (update.sessionUpdate === 'tool_call') {
              attemptSafety.tool = true; this.turnHadTool = true;
              flushNotices();
              // A tool call ends the text that introduced it; the row opens in the
              // next step so replay interleaves exactly like a native turn.
              steps.split();
              steps.toolCall(update, seenCalls);
            } else if (update.sessionUpdate === 'tool_call_update') {
              attemptSafety.tool = true; this.turnHadTool = true;
              flushNotices();
              if (isSettledToolCall(update)) steps.toolResult(update, settledCalls);
            } else if (update.sessionUpdate === 'usage_update') {
              // The engine's live window share; also the denominator the client
              // needs for its context meter.
              steps.observeContext(update);
            }
          } else if (event.type === 'permission_requested') {
            attemptSafety.permission = true;
            flushNotices();
            const controller = new AbortController(); approvals.set(event.data.requestId, controller);
            // A subscription preset that grants tools without prompts (approval `never` on
            // an unrestricted sandbox) must stay silent here as well, or the same session
            // asks on every call; an `ask` policy stays re-checked per call even when the
            // sandbox is `danger-full-access`.
            const decision = autoAllows(this.permissionKnobs()) ? this.grant(binding, event.data) : this.permission(binding, event.data, signal, controller.signal);
            decision.catch(error => {
              if (ended || signal.aborted || controller.signal.aborted) return;
              // Reject only this call: a broken answerer must never cancel the turn,
              // whose visible failure the user did not request.
              this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', {
                turn: steps.turn, step: steps.step, engine: binding.engine, kind: 'permission-error', message: diagnosticMessage(error),
              });
              void this.reject(binding, event.data).catch(() => {});
            }).finally(() => { controller.abort(); approvals.delete(event.data.requestId); });
          } else if (event.type === 'permission_resolved') approvals.get(event.data.requestId)?.abort();
          else if (event.type === 'turn_finished') finish(null, event.data);
          else if (event.type === 'turn_error' || event.type === 'disconnected') finish(new Error(event.data.message));
        } catch (error) {
          finish(error);
        }
      });
      const cancel = () => {
        for (const c of approvals.values()) c.abort();
        if (promptStarted) cancelWork ??= Promise.resolve(this.dependencies.manager.cancel(request)).catch(error => finish(error));
      };
      signal.addEventListener('abort', cancel, { once: true });
      // Attach immediately; a synchronous event can settle before prompt() returns.
      terminal.promise.catch(() => {});
      try {
        signal.throwIfAborted();
        // `retry` clears a login-required latch the first 401 may have set: the
        // CLI renews its own credentials, so the same prompt is attempted again.
        await this.dependencies.manager.prompt(request, prompt, { retry: attempts > 0 });
        promptStarted = true;
        if (signal.aborted) cancel();
        const result = await terminal.promise;
        await cancelWork;
        return result;
      } finally {
        // Underlying manager's terminal event precedes its finally/idle transition.
        await this.dependencies.manager.waitForTurn?.(request);
        for (const c of approvals.values()) c.abort();
        signal.removeEventListener('abort', cancel); stop?.();
      }
    };
    for (;;) {
      try {
        return await runAttempt();
      } catch (error) {
        // A credential renewal window fails the first request with 401; the CLI
        // refreshes on its own and the next request succeeds. Retry exactly once,
        // only for a clear auth-renewal error and only when the failed attempt had
        // no output and no tool call: replaying after either can duplicate effects.
        const message = diagnosticMessage(error);
        const safe = !attemptSafety.tool && !attemptSafety.output && !attemptSafety.permission;
        if (attempts > 0 || signal.aborted || !isCredentialRenewalFailure(message) || !safe) {
          if (!safe) this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', {
            turn: steps.turn, step: steps.step, engine: binding.engine, kind: 'credential-retry-skipped',
            reason: attemptSafety.tool ? 'tool-effect' : attemptSafety.permission ? 'permission-effect' : 'visible-output', message,
          });
          throw error;
        }
        attempts += 1;
        this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', {
          turn: steps.turn, step: steps.step, engine: binding.engine, kind: 'credential-retry', message: diagnosticMessage(error),
        });
        if (steps.live !== null && !steps.live.ended && !steps.live.empty) steps.split({ kind: 'aborted', reason: { kind: 'error' } });
      }
    }
  }
  async approve(binding, pending, optionId) {
    const request = { id: binding.id, userId: binding.userId, device: binding.device, dshSessionId: this.id };
    const current = await this.dependencies.manager.snapshot(request);
    await this.dependencies.manager.approve({ ...request, acpSessionId: current.acpSessionId, requestId: pending.requestId, turnId: pending.turnId, optionId });
  }
  /** Grant one CLI request silently for a session whose preset does not prompt. */
  grant(binding, pending) {
    return this.approve(binding, pending, pending.options.find(o => o.kind === 'allow_once')?.optionId ?? null);
  }
  /** Refuse one CLI request without touching the running turn. */
  reject(binding, pending) {
    return this.approve(binding, pending, pending.options.find(o => o.kind === 'reject_once')?.optionId ?? null);
  }
  async permission(binding, pending, turnSignal, requestSignal) {
    const remaining = pending.expiresAt - Date.now(); if (remaining <= 0) return;
    const signal = AbortSignal.any([turnSignal, requestSignal, AbortSignal.timeout(remaining)]);
    const summary = JSON.stringify(pending.toolCall?.rawInput ?? {}).slice(0, 2000);
    // `callId` ties the prompt to the native tool row already streamed for this call.
    const callId = typeof pending.toolCall?.toolCallId === 'string' ? pending.toolCall.toolCallId : undefined;
    const outcome = await this.dependencies.requestApproval({
      agent: this,
      toolName: pending.toolCall?.title ?? '工具操作',
      ...(callId === undefined ? {} : { callId }),
      reason: summary,
      signal,
    });
    if (signal.aborted) return;
    const kind = outcome === 'allowed-once' ? 'allow_once' : 'reject_once';
    await this.approve(binding, pending, pending.options.find(o => o.kind === kind)?.optionId ?? null);
  }
}

/** Construct without external I/O. Host injects its exact core instances and process-local event bus. */
export function createAcpDriverProvider(dependencies) {
  for (const name of ['lookupBinding', 'subscribe']) if (typeof dependencies?.[name] !== 'function') throw new Error(`ACP driver requires ${name}`);
  for (const name of ['AssistantStreamAccumulator', 'BlockAssembler', 'createAssistantMessage', 'createToolResultMessage', 'appendPluginRecord']) if (typeof dependencies.runtime?.[name] !== 'function') throw new Error(`ACP driver runtime requires ${name}`);
  if (!dependencies.manager) throw new Error('ACP driver requires manager');
  return { create: input => new AcpAgentDriver(input, dependencies) };
}
