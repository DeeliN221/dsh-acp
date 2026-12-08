/** User-facing subscription failures; raw protocol detail stays in diagnostic records. */
const messages = Object.freeze({
  approval: '工具审批暂时不可用，本次操作已取消，请重试。',
  login: '此订阅需要登录，请完成登录后重新加载模型列表。',
  quota: '此订阅的可用额度不足，请检查额度或切换订阅。',
  rate: '请求过于频繁，请稍后重试。',
  limit: '当前订阅打开的对话过多，请先归档不用的对话。',
  archive: '此对话已结束连接，历史记录仍保留，请新建对话继续。',
  model: '此订阅当前不提供所选模型，请重新选择。',
  confirmation: '模型切换未完成，请重新选择后再发送。',
  effort: '此订阅不支持所选思考档位，请更换档位后重试。',
  connection: '连接暂时中断，请重试；若持续失败，请检查网络。',
  unavailable: '此订阅暂时不可用，请稍后重试或切换订阅。',
});
// Exact first-party copy only: arbitrary upstream text, including Chinese,
// must still be classified or replaced instead of leaking into the UI.
const publicMessages = new Set([...Object.values(messages),
  '当前订阅暂不支持此操作，请在本回合结束后发送普通消息。',
  '消息格式无效，请重新发送。',
  '此订阅当前仅支持文字输入。',
  '此订阅当前仅支持文字与图片输入。',
  '此订阅当前仅支持文字、图片与文件附件输入。',
  '当前订阅未声明图片输入能力，请移除图片后重试。',
  '图片格式不受支持，请使用 PNG、JPEG、WebP 或 GIF。',
  '图片附件读取不可用，请仅发送文字内容。',
  '图片读取失败，请重新上传后重试。',
  '插话正在处理中，请稍后重试。',
  '请输入 1–32000 个字符。',
  '模型尚未确认，请重新选择后再发送。',
  '模型选择尚未同步，请重新选择后再发送。',
  '此对话已结束，请新建对话继续。',
  '此对话仅保留历史记录，请新建对话继续。',
  '请等待当前回合结束后重试。',
  '待登录：请完成此订阅的登录后重新加载模型列表',
  '订阅连接已结束，请重新加载模型列表',
  '此订阅暂无可用模型，请检查登录与订阅状态',
]);
// A last-resort failure carries its first cause, so one sentence can no longer
// hide "setEffort is not a function" behind "the subscription is unavailable".
const CAUSE_LIMIT = 120;
const UNAVAILABLE_HEAD = messages.unavailable.replace(/。$/, '');
/**
 * Redact credentials from any engine/Host error text before it is recorded.
 * @param error - raw failure: an Error, wire text, or a bare thrown value.
 * @returns the redacted message, capped at 600 characters.
 */
export function diagnosticMessage(error: unknown): string {
  // Error/JSON boundary: a failure may be an Error, a message string, or any thrown value.
  const failure = error as { message?: unknown } | null | undefined;
  return String(failure?.message ?? error)
    .replace(/(?:Bearer\s+|Basic\s+|gh[pousr]_|github_pat_|sk-[A-Za-z0-9_-]{8,}|xox[abps]-)[^\s"']+/gi, '[已隐藏]')
    .replace(/((?:token|secret|credential|api[_-]?key|password|passwd)["'\s:=]+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[已隐藏]')
    .slice(0, 600);
}
/**
 * Single-line, redacted excerpt of one unclassified failure.
 *
 * Absolute paths are replaced too: a Host path identifies a deployment detail
 * without helping the user, while the adapter/tool name does point at the cause.
 * @param message - raw failure text.
 * @returns at most 120 characters, whitespace-collapsed, never empty.
 */
export function causeExcerpt(message: unknown): string {
  const text = diagnosticMessage(message)
    .replace(/(?:\/|~\/)[\w.@%+-]+(?:\/[\w.@%+-]+)*/g, '<路径>')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '未知错误';
  return text.length > CAUSE_LIMIT ? `${text.slice(0, CAUSE_LIMIT - 1)}…` : text;
}
/**
 * Map one engine/Host failure onto exact user-facing copy.
 * @param error - the failure to classify.
 * @returns first-party copy; the last resort adds a redacted cause excerpt.
 */
export function subscriptionFailure(error: unknown): string {
  const message = diagnosticMessage(error);
  // Already-presented copy stays byte-identical, including the last-resort form.
  if (publicMessages.has(message) || message.startsWith(UNAVAILABLE_HEAD)) return message;
  if (/approval|审批/i.test(message)) return messages.approval;
  if (/auth(?:entication|orization)?|unauthori[sz]ed|not logged|log[ -]?in|sign[ -]?in|credential|token.*expir|待登录/i.test(message)) return messages.login;
  if (/quota|insufficient.*credit|usage limit|额度/i.test(message)) return messages.quota;
  if (/rate.?limit|too many requests|429/i.test(message)) return messages.rate;
  if (/active session limit/i.test(message)) return messages.limit;
  if (/archiv|cannot resume|readonly|session closed|shutting down/i.test(message)) return messages.archive;
  if (/not advertised/i.test(message)) return messages.model;
  if (/confirm.*model|model.*confirm|model switch|switch.*model/i.test(message)) return messages.confirmation;
  if (/reasoning effort|thought_level|thinking level|思考档位/i.test(message)) return messages.effort;
  if (/transport|network|fetch failed|timed? ?out|timeout|ECONN|ENOTFOUND|connection|disconnected/i.test(message)) return messages.connection;
  return `${UNAVAILABLE_HEAD}（原因：${causeExcerpt(message)}）`;
}
