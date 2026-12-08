import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Bounded, structured handoff between two conversations that relay one task.
 *
 * A relay hands a conversation to a second engine: a rebuilt ACP CLI that lost
 * its upstream session, or a native model that continues a subscription
 * conversation. Copying the whole visible transcript into that second
 * conversation is unbounded (one measured case moved 12.3 M characters, mostly
 * tool output, and the first request then exceeded a 1 M-token context window)
 * and unusable even when it fits, because the receiving agent cannot read the
 * part it needs first. This module keeps a small structured digest for the
 * model, writes the original transcript to disk, and leaves only a pointer, so
 * the receiving agent reads more on demand instead of receiving everything.
 *
 * The digest is extracted deterministically from the durable Session log — this
 * plugin never calls a model of its own — so it states facts (goal, constraints,
 * artifact paths, pending items, next step) instead of summarizing prose.
 */

/** Hard budget for the model-facing handoff digest injected into a relay. */
export const HANDOFF_SUMMARY_MAX_CHARS = 6000
/** Bound for one digest section, so one verbose section cannot crowd out the rest. */
export const HANDOFF_SECTION_MAX_CHARS = 1200
/** Bound for the plaintext transcript written beside a digest (the on-demand read target). */
export const HANDOFF_TRANSCRIPT_MAX_CHARS = 2_000_000
/**
 * Hard budget for the conversation payload one cross-engine relay may inherit.
 *
 * A native Session sends its whole log to the model on every turn, so an
 * unbounded inherited prefix is a first-request failure waiting for a large
 * conversation. ~200 k characters is roughly 50 k tokens, which leaves room for
 * the system prompt, tool schema and the new turn on the smallest windows in
 * use; the rest stays in the source Session and the exported transcript.
 */
export const RELAY_INHERIT_MAX_CHARS = 200_000
/** Context kinds that are produced context, never conversation: they are replayed separately. */
const CONTEXT_MESSAGE_KINDS: ReadonlySet<string> = new Set(['agent-instructions', 'skill-catalog', 'handoff'])

/** One extracted visible message; `text` is already trimmed of empty blocks. */
export interface HandoffMessage {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

/** One transcript entry offered for on-demand reading; tool rows are readable there too. */
export interface HandoffEntry {
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
}

/** One deterministic digest produced for a relay. */
export interface HandoffDigest {
  /** Model-facing text; always starts with the handoff header. */
  readonly text: string
  readonly chars: number
  /** Characters of visible conversation the digest was extracted from. */
  readonly sourceChars: number
  readonly messages: number
  /** Whether any section or message was omitted, capped or clipped. */
  readonly truncated: boolean
  /** Absolute path of the exported transcript, when one was written. */
  readonly pointer?: string
  /** Titles of the sections the digest actually carries. */
  readonly sections: readonly string[]
}

/** Everything the digest may draw on beyond the visible messages. */
export interface HandoffOptions {
  /** Queued-but-undelivered context (the Session inbox), shown as open items. */
  readonly pending?: readonly string[]
  /** Artifact paths collected from tool calls, newest last. */
  readonly artifacts?: readonly string[]
  /** Absolute path of the exported transcript. */
  readonly pointer?: string
  /** Source Session the transcript was exported from. */
  readonly sourceSessionId?: string
  /** Hard budget override (tests use a small one). */
  readonly budget?: number
  /** Extra one-line note, e.g. what a bound dropped before the digest was built. */
  readonly note?: string
}

/** One message-shaped value's content blocks, when it has any. */
function contentBlocks(value: unknown): readonly Record<string, unknown>[] {
  if (!value || typeof value !== 'object') return []
  const content = (value as { readonly content?: unknown }).content
  return Array.isArray(content) ? (content as readonly Record<string, unknown>[]).filter(block => block !== null && typeof block === 'object') : []
}

/** Read the text blocks of one message-shaped value, ignoring reasoning and tool rows. */
function messageText(value: unknown): string {
  if (!value || typeof value !== 'object') return ''
  const content = (value as { readonly content?: unknown }).content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const record = block as { readonly type?: unknown; readonly text?: unknown; readonly attachment?: { readonly name?: unknown } }
    if (record.type === 'text' && typeof record.text === 'string' && record.text) parts.push(record.text)
    else if (record.type === 'image') parts.push('[图片]')
    else if (record.type === 'file') {
      const name = record.attachment?.name
      parts.push(typeof name === 'string' && name ? `[附件：${name}]` : '[附件]')
    }
  }
  return parts.join('\n')
}

