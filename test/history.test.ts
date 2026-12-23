import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { transplantEvents, hasConversationHistory, extractSetupEvents } from '../src/history.ts';

/** A minimal envelope; the transplant only reads type, seq and surface fields. */
const event = (seq: number, type: string, extra: Record<string, unknown> = {}): SessionEvent =>
  ({ type, seq, time: 1, data: {}, ...extra }) as unknown as SessionEvent;

test('surface references move to the copied position', () => {
  const source = [
    event(0, 'turn/start'),
    event(1, 'user/message', { surfaceOp: 'append' }),
    event(2, 'execution/bound'), // engine-bound, dropped
    event(3, 'assistant/message', { surfaceOp: 'append' }),
    event(4, 'tool/result', {
      surfaceOp: { startSeq: 1, endSeq: 3 },
      sourceEventSeqs: [1, 3],
    }),
  ];
  const { events, inherited } = transplantEvents(source);
  assert.equal(inherited, 4);
  assert.deepEqual(events.map((e) => e.seq), [0, 1, 2, 3]);
  const replacement = events[3] as unknown as { surfaceOp: { startSeq: number; endSeq: number }; sourceEventSeqs: number[] };
  assert.deepEqual(replacement.surfaceOp, { startSeq: 1, endSeq: 2 }, 'seq 1 and 3 shifted to 1 and 2');
  assert.deepEqual(replacement.sourceEventSeqs, [1, 2]);
  for (const e of events) {
    for (const ref of (e as unknown as { sourceEventSeqs?: number[] }).sourceEventSeqs ?? []) {
      assert.ok(ref < e.seq, `reference ${ref} must precede seq ${e.seq}`);
    }
  }
});

test('a surface event whose target did not travel is dropped', () => {
  const source = [
    event(0, 'turn/start'),
    event(1, 'model/selection'), // engine-bound target of the replacement
    event(2, 'tool/result', { surfaceOp: { startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] }),
    event(3, 'assistant/message', { surfaceOp: 'append' }),
  ];
  const { events, inherited } = transplantEvents(source);
  assert.equal(inherited, 2);
  assert.deepEqual(events.map((e) => e.type), ['turn/start', 'assistant/message']);
  assert.deepEqual(events.map((e) => e.seq), [0, 1]);
});

test('appended records keep their metadata when nothing moves', () => {
  const source = [event(0, 'turn/start'), event(1, 'user/message', { surfaceOp: 'append' })];
  const { events } = transplantEvents(source);
  assert.deepEqual(events.map((e) => e.seq), [0, 1]);
  assert.equal((events[1] as unknown as { surfaceOp: unknown }).surfaceOp, 'append');
});

test('a tool announcement travels with neither the header nor the message', () => {
  // The live core rejects this pair when it arrives without the header:
  // `invalid seed event at index N: developer/message headerSeq must reference
  // an earlier request/header`. The announcement names tools only that header
  // declared, so it must not travel either.
  const source = [
    event(0, 'turn/start'),
    event(1, 'request/header', { data: { header: { config: { provider: 'native', model: 'm' } }, reason: 'initial' } }),
    event(2, 'developer/message', { data: { turn: 1, step: 1, headerSeq: 1, message: { role: 'developer', content: [] } }, surfaceOp: 'append' }),
    event(3, 'assistant/message', { surfaceOp: { startSeq: 2, endSeq: 2 } }),
    event(4, 'assistant/message', { surfaceOp: 'append' }),
  ];
  const { events, inherited } = transplantEvents(source);
  assert.deepEqual(events.map((e) => e.type), ['turn/start', 'assistant/message']);
  assert.equal(inherited, 2, 'the replacement targeting the announcement goes too');
  assert.deepEqual(events.map((e) => e.seq), [0, 1]);
});

