import { randomUUID } from 'node:crypto';
import { diagnosticMessage, subscriptionFailure } from './subscription-messages.mjs';

const COPILOT_RETRY_NOTICE = 'Info: Response was interrupted due to a server error. Retrying...';

const clone = value => structuredClone(value);
const unsupported = _feature => new Error('当前订阅暂不支持此操作，请在本回合结束后发送普通消息。');
function promptText(message) {
  if (!message || message.role !== 'user' || typeof message.id !== 'string' || !Array.isArray(message.content)) throw new Error('消息格式无效，请重新发送。');
  if (!message.content.length || message.content.some(b => b.type !== 'text' || typeof b.text !== 'string')) throw new Error('此订阅当前仅支持文字输入。');
  const text = message.content.map(b => b.text).join('\n');
  if (!text.trim() || text.length > 32000) throw new Error('请输入 1–32000 个字符。');
  return text;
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
    inserted.forEach(promptText);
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
    this.index = 0; this.blockIndex = -1; this.blockKind = null; this.blockText = ''; this.ended = false;
  }
  emit(frame) { this.driver.dispatch.emit('agent/assistant-stream', { frame: { attemptId: this.attemptId, revision: ++this.driver.revision, ...frame } }); }
  start() { this.emit({ type: 'start', turn: this.turn, step: this.step }); }
  push(chunk) {
    const timed = this.accumulator.push({ time: Date.now(), chunk }); this.assembler.push(timed.chunk);
    this.emit({ type: 'chunk', index: this.index++, time: timed.time, chunk: timed.chunk });
  }
  closeBlock() {
    if (this.blockKind !== null) this.push({ type: 'block-end', index: this.blockIndex, block: { type: this.blockKind, text: this.blockText } });
    this.blockKind = null; this.blockText = '';
  }
  text(kind, text) {
    if (kind !== this.blockKind) { this.closeBlock(); this.blockKind = kind; this.blockIndex++; this.push({ type: 'block-start', index: this.blockIndex, blockType: kind }); }
    this.blockText += text;
    this.push({ type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: this.blockIndex, text });
  }
  settle(selection, outcome) {
    if (this.ended) return;
    this.closeBlock();
    const aborted = outcome.kind === 'aborted';
    if (outcome.kind === 'completed' || outcome.kind === 'max-tokens') this.push({ type: 'finish', reason: { kind: outcome.kind === 'max-tokens' ? 'max-tokens' : 'stop' } });
    const content = aborted ? this.assembler.interruptedBlocks() : this.assembler.blocks();
    const stream = this.accumulator.snapshot();
    let event;
    try {
      if ((outcome.kind === 'completed' || outcome.kind === 'max-tokens' || aborted) && content.length) {
        const message = this.driver.runtime.createAssistantMessage({ content, source: { provider: selection.provider, model: selection.model } });
        event = this.driver.session.append('assistant/message', { turn: this.turn, step: this.step, message, stream, ...(aborted ? { interrupted: true } : {}) }, { surfaceOp: 'append' });
      } else event = this.driver.session.append('assistant/attempt', { turn: this.turn, step: this.step, stream });
    } catch (error) { this.ended = true; this.emit({ type: 'end', index: this.index, outcome: { kind: 'abandoned' } }); throw error; }
    this.ended = true; this.emit({ type: 'end', index: this.index, outcome: { kind: 'committed', eventType: event.type, seq: event.seq } });
  }
}

