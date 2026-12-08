import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import {
  HANDOFF_SUMMARY_MAX_CHARS, HANDOFF_TRANSCRIPT_MAX_CHARS,
  artifactPaths, buildHandoffDigest, constraintLines, handoffMessages, renderHandoffTranscript, transcriptEntries,
  writeHandoffTranscript,
} from '../src/handoff.ts';
import { boundInheritance } from '../src/history.ts';

/** One event envelope; the extractors read only `type` and the payload fields. */
const event = (type: string, data: unknown, seq = 0): SessionEvent => ({ type, seq, time: 1, data }) as unknown as SessionEvent;
const user = (text: string, source?: unknown): SessionEvent =>
  event('user/message', { id: `u-${text.slice(0, 8)}`, role: 'user', content: [{ type: 'text', text }], ...(source === undefined ? {} : { source }) });
const assistant = (text: string): SessionEvent => event('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } });

test('handoff messages keep the conversation and skip produced context', () => {
  const messages = handoffMessages([
    event('permission/preset', { preset: 'ask' }),
    user('GOAL: fix the relay'),
    user('AGENTS: must not travel', { kind: 'agent-instructions', form: 'instructions', baseline: true }),
    user('SKILLS: catalog', { kind: 'skill-catalog', form: 'catalog', entries: [] }),
    user('', { kind: 'user' }),
    event('assistant/message', { message: { content: [{ type: 'reasoning', text: 'thinking only' }] } }),
    assistant('DONE: relay bounded'),
  ]);
  assert.deepEqual(messages, [
    { role: 'user', text: 'GOAL: fix the relay' },
    { role: 'assistant', text: 'DONE: relay bounded' },
  ]);
});

test('artifact paths come from tool arguments, deduplicated and newest last', () => {
  const paths = artifactPaths([
    event('tool/call', { arguments: JSON.stringify({ file_path: '/repo/src/a.ts', path: '/repo/src/a.ts' }) }),
    event('tool/call', { arguments: JSON.stringify({ command: 'cat /repo/docs/spec.md' }) }),
  ]);
  assert.deepEqual(paths, ['/repo/src/a.ts', '/repo/docs/spec.md']);
});

test('constraints are extracted from user instruction lines only', () => {
  const lines = constraintLines([
    { role: 'user', text: '背景说明，没有约束。\n- 必须保留 model/effort 对齐\n- 不要重启生产 DSH' },
    { role: 'assistant', text: 'must do the thing' },
  ]);
  assert.deepEqual(lines, ['必须保留 model/effort 对齐', '不要重启生产 DSH']);
});

test('digest carries goal, next step, artifacts, open items, constraints and the pointer', () => {
  const digest = buildHandoffDigest(
    [
      { role: 'user', text: 'GOAL: repair the ACP relay. Must not inject the raw transcript.' },
      { role: 'assistant', text: 'Working on it.' },
      { role: 'user', text: 'continue' },
      { role: 'assistant', text: 'NEXT: run the regression suite.' },
    ],
    { artifacts: ['/repo/src/handoff.ts'], pending: ['task note'], pointer: '/state/handoffs/session-x.md', sourceSessionId: 'session-x' },
  );
  assert.match(digest.text, /^【会话续跑交接摘要】/);
  assert.match(digest.text, /## 目标/);
  assert.match(digest.text, /会话最初指令：GOAL: repair the ACP relay/);
  assert.match(digest.text, /最近指令：continue/);
  assert.match(digest.text, /## 下一步/);
  assert.match(digest.text, /NEXT: run the regression suite/);
  assert.match(digest.text, /## 关键产物路径/);
  assert.match(digest.text, /\/repo\/src\/handoff\.ts/);
  assert.match(digest.text, /## 未决项/);
  assert.match(digest.text, /task note/);
  assert.match(digest.text, /## 已定决策与约束/);
  assert.match(digest.text, /完整原文（需要时按需读取）：\/state\/handoffs\/session-x\.md/);
  assert.doesNotMatch(digest.text, /用户：|助手：/);
  assert.equal(digest.truncated, false);
  assert.equal(digest.pointer, '/state/handoffs/session-x.md');
});

test('an empty conversation still yields a usable minimal digest', () => {
  const digest = buildHandoffDigest([]);
  assert.match(digest.text, /^【会话续跑交接摘要】/);
  assert.match(digest.text, /没有可见的用户指令/);
  assert.match(digest.text, /保留在本 DSH 会话记录中/);
  assert.equal(digest.messages, 0);
  assert.equal(digest.truncated, false);
});

test('the digest is bounded, marks the cut, and never exceeds its budget', () => {
  const long = Array.from({ length: 200 }, (_, index) => ({ role: 'user' as const, text: `instruction ${index} ` + 'x'.repeat(400) }));
  const digest = buildHandoffDigest(long, { pointer: '/state/handoffs/session-big.md' });
  assert.ok(digest.truncated);
  assert.ok(digest.chars <= HANDOFF_SUMMARY_MAX_CHARS, `chars ${digest.chars} must stay within ${HANDOFF_SUMMARY_MAX_CHARS}`);
  assert.match(digest.text, new RegExp(`交接摘要已按 ${HANDOFF_SUMMARY_MAX_CHARS} 字符预算截断`));
  assert.match(digest.text, /完整原文见 \/state\/handoffs\/session-big\.md/);
  assert.ok(digest.sourceChars > digest.chars);
});

test('malformed events never break extraction, digest or export', () => {
  const circular = { self: undefined };
  circular.self = circular;
  const malformed = [
    null,
    undefined,
    {},
    { type: 'user/message' },
    { type: 'user/message', data: null },
    event('user/message', { content: 'not-an-array' }),
    event('user/message', { content: [null, { type: 'text', text: 42 }, { type: 'text' }] }),
    event('assistant/message', { message: { content: [null, { type: 'tool-call' }, { type: 'text', text: 'kept answer' }] } }),
    { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'kept tool output' }], isError: true } } },
    event('tool/call', { arguments: circular }),
  ];
  assert.doesNotThrow(() => handoffMessages(malformed));
  assert.deepEqual(handoffMessages(malformed), [{ role: 'assistant', text: 'kept answer' }]);
  assert.doesNotThrow(() => transcriptEntries(malformed));
  assert.doesNotThrow(() => artifactPaths(malformed));
  assert.deepEqual(artifactPaths(malformed), []);
  const digest = buildHandoffDigest([{ role: 'user', text: 'survives' }], { artifacts: artifactPaths(malformed) });
  assert.match(digest.text, /会话最初指令：survives/);
  assert.doesNotThrow(() => renderHandoffTranscript(transcriptEntries(malformed), { sessionId: 'session-malformed' }));
  const transcript = renderHandoffTranscript(transcriptEntries(malformed), { sessionId: 'session-malformed' });
  assert.match(transcript, /kept answer/);
  assert.match(transcript, /kept tool output/);
});

test('the transcript export is written for on-demand reading and is itself bounded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-handoff-'));
  const text = renderHandoffTranscript([{ role: 'user', text: 'ORIGINAL-DETAIL' }, { role: 'assistant', text: 'ANSWER' }], { sessionId: 'session-y' });
  assert.match(text, /ORIGINAL-DETAIL/);
  const path = await writeHandoffTranscript(dir, 'session-y', text);
  assert.match(path, /handoffs\/session-y\.md$/);
  assert.match(await readFile(path, 'utf8'), /ANSWER/);
  const huge = renderHandoffTranscript(
    [{ role: 'user', text: 'a'.repeat(HANDOFF_TRANSCRIPT_MAX_CHARS + 10) }, { role: 'user', text: 'small-tail' }],
    { sessionId: 'session-z' },
  );
  assert.ok(huge.length <= HANDOFF_TRANSCRIPT_MAX_CHARS + 400);
  // A message too large to export is skipped and counted; later small ones still land.
  assert.match(huge, /small-tail/);
  assert.match(huge, /导出已达 .* 字符上限，另省略 1 条消息/);
});

