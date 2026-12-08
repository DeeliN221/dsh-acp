import { randomUUID } from 'node:crypto';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { RELAY_INHERIT_MAX_CHARS, relayedPayloadSize } from './handoff.ts';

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
    || type === 'request/context';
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
  const refs = [
    ...sources,
    ...(operation === undefined ? [] : [operation.startSeq, operation.endSeq]),
    ...(header === undefined ? [] : [header]),
    ...(titleSources ?? []),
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
    ...(header === undefined && titleSources === undefined ? {} : {
      data: {
        ...(record.data as object),
        ...(header === undefined ? {} : { headerSeq: position.get(header)! }),
        ...(titleSources === undefined ? {} : { messageSeqs: titleSources.map(value => position.get(value)!) }),
      },
    }),
  } as unknown as SessionEvent;
}

/**
 * Copy a source log for inheritance under a new Session identity.
 *
 * Sequence numbers are renumbered contiguously from zero (the source prefix is
 * copied anyway, and fork validation requires a contiguous log). Surface
 * events are preserved in order; only engine-bound records are dropped, and so
 * is a record whose cross-event reference names a record that did not travel.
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
  for (;;) {
    const position = new Map<number, number>();
    kept.forEach((event, index) => position.set(event.seq, index));
    // A reference to a record this copy skipped cannot be satisfied here, and
    // an announcement is only valid while its header travels with it.
    const next = kept.filter((event) => {
      const { refs, announcement, header } = crossReferences(event);
      if (refs.some((value) => !position.has(value))) return false;
      return !announcement || (header !== undefined && kept[position.get(header)!]?.type === 'request/header');
    });
    if (next.length === kept.length) {
      return { events: next.map((event, index) => remap(event, index, position)), inherited: next.length };
    }
    kept = next;
  }
}

/**
 * Reserve the first system node for a native Session seeded with ACP history.
 * An empty head carries no instructions and lets the native prompt be logged
 * after the inherited messages while keeping the Session readable on reopen.
 * @param events - The contiguous retained seed before fork repair.
 * @returns The seed with its surface head and event references aligned.
 */
export function ensureNativeSystemHead(events: SessionEvent[]): SessionEvent[] {
  const index = events.findIndex(event => event.surfaceOp !== undefined);
  const first = events[index];
  if (first === undefined || first.type === 'system/message') return events;

  const prefix = events.slice(0, index);
  const tail = events.slice(index);
  const turn = prefix.findLast(event => event.type === 'turn/start')?.data.turn;
  const stepIndex = events.findIndex(event => event.type === 'step/start' && event.data.turn === turn);
  const opening = events[stepIndex];
  if (opening?.type !== 'step/start') throw new Error('Cannot reserve a system head without an initial step');
  if (stepIndex > index) {
    // ACP can log the user message before opening its first step.
    prefix.push({ ...opening, time: first.time });
    tail.splice(stepIndex - index, 1);
  }
  const head: SessionEvent<'system/message'> = {
    type: 'system/message',
    seq: events.length as SessionEvent['seq'],
    time: first.time,
    data: {
      ...opening.data,
      message: {
        id: randomUUID() as SessionEvent<'system/message'>['data']['message']['id'],
        role: 'system',
        content: [],
        source: { kind: 'system-prompt', sections: [] },
      },
    },
    surfaceOp: 'append',
  };
  return transplantEvents([...prefix, head, ...tail]).events;
}

/** First-pass cap for one inherited tool result (the bulk of a working session). */
const RELAY_TOOL_RESULT_CAP = 1200;
/** Second-pass cap once the inherited turns still exceed the relay budget. */
const RELAY_TOOL_RESULT_FLOOR = 200;

/** Outcome of bounding one relay's inherited conversation payload. */
export interface BoundedInheritance {
  /** The retained log, renumbered contiguously only when records were dropped. */
  readonly events: SessionEvent[];
  /** Number of inherited events (the `inheritedEventCount` a seed reports). */
  readonly inherited: number;
  /** Model-facing characters the unbounded conversation would have carried. */
  readonly sourceChars: number;
  /** Model-facing characters the retained conversation carries. */
  readonly keptChars: number;
  /** Whole turns (or records) the bound dropped. */
  readonly droppedEvents: number;
  /** Long tool results whose text was capped. */
  readonly cappedResults: number;
  /** Whether anything was dropped or capped (the digest must say so). */
  readonly truncated: boolean;
}

/** Marker appended to a capped tool result; it names why the text is short. */
function cappedToolResultMarker(originalChars: number): string {
  return `\n…（工具输出原文 ${originalChars} 字符，已按会话接力预算截断；完整原文见导出的交接记录）`;
}

