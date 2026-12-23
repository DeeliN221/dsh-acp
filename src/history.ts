import type { SessionEvent } from '@deepseek-ai/dsh-session';

/**
 * Build a seed for continuing one conversation on another execution engine.
 *
 * A DSH Session binds its execution engine durably (`execution/bound` cannot
 * change), so switching between a subscription CLI and a native model is a new
 * Session. To keep the conversation visually continuous, the new Session
 * inherits the source's messages and tool rows; engine-bound bookkeeping is
 * removed because it describes the old engine, not the continuation. A request
 * header travels with neither its context nor the developer message announcing
 * the tools it added: the receiving engine declares its own tools, and the
 * announcement is rejected once its header is gone.
 */

/** Event types that represent actual conversation turns or visible messages. */
const CONVERSATION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'user/message',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
]);

/** Session-level policy/setup records carried onto a fresh non-seeded Session. */
const SETUP_EVENT_TYPES: ReadonlySet<string> = new Set([
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'plan/mode',
]);

/**
 * Whether a session log contains actual conversation history rather than only
 * initial session setup metadata (such as permission/sandbox/approval defaults).
 *
 * A brand-new conversation has no messages or turns, so continuing it on
 * another engine must NOT be seeded with `session/end-seed` (`inherited: true`),
 * which would otherwise display an "inherited history" divider on an empty chat.
 */
export function hasConversationHistory(events: readonly SessionEvent[] = []): boolean {
  return events.some((event) => event && typeof event.type === 'string' && CONVERSATION_EVENT_TYPES.has(event.type));
}

/**
 * Extract session-level setup events (permission preset, sandbox, approval, plan)
 * to replay onto a fresh non-seeded Session when switching a blank conversation.
 */
export function extractSetupEvents(events: readonly SessionEvent[] = []): Array<{ type: string; data: unknown }> {
  const out: Array<{ type: string; data: unknown }> = [];
  for (const event of events) {
    if (!event || typeof event.type !== 'string' || !SETUP_EVENT_TYPES.has(event.type)) continue;
    out.push({ type: event.type, data: (event as { data?: unknown }).data });
  }
  return out;
}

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
    || type === 'request/context'
    || type === 'llm/retry'
    || type === 'llm/retry-started'
    // A source Session's own inherited or resume boundary describes where that
    // log was cut, not visible history. The new Session writes its own marker
    // through the fork seed, so copying an ancestor marker would leave a stale
    // boundary inside the inherited prefix.
    || type === 'session/end-seed';
}

interface ShadowedSpan {
  shadowedRange: { start: number; end: number };
  shadowedSeqs: number[];
}

function shadowedSpan(event: SessionEvent): ShadowedSpan | undefined {
  const type = String(event.type);
  if (type !== 'compaction/summary' && type !== 'compaction/prune') return undefined;
  const span = event.data as unknown as Partial<ShadowedSpan>;
  if (!span?.shadowedRange || !Array.isArray(span.shadowedSeqs)) return undefined;
  return { shadowedRange: span.shadowedRange, shadowedSeqs: span.shadowedSeqs };
}

/**
 * Read the cross-event references a copied record carries.
 *
 * Surface edits, tool announcements, and generated titles refer to earlier
 * records. The copied log keeps these references only when their targets travel.
 *
 * @param event - one source event.
 * @returns the referenced seqs and payload references that need remapping.
 */
function crossReferences(event: SessionEvent): { refs: number[]; announcement: boolean; header?: number; titleSources?: number[] } {
  const record = event as { surfaceOp?: unknown; sourceEventSeqs?: unknown; data?: unknown };
  const sources = Array.isArray(record.sourceEventSeqs) ? (record.sourceEventSeqs as number[]) : [];
  const operation = record.surfaceOp !== null && typeof record.surfaceOp === 'object'
    ? (record.surfaceOp as { startSeq?: number; endSeq?: number })
    : undefined;
  const data = record.data;
  const type = String(event.type);
  const titleRefs = (type === 'session/title' || type === 'session/title-llm-request')
    ? (data as { messageSeqs?: unknown } | undefined)?.messageSeqs
    : undefined;
  const titleSources = Array.isArray(titleRefs) ? titleRefs as number[] : undefined;
  // The announcement only exists in a developer message, and a tool addition
  // requires its header: a malformed reference is unsatisfiable on arrival.
  const announcement = event.type === 'developer/message'
    && data !== null && typeof data === 'object' && Object.hasOwn(data as object, 'headerSeq');
  const rawHeader = announcement ? (data as { headerSeq?: unknown }).headerSeq : undefined;
  const header = typeof rawHeader === 'number' ? rawHeader : undefined;
  const shadowed = shadowedSpan(event);
  const refs = [
    ...sources,
    ...(operation === undefined ? [] : [operation.startSeq, operation.endSeq]),
    ...(header === undefined ? [] : [header]),
    ...(titleSources ?? []),
    ...(shadowed === undefined ? [] : [shadowed.shadowedRange.start, shadowed.shadowedRange.end, ...shadowed.shadowedSeqs]),
  ].filter((value): value is number => typeof value === 'number');
  return { refs, announcement, ...(header === undefined ? {} : { header }), ...(titleSources === undefined ? {} : { titleSources }) };
}