test('request retries stay with the source model', () => {
  const { events } = transplantEvents([
    event(0, 'request/header'),
    event(1, 'llm/retry'),
    event(2, 'llm/retry-started'),
    event(3, 'assistant/message', { surfaceOp: 'append' }),
  ]);
  assert.deepEqual(events.map(event => event.type), ['assistant/message']);
});

test('a developer message without a header reference still travels', () => {
  const source = [
    event(0, 'turn/start'),
    event(1, 'developer/message', { data: { turn: 1, step: 1, message: { role: 'developer', content: [] } }, surfaceOp: 'append' }),
  ];
  const { events, inherited } = transplantEvents(source);
  assert.deepEqual(events.map((e) => e.type), ['turn/start', 'developer/message']);
  assert.equal(inherited, 2);
});

test('brand-new session setup events are not treated as conversation history', () => {
  const blank = [
    event(0, 'permission/preset', { data: { preset: 'danger-full-access' } }),
    event(1, 'sandbox/mode', { data: { mode: 'danger-full-access' } }),
    event(2, 'approval/policy', { data: { policy: 'ask' } }),
  ];
  assert.equal(hasConversationHistory([]), false);
  assert.equal(hasConversationHistory(blank), false);
  assert.deepEqual(extractSetupEvents(blank), [
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', data: { policy: 'ask' } },
  ]);
  assert.equal(hasConversationHistory([...blank, event(3, 'user/message')]), true);
});

for (const type of ['compaction/prune', 'compaction/summary']) {
  test(`${type} remaps the shadow price with its replacement`, () => {
    const source = [
      event(0, 'model/selection'),
      event(1, 'tool/result', { surfaceOp: 'append' }),
      event(2, 'assistant/message', { surfaceOp: 'append' }),
      event(3, type, { data: { shadowedRange: { start: 1, end: 2 }, shadowedSeqs: [1, 2], shadowedTokenCount: 23 } }),
      event(4, 'user/message', { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [1, 2, 3] }),
    ];
    const { events } = transplantEvents(source);
    assert.deepEqual(events[2]?.data, { shadowedRange: { start: 0, end: 1 }, shadowedSeqs: [0, 1], shadowedTokenCount: 23 });
    assert.deepEqual(events[3]?.surfaceOp, { op: 'replace', startSeq: 0, endSeq: 1 });
    assert.deepEqual(events[3]?.sourceEventSeqs, [0, 1, 2]);
  });
}

test('an orphaned shadow price cannot attach to the next surviving replacement', () => {
  const source = [
    event(0, 'user/message', { surfaceOp: 'append' }),
    event(1, 'assistant/message', { surfaceOp: 'append' }),
    event(2, 'request/header'),
    event(3, 'compaction/prune', { data: { shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 23 } }),
    event(4, 'user/message', { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0, 2] }),
    event(5, 'user/message', { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] }),
  ];
  const { events } = transplantEvents(source);
  assert.deepEqual(events.map(e => e.type), ['user/message', 'assistant/message', 'user/message']);
  assert.deepEqual(events[2]?.surfaceOp, { op: 'replace', startSeq: 1, endSeq: 1 });
});

test('a source seed boundary does not travel into the next seed', () => {
  const source = [
    event(0, 'turn/start'),
    event(1, 'user/message', { surfaceOp: 'append' }),
    event(2, 'session/end-seed', { data: { inherited: true } }),
    event(3, 'turn/end'),
    event(4, 'session/end-seed', { data: {} }),
    event(5, 'user/message', { surfaceOp: 'append' }),
    event(6, 'turn/start', { data: { turn: 2 } }),
  ];
  const { events, inherited } = transplantEvents(source);
  assert.deepEqual(events.map(e => e.type), ['turn/start', 'user/message', 'turn/end', 'user/message', 'turn/start']);
  assert.ok(!events.some(e => e.type === 'session/end-seed'));
  assert.equal(inherited, 5);
  assert.deepEqual(events.map(e => e.seq), [0, 1, 2, 3, 4]);
});
