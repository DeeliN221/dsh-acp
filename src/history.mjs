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
function isEngineBound(type) {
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
 * @param {readonly {type: string, seq?: number, time?: number, data?: any}[]} events - source session events in order.
 * @returns {{events: {type: string, seq: number, time: number, data: any}[], inherited: number}} seed prefix and its length.
 */
export function transplantEvents(events = []) {
  const kept = [];
  for (const event of events) {
    if (!event || typeof event.type !== 'string' || isEngineBound(event.type)) continue;
    kept.push({ ...event, seq: kept.length });
  }
  return { events: kept, inherited: kept.length };
}
