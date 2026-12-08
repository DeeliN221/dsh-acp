import assert from 'node:assert/strict';
import { Session } from '@deepseek-ai/dsh-session';
import type {
  SessionEvent, SessionEventMap, SessionEventType, SessionId, SessionLogOffset, SessionSeq, SurfaceIntent,
} from '@deepseek-ai/dsh-session';
import { buildForkSeed, canonicalHeader } from '@deepseek-ai/dsh-session';
import { createAssistantMessage, createDeveloperMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import type { ToolCallId } from '@deepseek-ai/dsh-llm';
import { transplantEvents } from '../../src/history.ts';

const base: SessionEvent[] = [];
const src = Session.create('session-src' as SessionId);
/**
 * Append one raw log record. The fixture writes external-engine bookkeeping
 * (`execution/bound`, `plugin:acp/*`) that the core event map does not model,
 * so the type and payload are asserted once at this boundary.
 */
const push = (type: string, data: unknown, opts?: SurfaceIntent) => {
  const event = src.append(type as SessionEventType, data as SessionEventMap[SessionEventType], opts);
  base.push(event);
  return event;
};
push('execution/bound', { execution: 'acp' });
push('model/selection', { provider: 'acp:agy', model: 'gemini-4-hydrogen' });
push('plugin:acp/session-bound', { engine: 'agy', externalSessionId: 'x' });
push('permission/preset', { preset: 'danger-full-access' });
push('turn/start', { turn: 1 });
push('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
push('step/start', { turn: 1, step: 1 });
push('assistant/message', {
  turn: 1, step: 1,
  message: createAssistantMessage({ content: [{ type: 'text', text: '在' }], source: { provider: 'acp:agy', model: 'gemini-4-hydrogen' } }),
  stream: [],
}, { surfaceOp: 'append' });
push('step/end', { turn: 1, step: 1 });
push('step/start', { turn: 1, step: 2 });
push('tool/call', { turn: 1, step: 2, callId: 'c1', name: 'bash', arguments: '{"command":"ls","description":"list"}' });
push('tool/result', { turn: 1, step: 2, message: createToolResultMessage({ callId: 'c1' as ToolCallId, content: [{ type: 'text', text: 'a' }], isError: false }) }, { surfaceOp: 'append' });
push('step/end', { turn: 1, step: 2 });
push('turn/end', { turn: 1, reason: { kind: 'completed' } });
// leave a second turn open on purpose
push('turn/start', { turn: 2 });
push('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
// The native engine declared a tool mid-conversation, then announced it: the
// live core refuses this message once its request header is gone, so the
// announcement is exactly what a transplant must not carry over.
const header = push('request/header', {
  header: canonicalHeader({ config: { provider: 'native', model: 'deepseek-v4-pro' }, tools: [{ name: 'bash', description: '运行命令', parameters: { type: 'object' } }] }),
  reason: 'change',
});
push('developer/message', {
  turn: 2, step: 1,
  message: createDeveloperMessage({ source: { kind: 'user' }, content: [{ type: 'tool-addition', toolName: 'bash' }] }),
  headerSeq: header.seq,
}, { surfaceOp: 'append' });

const { events, inherited } = transplantEvents(base);
// Record types the core map does not model are compared through a plain string view.
const types: readonly string[] = events.map(e => e.type);
assert.equal(types.includes('execution/bound'), false);
assert.equal(types.includes('plugin:acp/session-bound'), false);
assert.equal(events.some(e => e.type === 'model/selection'), false);
assert.equal(types.includes('request/header'), false, 'a request header is engine-bound');
assert.equal(types.includes('developer/message'), false, 'a tool announcement goes with its header');
events.forEach((e, i) => assert.equal(e.seq, i, `seq ${i}`));
const seed = buildForkSeed(events, (inherited - 1) as SessionSeq);
seed.forEach((e, i) => assert.equal(e.seq, i, `seed seq ${i}`));
assert.equal(seed[inherited].type, 'session/end-seed');
assert.ok(seed.some(e => e.type === 'turn/end' && e.data.turn === 2), 'open turn closed');

// The core accepts the transplanted history as a child Session.
const child = Session.create('session-child' as SessionId, seed, { version: 4, id: 'session-child' as SessionId, createdAt: Date.now(), cwd: '/tmp', isSeeded: true }, inherited as SessionLogOffset);
assert.equal(child.snapshotEvents().length, seed.length);
console.log('history transplant ok:', base.length, '->', inherited, '->', seed.length);