/** External execution: never calls ctx.llm, context assembly, or native tool dispatch. */
export class AcpAgentDriver {
  constructor(input, dependencies) {
    Object.assign(this, { id: input.id, options: input.options, session: input.session, runtime: dependencies.runtime, dependencies });
    this.scope = this.runtime.createScope(input.ctx, this); this.ctx = this.scope.ctx;
    this.dispatch = this.runtime.agentEvents(input.ctx, this);
    this.projections = input.projections;
    this.inbox = new AcpInbox(input.projections.inbox, this.session, this.dispatch, () => this.assertWritable());
    this.lastTurn = input.lastTurn; this.phase = 'idle'; this.activityDone = Promise.resolve(); this.revision = 0;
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
  setPhase(phase) { const previous = this.status; this.phase = phase; if (previous !== this.status) this.dispatch.emit('agent/status', { status: this.status }); }
  send(message, target, wakeup) {
    this.assertWritable(); if (target !== 'next-turn') throw unsupported('steering/context injection'); promptText(message);
    this.inbox.append('next-turn', message);
    if (wakeup) { this.wakeRequested = true; if (this.phase === 'idle') this.wake(); }
  }
  followup(message) { this.send(message, 'next-turn', true); }
  steer() { throw unsupported('steering'); }
  inject() { throw unsupported('automatic DSH context injection'); }
  cancel(cause = { kind: 'user' }, options = {}) {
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
          await this.turn(this.abort.signal);
          if (this.abort.signal.aborted) break;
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
    const turn = ++this.lastTurn; const step = 1;
    this.session.append('turn/start', { turn });
    let outcome = { kind: 'completed' }, openedStep = false, live;
    try {
      signal.throwIfAborted(); this.assertWritable();
      const [message] = this.inbox.claim(turn);
      if (!message) return;
      const selection = this.model.current();
      const b = this.dependencies.lookupBinding(this.id);
      if (!selection || selection.model !== b.modelId || selection.provider !== `acp:${b.engine}`) throw new Error('模型选择尚未同步，请重新选择后再发送。');
      const text = promptText(message);
      this.session.append('step/start', { turn, step }); openedStep = true;
      this.session.append('user/message', message, { surfaceOp: 'append' });
      live = new LiveAttempt(this, turn, step); live.start();
      const result = await this.execute(b, text, signal, live, turn, step);
      signal.throwIfAborted();
      if (result.stopReason === 'max_tokens') outcome = { kind: 'max-tokens' };
      live.settle(selection, outcome);
    } catch (error) {
      const cause = signal.aborted ? signal.reason : null;
      if (!cause) this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', { turn, step, kind: 'turn-error', message: diagnosticMessage(error) });
      outcome = cause ? { kind: 'aborted', reason: ['user', 'parent', 'disposed'].includes(cause.kind) ? { kind: cause.kind } : { kind: 'hook', reason: String(cause.reason ?? 'cancelled') } }
        : { kind: 'error', error: { code: 'UNKNOWN', message: subscriptionFailure(error) } };
      if (live && !live.ended) live.settle(this.model.current(), outcome);
      if (!signal.aborted) throw new Error(subscriptionFailure(error));
    } finally {
      try { if (openedStep) this.session.append('step/end', { turn, step }); }
      finally { this.session.append('turn/end', { turn, reason: outcome }); }
    }
  }
  async execute(binding, text, signal, live, turn, step) {
    const terminal = Promise.withResolvers(); const approvals = new Map(); let ended = false, promptStarted = false, cancelWork;
    // Copilot emits this exact service notice without a messageId, then starts
    // its actual reply with an identified chunk. Buffer until that boundary is
    // confirmed: no general no-ID/Info filter, and quoted user content wins.
    const pendingNotices = []; let hasReplyText = false;
    const flushNotices = () => {
      for (const update of pendingNotices.splice(0)) live.text('text', update.content.text);
    };
    const writeText = update => {
      const candidate = binding.engine === 'copilot' && !hasReplyText &&
        !Object.hasOwn(update, 'messageId') && update.content.text === COPILOT_RETRY_NOTICE &&
        !text.includes(COPILOT_RETRY_NOTICE);
      if (candidate) { pendingNotices.push(clone(update)); return; }
      if (pendingNotices.length && typeof update.messageId === 'string' && update.messageId.length && update.content.text.length) {
        for (const notice of pendingNotices.splice(0)) this.runtime.appendPluginRecord(this.session, 'plugin:acp/diagnostic', {
          turn, step, engine: binding.engine, kind: 'upstream-retry', update: notice, nextMessageId: update.messageId,
        });
      } else flushNotices();
      if (update.content.text.length) hasReplyText = true;
      live.text('text', update.content.text);
    };
    const request = { id: binding.id, userId: binding.userId, device: binding.device, dshSessionId: this.id };
    const finish = (error, result) => { if (ended) return; flushNotices(); ended = true; for (const c of approvals.values()) c.abort(); error ? terminal.reject(error) : terminal.resolve(result); };
    const stop = this.dependencies.subscribe(binding, event => {
      if (event.id !== binding.id || ended) return;
      try {
        if (event.type === 'session_update') {
          const update = event.data;
          if (['agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate) && update.content?.type === 'text') {
            if (update.sessionUpdate === 'agent_message_chunk') writeText(update);
            else { flushNotices(); live.text('reasoning', update.content.text); }
          } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            flushNotices();
            this.runtime.appendPluginRecord(this.session, 'plugin:acp/tool', { turn, step, engine: binding.engine, update: clone(update) });
          }
        } else if (event.type === 'permission_requested') {
          flushNotices();
          const controller = new AbortController(); approvals.set(event.data.requestId, controller);
          this.permission(binding, event.data, signal, controller.signal).catch(error => {
            if (ended || signal.aborted || controller.signal.aborted) return;
            // A broken answerer/bridge must not strand the CLI until permission TTL.
            // Commit a visible failed turn and cancel the manager's pending requests.
            finish(error);
            cancelWork ??= Promise.resolve().then(() => this.dependencies.manager.cancel(request)).catch(() => {});
          }).finally(() => { controller.abort(); approvals.delete(event.data.requestId); });
        } else if (event.type === 'permission_resolved') approvals.get(event.data.requestId)?.abort();
        else if (event.type === 'turn_finished') finish(null, event.data);
        else if (event.type === 'turn_error' || event.type === 'disconnected') finish(new Error(event.data.message));
      } catch (error) {
        Promise.resolve(this.dependencies.manager.cancel(request)).catch(() => {});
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
      await this.dependencies.manager.prompt(request, text);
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
  }
  async permission(binding, pending, turnSignal, requestSignal) {
    const remaining = pending.expiresAt - Date.now(); if (remaining <= 0) return;
    const signal = AbortSignal.any([turnSignal, requestSignal, AbortSignal.timeout(remaining)]);
    const summary = JSON.stringify(pending.toolCall?.rawInput ?? {}).slice(0, 4000);
    const outcome = await this.dependencies.requestApproval({ agent: this, toolName: pending.toolCall?.title ?? '工具操作', reason: summary, signal });
    if (signal.aborted) return;
    const kind = outcome === 'allowed-once' ? 'allow_once' : 'reject_once';
    const optionId = pending.options.find(o => o.kind === kind)?.optionId ?? null;
    const request = { id: binding.id, userId: binding.userId, device: binding.device, dshSessionId: this.id };
    const current = await this.dependencies.manager.snapshot(request);
    if (signal.aborted) return;
    await this.dependencies.manager.approve({ ...request, acpSessionId: current.acpSessionId, requestId: pending.requestId, turnId: pending.turnId, optionId });
  }
}

/** Construct without external I/O. Host injects its exact core instances and process-local event bus. */
export function createAcpDriverProvider(dependencies) {
  for (const name of ['lookupBinding', 'subscribe']) if (typeof dependencies?.[name] !== 'function') throw new Error(`ACP driver requires ${name}`);
  for (const name of ['createScope', 'agentEvents', 'AssistantStreamAccumulator', 'BlockAssembler', 'createAssistantMessage', 'appendPluginRecord']) if (typeof dependencies.runtime?.[name] !== 'function') throw new Error(`ACP driver runtime requires ${name}`);
  if (!dependencies.manager) throw new Error('ACP driver requires manager');
  return { create: input => new AcpAgentDriver(input, dependencies) };
}