/** Extract the visible user/assistant conversation from a durable Session log. */
export function handoffMessages(
  events: readonly { readonly type?: unknown; readonly data?: unknown }[] = [],
  skipKinds: ReadonlySet<string> = CONTEXT_MESSAGE_KINDS,
): HandoffMessage[] {
  const messages: HandoffMessage[] = []
  for (const event of events) {
    if (event?.type === 'user/message') {
      const data = event.data as { readonly source?: { readonly kind?: unknown } } | undefined
      const kind = data?.source?.kind
      if (typeof kind === 'string' && skipKinds.has(kind)) continue
      const text = messageText(data).trim()
      if (text) messages.push({ role: 'user', text })
    } else if (event?.type === 'assistant/message') {
      const data = event.data as { readonly message?: unknown } | undefined
      const text = messageText(data?.message).trim()
      if (text) messages.push({ role: 'assistant', text })
    }
  }
  return messages
}

/**
 * Extract everything a reader needs to resume by reading: the conversation, and
 * the tool calls/outputs that produced it.
 *
 * The digest never pastes tool output (it is the bulk of a working session and
 * mostly irrelevant to the next step), but the exported transcript is the
 * on-demand copy, so a reader that needs one command's output finds it there.
 */
export function transcriptEntries(
  events: readonly { readonly type?: unknown; readonly data?: unknown }[] = [],
  skipKinds: ReadonlySet<string> = CONTEXT_MESSAGE_KINDS,
): HandoffEntry[] {
  const entries: HandoffEntry[] = []
  for (const event of events) {
    if (event?.type === 'user/message') {
      const data = event.data as { readonly source?: { readonly kind?: unknown } } | undefined
      const kind = data?.source?.kind
      if (typeof kind === 'string' && skipKinds.has(kind)) continue
      const text = messageText(data).trim()
      if (text) entries.push({ role: 'user', text })
    } else if (event?.type === 'assistant/message') {
      const message = (event.data as { readonly message?: unknown } | undefined)?.message
      const text = messageText(message).trim()
      if (text) entries.push({ role: 'assistant', text })
      for (const block of contentBlocks(message)) {
        if (block.type !== 'tool-call') continue
        const name = typeof block.name === 'string' ? block.name : 'tool'
        const args = typeof block.arguments === 'string' ? block.arguments : safeStringify(block.arguments)
        entries.push({ role: 'tool', text: `调用 ${name} ${args}`.slice(0, 4000) })
      }
    } else if (event?.type === 'tool/result') {
      const message = (event.data as { readonly message?: unknown } | undefined)?.message
      const text = messageText(message).trim()
      if (!text) continue
      const failed = (message as { readonly isError?: unknown } | undefined)?.isError === true
      entries.push({ role: 'tool', text: `${failed ? '工具错误：' : '工具输出：'}${text}` })
    }
  }
  return entries
}

/** Characters the receiving model would see for one relayed event. */
export function relayedPayloadChars(event: { readonly type?: unknown; readonly data?: unknown }): number {
  const data = event?.data as
    | { readonly arguments?: unknown; readonly message?: unknown; readonly content?: unknown }
    | undefined
  switch (event?.type) {
    case 'user/message':
      return messageText(data).length
    case 'assistant/message':
      return messageText(data?.message).length
    case 'tool/call': {
      const args = data?.arguments
      if (typeof args === 'string') return args.length
      try {
        return args === undefined ? 0 : JSON.stringify(args).length
      } catch {
        return 0
      }
    }
    case 'tool/result':
      return messageText(data?.message).length
    default:
      return 0
  }
}

/** Sum of what a model would see if these events were sent as one conversation. */
export function relayedPayloadSize(events: readonly { readonly type?: unknown; readonly data?: unknown }[]): number {
  let total = 0
  for (const event of events) total += relayedPayloadChars(event)
  return total
}