/** Replace one tool result's over-long text blocks with a capped copy. */
function capToolResult(event: SessionEvent, cap: number): { readonly event: SessionEvent; readonly capped: boolean } {
  const data = event.data as { readonly message?: { readonly content?: unknown } } | undefined;
  const content = data?.message?.content;
  if (!Array.isArray(content)) return { event, capped: false };
  let total = 0;
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { readonly type?: unknown }).type === 'text') {
      const text = (block as { readonly text?: unknown }).text;
      if (typeof text === 'string') total += text.length;
    }
  }
  if (total <= cap) return { event, capped: false };
  let used = 0;
  const blocks = content.map((block) => {
    if (!block || typeof block !== 'object' || (block as { readonly type?: unknown }).type !== 'text') return block;
    const text = (block as { readonly text?: unknown }).text;
    if (typeof text !== 'string') return block;
    const room = Math.max(0, cap - used);
    used += Math.min(room, text.length);
    return { ...(block as Record<string, unknown>), text: text.slice(0, room) + cappedToolResultMarker(text.length) };
  });
  return {
    event: { ...event, data: { ...(event.data as Record<string, unknown>), message: { ...(data!.message as Record<string, unknown>), content: blocks } } } as unknown as SessionEvent,
    capped: true,
  };
}

/** Split a transplanted log into leading setup records and whole turns. */
function relaySegments(events: readonly SessionEvent[]): { readonly head: SessionEvent[]; readonly turns: SessionEvent[][] } {
  const head: SessionEvent[] = [];
  const turns: SessionEvent[][] = [];
  for (const event of events) {
    if (event.type === 'turn/start') turns.push([event]);
    else if (turns.length === 0) head.push(event);
    else turns[turns.length - 1]!.push(event);
  }
  return { head, turns };
}

/** Sum of the model-facing payload of one event list. */
function payloadOf(events: readonly SessionEvent[]): number {
  let total = 0;
  for (const event of events) total += relayedPayloadSize([event]);
  return total;
}

/**
 * Bound what one cross-engine relay may carry into the new Session.
 *
 * A native Session sends its inherited log to its model on the first turn, so
 * an unbounded transplant (a measured 12.3 M characters of mostly tool output)
 * fails that turn outright. The bound keeps the conversation readable: long
 * tool results are capped first, and only when whole turns still exceed the
 * budget are the oldest turns dropped. The dropped part is what the relay's
 * handoff digest points back at, on disk and in the source Session.
 *
 * @param events - transplanted log, contiguous seqs from zero.
 * @param budget - hard model-facing character budget for the inherited payload.
 * @returns the retained log plus what the bound had to change.
 */
export function boundInheritance(
  events: readonly SessionEvent[] = [],
  budget = RELAY_INHERIT_MAX_CHARS,
): BoundedInheritance {
  const sourceChars = payloadOf(events);
  if (sourceChars <= budget) {
    return { events: [...events], inherited: events.length, sourceChars, keptChars: sourceChars, droppedEvents: 0, cappedResults: 0, truncated: false };
  }
  // First pass: keep every turn visible, cap long tool output only.
  let cappedResults = 0;
  let capped = events.map((event) => {
    if (event.type !== 'tool/result') return event;
    const result = capToolResult(event, RELAY_TOOL_RESULT_CAP);
    if (result.capped) cappedResults += 1;
    return result.event;
  });
  let keptChars = payloadOf(capped);
  if (keptChars <= budget) {
    return { events: capped, inherited: capped.length, sourceChars, keptChars, droppedEvents: 0, cappedResults, truncated: true };
  }
  // Second pass: drop whole turns from the oldest end, always keeping the newest.
  const { head, turns } = relaySegments(capped);
  const selected: SessionEvent[][] = [];
  let total = payloadOf(head);
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    const chars = payloadOf(turn);
    if (selected.length > 0 && total + chars > budget) break;
    selected.unshift(turn);
    total += chars;
  }
  const droppedTurns = turns.length - selected.length;
  const retainedTurns = selected.flat();
  // The continuation starts its inherited turn sequence at one.
  const resequenced = droppedTurns === 0 ? retainedTurns : retainedTurns.map(event => {
    const data = event.data;
    if (!data || typeof data !== 'object' || !('turn' in data) || typeof data.turn !== 'number') return event;
    return { ...event, data: { ...data, turn: data.turn - droppedTurns } } as SessionEvent;
  });
  let retained = [...head, ...resequenced];
  keptChars = payloadOf(retained);
  if (keptChars > budget) {
    // A single turn is larger than the budget: cap its tool output to the floor.
    retained = retained.map((event) => {
      if (event.type !== 'tool/result') return event;
      const result = capToolResult(event, RELAY_TOOL_RESULT_FLOOR);
      if (result.capped) cappedResults += 1;
      return result.event;
    });
    keptChars = payloadOf(retained);
  }
  // Renumber and drop records whose cross-event references did not survive.
  const { events: renumbered, inherited } = transplantEvents(retained);
  return {
    events: renumbered,
    inherited,
    sourceChars,
    keptChars: payloadOf(renumbered),
    droppedEvents: events.length - retained.length + (retained.length - inherited),
    cappedResults,
    truncated: true,
  };
}