/** A two-turn conversation whose tool output dominates the payload. */
function conversation(): SessionEvent[] {
  const events: SessionEvent[] = [];
  let seq = 0;
  const push = (type: string, data: unknown): void => { events.push(event(type, data, seq++)); };
  for (const turn of [1, 2]) {
    push('turn/start', { turn });
    push('user/message', { id: `u${turn}`, role: 'user', content: [{ type: 'text', text: `goal ${turn}` }] });
    push('tool/result', { turn, step: 1, message: { role: 'tool', content: [{ type: 'text', text: `${'z'.repeat(5000)}${turn}` }] } });
    push('turn/end', { turn, reason: { kind: 'completed' } });
  }
  return events;
}

test('an inheritance under budget is copied unchanged', () => {
  const bounded = boundInheritance(conversation(), 10_000_000);
  assert.equal(bounded.truncated, false);
  assert.equal(bounded.droppedEvents, 0);
  assert.equal(bounded.cappedResults, 0);
  assert.equal(bounded.events.length, 8);
});

test('an over-budget inheritance caps long tool output and drops the oldest turn', () => {
  const bounded = boundInheritance(conversation(), 2000);
  assert.ok(bounded.truncated);
  assert.ok(bounded.cappedResults >= 1, 'long tool results are capped');
  assert.ok(bounded.droppedEvents >= 1, 'the oldest turn is dropped, not the newest');
  assert.ok(bounded.keptChars <= 2000, `kept ${bounded.keptChars} characters`);
  const types = bounded.events.map(entry => entry.type);
  assert.deepEqual(types, ['turn/start', 'user/message', 'tool/result', 'turn/end']);
  assert.match(JSON.stringify(bounded.events), /goal 2/);
  assert.doesNotMatch(JSON.stringify(bounded.events), /goal 1/);
  assert.match(JSON.stringify(bounded.events), /已按会话接力预算截断/);
  // Renumbered contiguously for the fork contract.
  assert.deepEqual(bounded.events.map(entry => entry.seq), [0, 1, 2, 3]);
});