/**
 * Re-point one record's cross-event references at its copied positions.
 *
 * @param event - the source record.
 * @param seq - its seq in the copy.
 * @param position - source seq to copied position.
 * @returns a copy of the record with remapped references.
 */
function remap(event: SessionEvent, seq: number, position: Map<number, number>): SessionEvent {
  const record = event as { surfaceOp?: unknown; sourceEventSeqs?: unknown; data?: unknown };
  const sources = Array.isArray(record.sourceEventSeqs) ? (record.sourceEventSeqs as number[]) : undefined;
  const operation = record.surfaceOp !== null && typeof record.surfaceOp === 'object'
    ? (record.surfaceOp as { startSeq?: number; endSeq?: number })
    : undefined;
  const { header, titleSources } = crossReferences(event);
  const shadowed = shadowedSpan(event);
  return {
    ...event,
    seq,
    ...(operation === undefined ? {} : {
      surfaceOp: {
        ...operation,
        startSeq: position.get(operation.startSeq as number)!,
        endSeq: position.get(operation.endSeq as number)!,
      },
    }),
    ...(sources === undefined ? {} : { sourceEventSeqs: sources.map((value) => position.get(value)!) }),
    ...(header === undefined && titleSources === undefined && shadowed === undefined ? {} : {
      data: {
        ...(record.data as object),
        ...(header === undefined ? {} : { headerSeq: position.get(header)! }),
        ...(titleSources === undefined ? {} : { messageSeqs: titleSources.map(value => position.get(value)!) }),
        ...(shadowed === undefined ? {} : {
          shadowedRange: {
            start: position.get(shadowed.shadowedRange.start)!,
            end: position.get(shadowed.shadowedRange.end)!,
          },
          shadowedSeqs: shadowed.shadowedSeqs.map(value => position.get(value)!),
        }),
      },
    }),
  } as unknown as SessionEvent;
}

/**
 * Copy a source log for inheritance under a new Session identity.
 *
 * Sequence numbers are renumbered contiguously from zero (the source prefix is
 * copied anyway, and fork validation requires a contiguous log). Surface
 * events are preserved in order; only engine-bound records and the source's
 * own seed boundary markers are dropped, and so is a record whose cross-event
 * reference names a record that did not travel. The receiving Session's fork
 * seed supplies its single inherited boundary at the new cut.
 * References are rewritten only once the surviving set stops changing: a pass
 * that rewrote them while still dropping records would leave a reference
 * pointing at a position that a later pass vacates.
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
  // A shadow price and its immediate replacement are one operation. Keep the
  // pair together when filtering, so a dropped replacement cannot arm an
  // unrelated one that becomes adjacent in the copy.
  const partner = new Map<number, number>();
  for (const [index, event] of events.entries()) {
    const span = shadowedSpan(event);
    const next = events[index + 1];
    const op = next?.surfaceOp;
    if (!span || !next || !op || typeof op !== 'object') continue;
    if (op.startSeq === span.shadowedRange.start && op.endSeq === span.shadowedRange.end) {
      partner.set(event.seq, next.seq);
      partner.set(next.seq, event.seq);
    }
  }
  for (;;) {
    const position = new Map<number, number>();
    kept.forEach((event, index) => position.set(event.seq, index));
    // A reference to a record this copy skipped cannot be satisfied here, and
    // an announcement is only valid while its header travels with it.
    const next = kept.filter((event) => {
      const { refs, announcement, header } = crossReferences(event);
      const paired = partner.get(event.seq);
      if ((paired !== undefined && !position.has(paired)) || refs.some((value) => !position.has(value))) return false;
      return !announcement || (header !== undefined && kept[position.get(header)!]?.type === 'request/header');
    });
    if (next.length === kept.length) {
      return { events: next.map((event, index) => remap(event, index, position)), inherited: next.length };
    }
    kept = next;
  }
}
