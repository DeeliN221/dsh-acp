import assert from 'node:assert/strict';
import { Session } from '@deepseek-ai/dsh-session';
import { buildForkSeed } from '@deepseek-ai/dsh-session';
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import { transplantEvents } from '../../src/history.mjs';

const base = [];
const src = Session.create('session-src');
const push = (type, data, opts) => { const e = src.append(type, data, opts); base.push(e); };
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
push('tool/result', { turn: 1, step: 2, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'a' }], isError: false }) }, { surfaceOp: 'append' });
push('step/end', { turn: 1, step: 2 });
push('turn/end', { turn: 1, reason: { kind: 'completed' } });
// leave a second turn open on purpose
push('turn/start', { turn: 2 });
push('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }, { surfaceOp: 'append' });

const { events, inherited } = transplantEvents(base);
assert.equal(events.some(e => e.type === 'execution/bound'), false);
assert.equal(events.some(e => e.type === 'plugin:acp/session-bound'), false);
assert.equal(events.some(e => e.type === 'model/selection'), false);
events.forEach((e, i) => assert.equal(e.seq, i, `seq ${i}`));
const seed = buildForkSeed(events, inherited - 1);
seed.forEach((e, i) => assert.equal(e.seq, i, `seed seq ${i}`));
assert.equal(seed[inherited].type, 'session/end-seed');
assert.ok(seed.some(e => e.type === 'turn/end' && e.data.turn === 2), 'open turn closed');

// The core accepts the transplanted history as a child Session.
const child = Session.create('session-child', seed, { version: 4, id: 'session-child', createdAt: Date.now(), cwd: '/tmp', isSeeded: true }, inherited);
assert.equal(child.snapshotEvents().length, seed.length);
console.log('history transplant ok:', base.length, '->', inherited, '->', seed.length);
