/**
 * Map ACP tool-call notifications onto the session events the native DSH tool
 * UI already renders, so a subscription turn shows the same tool rows, states
 * and expandable output as a directly executed turn.
 *
 * ACP is the client side of the protocol here: the subscription CLI decides which
 * tools it runs and reports `tool_call` / `tool_call_update` updates. Only the
 * presentation mapping lives here; no tool is executed by DSH.
 */

/** ACP tool kinds that have a first-class native row with matching arguments. */
const NAME_BY_KIND: Readonly<Record<string, string>> = Object.freeze({
  execute: 'bash',
  read: 'read',
  edit: 'edit',
  write: 'write',
  delete: 'write',
  search: 'grep',
  move: 'write',
});

/**
 * One ACP tool-call content item. Protocol payloads are open-ended, so only the
 * members this mapping reads are named: an inline `content` text or a `diff`.
 */
export interface ToolCallContent {
  type?: string;
  content?: { type?: string; text?: string };
  path?: string;
  oldText?: string;
  newText?: string;
}

/**
 * One ACP tool call or tool-call update: the fields this presentation mapping reads.
 * `rawInput`/`rawOutput` stay untyped because the engine chooses their shape.
 */
export interface ToolCallUpdate {
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  content?: readonly ToolCallContent[];
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: readonly { path?: string }[];
}

/** One textual result block handed to the native tool row. */
export interface ToolResultTextBlock {
  type: 'text';
  text: string;
}

const pickString = (...values: unknown[]): string | undefined => {
  for (const value of values) if (typeof value === 'string' && value.length) return value;
  return undefined;
};

function firstPath(update?: ToolCallUpdate): string | undefined {
  // JSON boundary: a raw input may name the path under any of the protocol's keys.
  const raw = (update?.rawInput ?? {}) as Record<string, unknown>;
  return pickString(
    raw.file_path,
    raw.filePath,
    raw.path,
    raw.absolute_path,
    update?.locations?.[0]?.path,
  );
}

/**
 * Native row name for one ACP tool call. Unknown kinds keep a stable generic
 * wire name so the tool layer renders its neutral row instead of leaking an
 * engine-specific label into the conversation.
 *
 * @param update - ACP tool call or update payload.
 * @returns wire tool name understood by the client tool layer.
 */
export function nativeToolName(update?: ToolCallUpdate): string {
  return NAME_BY_KIND[update?.kind ?? ''] ?? 'acp_tool';
}

/**
 * Rebuild arguments in the shape the native row's own formatter reads.
 *
 * @param update - ACP tool call payload.
 * @returns JSON argument text for `tool/call`.
 */
export function nativeArguments(update?: ToolCallUpdate): string {
  // JSON boundary: a raw input object names its arguments freely per engine.
  const raw: Record<string, unknown> = update?.rawInput && typeof update.rawInput === 'object' ? update.rawInput as Record<string, unknown> : {};
  const name = nativeToolName(update);
  const path = firstPath(update);
  let args: Record<string, unknown>;
  switch (name) {
    case 'bash':
      args = {
        command: pickString(raw.command, raw.commandLine, raw.cmd, raw.script, update?.title),
        description: pickString(raw.description, update?.title, '执行订阅 CLI 的工具调用'),
      };
      break;
    case 'read':
      args = { file_path: path };
      break;
    case 'edit':
      args = {
        file_path: path,
        old_string: pickString(raw.old_string, raw.oldText, raw.old_str),
        new_string: pickString(raw.new_string, raw.newText, raw.new_str),
      };
      break;
    case 'write':
      args = { file_path: path, content: pickString(raw.content, raw.text, raw.newText) };
      break;
    case 'grep':
      args = { pattern: pickString(raw.pattern, raw.query, update?.title), path };
      break;
    default:
      args = raw;
  }
  for (const key of Object.keys(args)) if (args[key] === undefined) delete args[key];
  return JSON.stringify(args);
}

/**
 * Convert ACP tool-call content into model-facing result blocks. Diffs stay
 * readable text; terminal handles carry no content of their own and are skipped.
 *
 * @param update - ACP tool call update payload.
 * @returns result blocks.
 */
export function toolResultBlocks(update?: ToolCallUpdate): readonly ToolResultTextBlock[] {
  const blocks: ToolResultTextBlock[] = [];
  const push = (text: unknown): void => { if (typeof text === 'string' && text.length) blocks.push({ type: 'text', text }); };
  for (const item of Array.isArray(update?.content) ? update.content : []) {
    if (item?.type === 'content' && item.content?.type === 'text') push(item.content.text);
    else if (item?.type === 'diff') {
      const lines: string[] = [];
      if (typeof item.path === 'string') lines.push(item.path);
      if (typeof item.oldText === 'string' && item.oldText.length) lines.push(item.oldText.replace(/^/gm, '- '));
      if (typeof item.newText === 'string' && item.newText.length) lines.push(item.newText.replace(/^/gm, '+ '));
      push(lines.join('\n'));
    }
  }
  if (Array.isArray(update?.rawOutput)) for (const item of update.rawOutput) {
    if (item?.type === 'text') push(item.text);
  }
  if (!blocks.length && typeof update?.title === 'string') push(update.title);
  return blocks;
}

/**
 * Whether an ACP tool-call update reports the call's terminal state.
 *
 * @param update - ACP tool call update payload.
 * @returns true when the call finished (successfully or not).
 */
export function isSettledToolCall(update?: ToolCallUpdate): boolean {
  return update?.status === 'completed' || update?.status === 'failed';
}

export interface AgyQuestion {
  id: string;
  question: string;
  options: { label: string }[];
  multiSelect: boolean;
}

/** The ACP SDK may strip the nonstandard name, leaving only the title and rawInput. */
export function agyQuestions(update: ToolCallUpdate): AgyQuestion[] | undefined {
  if (update.name ? update.name !== 'ask_question' : update.title !== 'Run ask_question') return;
  const items = (update.rawInput as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(items) || !items.length) return;
  const questions: AgyQuestion[] = [];
  for (const item of items) {
    if (typeof item?.question !== 'string' || !item.question.trim()) return;
    const options = item.options ?? [];
    if (!Array.isArray(options) || !options.every(label => typeof label === 'string' && label.trim())) return;
    questions.push({ id: String(questions.length + 1), question: item.question,
      options: options.map(label => ({ label })), multiSelect: item.is_multi_select === true });
  }
  return questions;
}
