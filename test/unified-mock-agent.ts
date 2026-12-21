// Synthetic ACP fixture. Real stdio transport, no subscription/network access.
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const legacy = process.argv.includes('--legacy');
const unauthenticated = process.argv.includes('--unauthenticated');
const httpMcp = process.argv.includes('--http-mcp');
const sessions = new Map();
/** `session/set_model` is a DSH extension the SDK has no typed handler for. */
interface SetModelParams { sessionId: string; modelId: string }
const all = [
  { value: 'gemini-live', name: 'Gemini Live' }, { value: 'gemini-fail', name: 'Gemini Failure' },
  { value: 'claude-live', name: 'Claude Live' }, { value: 'claude-next', name: 'Claude Next' },
  { value: 'claude-fail', name: 'Claude Failure' }, { value: 'gpt-other', name: 'Other' },
];
const tiers = ['low', 'medium', 'high', 'xhigh'];
const configs = (s): SessionConfigOption[] => [{ id: 'runtime-model', name: 'Model', category: 'model', type: 'select', currentValue: s.model,
  options: [{ group: 'gemini', name: 'Google', options: all.filter(x => x.value.startsWith('gemini')) },
    { group: 'others', name: 'Other group', options: [...all.filter(x => !x.value.startsWith('gemini')), ...(s.dynamic ? [{ value: 'claude-dynamic', name: 'Claude Dynamic' }, { value: 'gemini-dynamic', name: 'Gemini Dynamic' }] : [])] }] },
  { id: 'thought', name: 'Thought', type: 'select', currentValue: 'on', options: [{ value: 'on', name: 'On' }] },
  // A real engine advertises the reasoning tiers as their own select; --no-effort
  // simulates an engine that exposes no tier at all.
  ...(process.argv.includes('--no-effort') ? [] : [{ id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select' as const,
    currentValue: s.effort ?? 'medium', options: tiers.map(value => ({ value, name: value })) }])];
const app = agent().onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: false, ...(httpMcp ? { mcpCapabilities: { http: true } } : {}) }, agentInfo: { name: 'synthetic unified ACP', version: '1' } }))
  .onRequest('session/new', ({ params }) => {
    if (unauthenticated) throw RequestError.authRequired();
    const sessionId = randomUUID(); const s = { model: process.argv.includes('--agy') ? 'gemini-live' : 'claude-live', dynamic: false, effort: 'medium', cwd: params.cwd };
    sessions.set(sessionId, s);
    // `models` is the DSH extension the Host reads; the stable NewSessionResponse
    // type does not model it, so the payload is built before it is returned.
    const response = { sessionId, models: { currentModelId: s.model, availableModels: all.map(o => ({ modelId: o.value, name: o.name })) }, ...(legacy ? {} : { configOptions: configs(s) }) };
    return response;
  })
  .onRequest('session/set_config_option', async ({ params }) => {
    const s = sessions.get(params.sessionId);
    if (process.argv.includes('--no-confirm')) return { configOptions: configs(s) };
    if (process.argv.includes('--slow-set')) await new Promise(r => setTimeout(r, 120));
    if (params.configId === 'reasoning_effort') { if (params.value === 'xhigh' && process.argv.includes('--refuse-xhigh')) throw new Error('Reasoning effort is not offered'); s.effort = params.value; return { configOptions: configs(s) }; }
    if (typeof params.value === 'string' && params.value.endsWith('fail')) throw new Error('Model switch refused');
    s.model = params.value; return { configOptions: configs(s) };
  })
  .onRequest('session/set_model', (params: unknown) => params as SetModelParams, ({ params }) => {
    if (params.modelId.endsWith('fail')) throw new Error('Model switch refused');
    sessions.get(params.sessionId).model = params.modelId; return {};
  })
  .onNotification('session/cancel', ({ params }) => sessions.get(params.sessionId)?.cancel?.())
  .onRequest('session/prompt', async ({ params, client }) => {
    const s = sessions.get(params.sessionId), first = params.prompt[0], text = first.type === 'text' ? first.text : undefined;
    await appendFile(join(s.cwd, 'received-prompts.log'), JSON.stringify({ sessionId: params.sessionId, text }) + '\n');
    if (text === 'auth-expired') throw RequestError.authRequired();
    const update = update => client.notify('session/update', { sessionId: params.sessionId, update });
    if (text === 'dynamic') { s.dynamic = true; await update({ sessionUpdate: 'config_option_update', configOptions: configs(s) }); }
    if (text === 'permission') {
      let cancel;
      const cancelled = new Promise(r => { cancel = () => r({ outcome: { outcome: 'cancelled' } }); }); s.cancel = cancel;
      await Promise.race([cancelled, client.request('session/request_permission', { sessionId: params.sessionId,
        toolCall: { toolCallId: 'same-tool', title: 'Synthetic write', kind: 'edit', status: 'pending' },
        options: [{ optionId: 'yes', name: 'Once', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] })]);
    }
    if (text === 'environment') await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ home: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME, token: process.env.GITHUB_TOKEN ?? null, key: process.env.GEMINI_API_KEY ?? null, cwd: s.cwd }) } });
    return { stopReason: 'end_turn' };
  });
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
