import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { transplantEvents } from '../src/history.ts';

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
