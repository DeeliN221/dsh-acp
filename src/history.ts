import type { SessionEvent } from '@deepseek-ai/dsh-session';

/**
 * Build a seed for continuing one conversation on another execution engine.
 *
 * A DSH Session binds its execution engine durably (`execution/bound` cannot
 * change), so switching between a subscription CLI and a native model is a new
 * Session. To keep the conversation visually continuous, the new Session
 * inherits the source's messages and tool rows; engine-bound bookkeeping is
 * removed because it describes the old engine, not the continuation.
 */

/** Engine-bound records that must not travel to a different execution engine. */
function isEngineBound(type: string): boolean {
  return type === 'execution/bound'
    || type === 'execution/model-confirmed'
    || type.startsWith('plugin:acp/')
    || type === 'approval/asked'
    || type === 'approval/decided'
    || type.startsWith('agent/inbox/')
    // A recorded selection or request belongs to the engine that produced it.
    || type === 'model/selection'
    || type === 'request/header'
    || type === 'request/context';
}

/**
 * Copy a source log for inheritance under a new Session identity.
 *
 * Sequence numbers are renumbered contiguously from zero (the source prefix is
 * copied anyway, and fork validation requires a contiguous log). Surface
 * events are preserved in order; only engine-bound records are dropped.
 *
 * @param events - source session events in order.
 * @returns seed prefix and its length.
 */
export function transplantEvents(events: readonly SessionEvent[] = []): { events: SessionEvent[]; inherited: number } {
  let kept: SessionEvent[] = [];
  for (const event of events) {
    if (!event || typeof event.type !== 'string' || isEngineBound(event.type)) continue;
    kept.push(event);
  }
  // Surface metadata names absolute seqs, and dropping engine-bound records
  // shifts them: rewrite every reference to the copied position, and drop an
  // event whose surface target did not travel instead of leaving it dangling
  // (`sourceEventSeqs must reference earlier events`).
  for (;;) {
    const position = new Map<number, number>();
    kept.forEach((event, index) => position.set(event.seq, index));
    const next: SessionEvent[] = [];
    let dropped = false;
    for (const event of kept) {
      const record = event as { surfaceOp?: unknown; sourceEventSeqs?: unknown };
      const surfaceOp = record.surfaceOp;
      const sources = Array.isArray(record.sourceEventSeqs) ? (record.sourceEventSeqs as number[]) : undefined;
      const operation = surfaceOp !== null && typeof surfaceOp === 'object'
        ? (surfaceOp as { startSeq?: number; endSeq?: number })
        : undefined;
      const refs = [
        ...(sources ?? []),
        ...(operation ? [operation.startSeq, operation.endSeq] : []),
      ].filter((value): value is number => typeof value === 'number');
      // A reference to a record this copy skipped cannot be satisfied here.
      if (refs.some((value) => !position.has(value))) { dropped = true; continue; }
      const mappedOp = operation
        ? { ...operation, startSeq: position.get(operation.startSeq as number)!, endSeq: position.get(operation.endSeq as number)! }
        : surfaceOp;
      next.push({
        ...event,
        seq: next.length,
        ...(operation ? { surfaceOp: mappedOp } : {}),
        ...(sources ? { sourceEventSeqs: sources.map((value) => position.get(value)!) } : {}),
      } as unknown as SessionEvent);
    }
    kept = next;
    if (!dropped) return { events: kept, inherited: kept.length };
  }
}