/** Absolute paths mentioned in tool arguments, newest last and deduplicated. */
export function artifactPaths(
  events: readonly { readonly type?: unknown; readonly data?: unknown }[] = [],
  limit = 12,
): string[] {
  const found: string[] = []
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    const args = (event.data as { readonly arguments?: unknown } | undefined)?.arguments
    const text = typeof args === 'string' ? args : safeStringify(args)
    if (!text) continue
    for (const match of text.matchAll(/(?:^|[\s"'`=(,;:[{])((?:~|\/)[^\s"'`()<>,;]+)/g)) {
      const raw = match[1]
      if (!raw) continue
      const path = raw.replace(/[.,;:)\]}]+$/, '')
      if (path.length < 3 || path.length > 300 || path.startsWith('//') || path.includes('://')) continue
      found.push(path)
    }
  }
  const unique: string[] = []
  for (const path of found) if (!unique.includes(path)) unique.push(path)
  return unique.slice(-limit)
}

function safeStringify(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/** Lines of user instruction that read like a standing decision or a constraint. */
export function constraintLines(
  messages: readonly HandoffMessage[] = [],
  limit = 6,
): string[] {
  const lines: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const raw of message.text.split('\n')) {
      const line = raw.replace(/^\s*(?:[-*·]|\d+[.)])\s*/, '').trim()
      if (line.length < 8 || line.length > 200) continue
      if (!/(必须|务必|不得|不要|禁止|只能|仅|只允许|不能|绝不|never|must|only|do not|don't|avoid)/i.test(line)) continue
      if (!lines.includes(line)) lines.push(line)
    }
  }
  return lines.slice(-limit)
}

/** Clip one excerpt from the head, marking the cut so a reader knows text is missing. */
function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** Clip one excerpt from the tail, for the most recent output where the ending matters. */
function clipTail(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `…${flat.slice(-max + 1)}`
}

/**
 * Build the bounded, structured digest a relayed engine may read.
 *
 * Sections are added in usefulness order (goal, next step, artifact paths, open
 * items, constraints) so a tight budget drops the least useful first. The
 * original transcript is never pasted: only short excerpts are, and the record
 * section carries the path where the full text can be read on demand.
 */
