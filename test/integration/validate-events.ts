import { Session } from '@deepseek-ai/dsh-session';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm';
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm';

const s = Session.create('session-validate' as SessionId);
s.append('turn/start', { turn: 1 });
s.append('user/message', { id: 'm1' as MessageId, role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
s.append('step/start', { turn: 1, step: 1 });
s.append('assistant/message', {
  turn: 1, step: 1,
  message: createAssistantMessage({ content: [{ type: 'text', text: '看看' }], source: { provider: 'acp:copilot', model: 'claude-sonnet-5.5' } }),
  stream: [],
  usage: { inputTokens: 1, outputTokens: 1 },
}, { surfaceOp: 'append' });
s.append('step/end', { turn: 1, step: 1 });
s.append('step/start', { turn: 1, step: 2 });
s.append('assistant/message', {
  turn: 1, step: 2,
  message: createAssistantMessage({ content: [{ type: 'tool-call', id: 'call-1' as ToolCallId, name: 'bash', arguments: '{"command":"ls","description":"list"}' }], source: { provider: 'acp:copilot', model: 'claude-sonnet-5.5' } }),
  stream: [],
}, { surfaceOp: 'append' });
s.append('tool/call', { turn: 1, step: 2, callId: 'call-1' as ToolCallId, name: 'bash', arguments: '{"command":"ls","description":"list"}' });
s.append('tool/result', { turn: 1, step: 2, message: createToolResultMessage({ callId: 'call-1' as ToolCallId, content: [{ type: 'text', text: 'a.txt' }], isError: false }) }, { surfaceOp: 'append' });
s.append('step/end', { turn: 1, step: 2 });
s.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
console.log('valid', s.snapshotEvents().length, 'events');

// Parity: the records a subscription turn now writes must pass the same schema.
// `request/context` is the client's context-window source, the image user
// message carries a durable attachment reference, and every attempt settles
// with a self-consistent usage sample so the per-turn panel stays derivable.
const parity = Session.create('session-parity' as SessionId);
parity.append('turn/start', { turn: 1 });
parity.append('request/context', { provider: 'acp:copilot', model: 'claude-sonnet-5.5', contextWindow: 200000 });
parity.append('user/message', {
  id: 'm2' as MessageId,
  role: 'user',
  content: [
    { type: 'text', text: '这张图' },
    { type: 'image', attachment: { attachmentId: 'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
  ],
  source: { kind: 'user' },
}, { surfaceOp: 'append' });
parity.append('step/start', { turn: 1, step: 1 });
parity.append('assistant/message', {
  turn: 1, step: 1,
  message: createAssistantMessage({ content: [{ type: 'text', text: '收到' }], source: { provider: 'acp:copilot', model: 'claude-sonnet-5.5' } }),
  stream: [],
  usage: { inputTokens: 0, outputTokens: 2, totalTokens: 2 },
}, { surfaceOp: 'append' });
parity.append('step/end', { turn: 1, step: 1 });
parity.append('step/start', { turn: 1, step: 2 });
parity.append('assistant/message', {
  turn: 1, step: 2,
  message: createAssistantMessage({ content: [{ type: 'text', text: '完成' }], source: { provider: 'acp:copilot', model: 'claude-sonnet-5.5' } }),
  stream: [],
  usage: { inputTokens: 24539, outputTokens: 1, totalTokens: 24540 },
}, { surfaceOp: 'append' });
parity.append('step/end', { turn: 1, step: 2 });
parity.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
console.log('parity valid', parity.snapshotEvents().length, 'events');