export function buildHandoffDigest(
  messages: readonly HandoffMessage[] = [],
  options: HandoffOptions = {},
): HandoffDigest {
  const budget = Math.max(400, options.budget ?? HANDOFF_SUMMARY_MAX_CHARS)
  const sourceChars = messages.reduce((total, message) => total + message.text.length, 0)
  const users = messages.filter(message => message.role === 'user')
  const first = users[0]
  const last = users[users.length - 1]
  const finalAssistant = messages.filter(message => message.role === 'assistant').at(-1)
  const header =
    '【会话续跑交接摘要】外部 CLI 进程已重建，原引擎上下文不可用。以下是从本 DSH 会话记录提取的交接信息（不是原文对话），' +
    '请视为已经发生的上下文，直接接续回答，不要复述本摘要。'
  const pointerLine = options.pointer === undefined
    ? '- 完整原文：保留在本 DSH 会话记录中'
    : `- 完整原文（需要时按需读取）：${options.pointer}`
  const recordLine = `- 来源会话：${options.sourceSessionId ?? '本会话'}；可见消息 ${messages.length} 条 / ${sourceChars} 字符`
  const done: { readonly title: string; readonly body: string }[] = []
  let used = header.length
  let clipped = false
  const clipLine = (text: string, max: number): string => {
    const value = clip(text, max)
    if (value !== text.replace(/\s+/g, ' ').trim()) clipped = true
    return value
  }
  /** Append one section whole, or clipped, never past the reserved tail. */
  const add = (title: string, lines: readonly string[]): boolean => {
    const reserve = pointerLine.length + recordLine.length + 320
    const room = budget - used - reserve
    if (room < 80) return false
    const body = [`## ${title}`, ...lines].join('\n')
    if (body.length <= room) {
      done.push({ title, body })
      used += body.length + 1
      return true
    }
    const clippedBody = body.length <= HANDOFF_SECTION_MAX_CHARS ? body : body.slice(0, HANDOFF_SECTION_MAX_CHARS)
    const kept = clippedBody.slice(0, Math.max(80, room - 24))
    done.push({ title, body: `${kept}\n…` })
    used += kept.length + 3
    clipped = true
    return true
  }
  const goal: string[] = []
  if (first) goal.push(`- 会话最初指令：${clipLine(first.text, 240)}`)
  if (last && last !== first) goal.push(`- 最近指令：${clipLine(last.text, 240)}`)
  if (!goal.length) goal.push('- （本会话没有可见的用户指令）')
  add('目标', goal)
  const next: string[] = []
  if (finalAssistant) {
    const tail = clipTail(finalAssistant.text, 600)
    if (tail !== finalAssistant.text.replace(/\s+/g, ' ').trim()) clipped = true
    next.push(`- 最近一次助手输出（截尾）：${tail}`)
  } else next.push('- （尚无助手输出）')
  add('下一步', next)
  const artifacts = (options.artifacts ?? []).slice(-12)
  if (artifacts.length) add('关键产物路径', artifacts.map(path => `- ${clipLine(path, 200)}`))
  const pending = (options.pending ?? []).slice(-5)
  if (pending.length) add('未决项（排队中，尚未投递给引擎）', pending.map(item => `- ${clipLine(item, 160)}`))
  const constraints = constraintLines(messages)
  if (constraints.length) add('已定决策与约束（用户原话摘录）', constraints.map(line => `- ${clipLine(line, 160)}`))
  const tail: string[] = ['## 原始记录', recordLine]
  if (options.note) tail.push(`- ${options.note}`)
  tail.push(pointerLine)
  let text = [header, ...done.map(section => section.body), tail.join('\n')].join('\n\n')
  if (clipped || text.length > budget) {
    const omitted = Math.max(0, text.length - budget)
    const marker = `…（交接摘要已按 ${budget} 字符预算截断${omitted > 0 ? `，约省略 ${omitted} 字符` : ''}；完整原文见 ${options.pointer ?? '本 DSH 会话记录'}）`
    text = `${text.length > budget - marker.length - 1 ? text.slice(0, Math.max(0, budget - marker.length - 2)) : text}\n\n${marker}`
    clipped = true
  }
  return {
    text,
    chars: text.length,
    sourceChars,
    messages: messages.length,
    truncated: clipped,
    ...(options.pointer === undefined ? {} : { pointer: options.pointer }),
    sections: done.map(section => section.title),
  }
}

/** Render the original visible conversation for on-demand reading. */
export function renderHandoffTranscript(
  messages: readonly HandoffEntry[] = [],
  meta: { readonly sessionId?: string; readonly at?: string; readonly note?: string } = {},
): string {
  const lines = [
    '# DSH 会话续跑原文导出',
    '',
    `- 会话：${meta.sessionId ?? '（未知）'}`,
    `- 导出时间：${meta.at ?? new Date().toISOString()}`,
    ...(meta.note === undefined ? [] : [`- 说明：${meta.note}`]),
    '',
  ]
  let used = lines.join('\n').length
  let omitted = 0
  for (const message of messages) {
    const role = message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '工具'
    const chunk = `\n## ${role}\n\n${message.text}\n`
    if (used + chunk.length > HANDOFF_TRANSCRIPT_MAX_CHARS) {
      omitted += 1
      continue
    }
    lines.push(chunk)
    used += chunk.length
  }
  if (omitted > 0) lines.push(`\n…（导出已达 ${HANDOFF_TRANSCRIPT_MAX_CHARS} 字符上限，另省略 ${omitted} 条消息）\n`)
  return lines.join('\n')
}

/** File name of an exported transcript, for durable records that keep paths out. */
export function handoffFileName(path: string): string {
  return path.split('/').at(-1) || path;
}

/**
 * Write the transcript next to a stable per-Session file so a pointer stays valid.
 *
 * @param directory - plugin state directory; the file lands in its `handoffs/` child.
 * @param sessionId - Session the transcript belongs to; sanitized for a file name.
 * @param text - rendered transcript.
 * @returns the absolute path the digest points at.
 */
export async function writeHandoffTranscript(directory: string, sessionId: string, text: string): Promise<string> {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_') || 'session'
  const root = join(directory, 'handoffs')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const path = join(root, `${safe}.md`)
  await writeFile(path, text, { mode: 0o600 })
  return path
}
