// Run after npm run build, passing the directory containing the DSH Host's node_modules.
import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { HANDOFF_SUMMARY_MAX_CHARS } from '../../src/handoff.ts';

assert(process.argv[2], 'Usage: node test/integration/relay-native-preset.mjs <DSH runtime directory> [ACP host artifact]');
const packages = resolve(process.argv[2], 'node_modules', '@deepseek-ai');
const artifact = process.argv[3] ? pathToFileURL(resolve(process.argv[3])) : new URL('../../dist/mainchat-host.js', import.meta.url);
const moduleUrl = (name, entry = 'lib/index.js') => pathToFileURL(join(packages, name, entry)).href;
const load = (name, entry) => import(moduleUrl(name, entry));
const { Context } = await load('cordis');
const { LlmAdapter, createUserMessage } = await load('dsh-llm');
const { ApiSessionAgentController } = await load('dsh-api-session-controller', 'lib/types/agent.js');
const { SessionCommandController } = await load('dsh-api-session-controller', 'lib/types/commands.js');
const { MainChatAcp } = await import(artifact.href);
const route = { provider: 'probe', model: 'native-target', reasoningEffort: 'high' };
const defaultRoute = { ...route, model: 'native-default' };
const requiredTools = ['subagent', 'subagent_fork', 'read', 'bash'];
const permissionEvents = new Set(['permission/preset', 'sandbox/mode', 'approval/policy']);
const permissions = events => events.filter(event => permissionEvents.has(event.type)).map(({ type, data }) => ({ type, data }));
const messageText = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const send = async (agent, text, source = { kind: 'user' }) => {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }));
  await agent.whenIdle();
};

class ProbeAdapter extends LlmAdapter {
  calls = [];
  async listModels(provider) {
    return [route.model, defaultRoute.model].map(model => ({ provider, id: model, name: model }));
  }
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, defaultMaxTokens: 1024, reasoning: { efforts: [{ id: 'high', name: 'High' }] } };
  }
  async *stream(request) {
    this.calls.push(request);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'probe' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'probe' } };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

const sourcePreset = 'relay-source-preset';
const chosenPreset = 'relay-chosen-preset';

async function mountNativeRuntime(ctx, { cwd, sessions, defaultPreset, adapter, savedSelections }) {
  ctx.baseUrl = import.meta.url;
  async function mount(name, config) {
    const plugin = await load(name);
    await ctx.plugin(plugin.default ?? plugin, config);
  }
  for (const name of [
    'cordis-plugin-loader', 'dsh-llm', 'dsh-session-store', 'dsh-session-projection',
    'dsh-system-prompt', 'dsh-fs-local', 'dsh-working-directory', 'dsh-tools', 'dsh-tool-registry-native',
    'dsh-agent', 'dsh-session-query', 'dsh-subagent', 'dsh-subagent-spawn-in-process', 'dsh-subagent-fork-in-process',
    'dsh-shell-env', 'dsh-subprocess-local', 'dsh-sandbox-local', 'dsh-user-approval', 'dsh-goal',
  ]) await mount(name, {});
  await mount('dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: cwd });
  await mount('dsh-bash-sandbox', {});
  await mount('dsh-permission-presets', { defaultPreset: 'workspace-write' });
  await mount('dsh-session-persistence-jsonl', { root: sessions });
  await mount('dsh-session-data-persisted', {});
  await mount('dsh-agent-loop', { agents: [] });
  await mount('dsh-agent-preset-registry', { default: defaultPreset });
  const fs = { id: 'fs', name: moduleUrl('dsh-tool-fs') };
  await ctx.plugin({
    inject: ['agentPresets'],
    async *apply(child) {
      yield await child.agentPresets.register({ id: sourcePreset, plugins: [] });
      yield await child.agentPresets.register({ id: chosenPreset, plugins: [fs] });
      yield await child.agentPresets.register({
        id: defaultPreset,
        plugins: [
          fs,
          { id: 'shell', name: moduleUrl('dsh-tool-bash') },
          { id: 'delegate', name: moduleUrl('dsh-tool-subagent'), config: { provider: 'spawn', toolName: 'subagent' } },
          { id: 'fork', name: moduleUrl('dsh-tool-subagent'), config: { provider: 'fork', toolName: 'subagent_fork' } },
        ],
      });
    },
  });
  ctx.provide('agentDefaultModel', {
    currentSelection: () => defaultRoute,
    async saveSelection(selection) { savedSelections.push(selection); },
  });
  ctx.llm.registerAdapter([route.provider], adapter);
}

for (const defaultPreset of ['standard', 'fixture-default']) {
  test(`ACP → native creates an ordinary session with configured preset ${defaultPreset}`, async t => {
    const root = await mkdtempDisposable(join(tmpdir(), 'acp-native-preset-'));
    const ctx = new Context();
    t.after(async () => {
      try { await ctx.fiber.dispose(); }
      finally { await root.remove(); }
    });
    const adapter = new ProbeAdapter();
    const sessions = join(root.path, 'sessions');
    const savedSelections = [];
    await mountNativeRuntime(ctx, { cwd: root.path, sessions, defaultPreset, adapter, savedSelections });
    const makeWorkspace = (id, path) => ({
      id, path, sessionIds: [],
      async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
    });
    const workspace = makeWorkspace('linked-workspace', root.path);
    const otherWorkspace = makeWorkspace('other-workspace', join(root.path, 'other'));
    const workspaces = [otherWorkspace, workspace];
    ctx.provide('workspaceRegistry', {
      list: () => workspaces,
      get: id => workspaces.find(item => item.id === id),
      archivedSessionIds: [],
    });
    const api = new ApiSessionAgentController(ctx);
    const commands = new SessionCommandController(ctx, api, otherWorkspace.path);
    await commands.initialize();

    // Bind the fixture's Host capability to the real command controller on a
    // separate owner fiber, so its native Agents can be unloaded and reopened.
    const owner = await ctx.plugin({
      inject: ['agentDefaultModel', 'agents', 'llm', 'sessions', 'sessionQuery', 'workspaceRegistry'],
      apply(child) {
        const native = new SessionCommandController(child, new ApiSessionAgentController(child), otherWorkspace.path);
        ctx.provide('sessionController', {
          create: native.create.bind(native),
          selectModel: native.selectModel.bind(native),
        });
      },
    });
    const home = join(root.path, 'home');
    const stateDir = join(root.path, 'state');
    await mkdir(home);
    await ctx.plugin(MainChatAcp, {
      ownerIdentity: { userId: 'fixture', device: 'fixture' },
      workspaceRoot: join(root.path, 'workspaces'),
      stateDir,
      publishFlushMs: 0,
      engines: { copilot: {
        home,
        executable: process.execPath,
        args: [fileURLToPath(new URL('../unified-mock-agent.ts', import.meta.url))],
      } },
    });
    const acp = ctx.externalAgents;
    assert(acp, 'ACP Host must activate');

    async function nativeRequest(agent, turn, text) {
      const before = adapter.calls.length;
      const cursor = agent.session.snapshotEvents().length;
      await send(agent, text);
      assert.equal(adapter.calls.length, before + 1);
      const events = agent.session.snapshotEvents().slice(cursor);
      assert.deepEqual(events.filter(event => event.type === 'turn/start').map(event => event.data.turn), [turn]);
      const event = events.find(item => item.type === 'request/header');
      assert(event, 'native AgentLoop persisted its request');
      const tools = event.data.header.tools?.map(tool => tool.name) ?? [];
      const call = adapter.calls.at(-1);
      assert.deepEqual(tools, call.tools?.map(tool => tool.name) ?? []);
      for (const key of Object.keys(route)) assert.equal(event.data.header.config[key], route[key], key);
      return { tools: tools.sort(), call };
    }

    async function baseline(agentPreset) {
      const { sessionId } = await commands.create({ workspaceId: workspace.id, agentPreset });
      const agent = ctx.agents.get(sessionId);
      assert.equal(agent.session.header.agentPreset, agentPreset ?? defaultPreset);
      assert.deepEqual(await commands.selectModel({ sessionId, ...route }), { selected: route });
      const initialPermissions = permissions(agent.session.snapshotEvents());
      assert.equal(ctx.permissionPresets.current(agent.session), 'workspace-write');
      assert.equal(ctx.goals.get(agent), undefined);
      const { tools } = await nativeRequest(agent, 1, 'first native prompt');
      return { tools, initialPermissions };
    }

    const ordinary = await baseline();
    const custom = await baseline(chosenPreset);
    for (const tool of requiredTools) assert(ordinary.tools.includes(tool), `native baseline is missing ${tool}`);
    assert(custom.tools.includes('read'));
    assert(!custom.tools.includes('subagent'));
    const presetsAtPublication = new Map();
    ctx.on('agent/created', ({ agent }) => {
      presetsAtPublication.set(agent.id, ctx.agentPresets.composedPreset(agent.ctx));
    });
    const reopen = [];
    let pending;

    async function assertFirstNativeRequest(agent, { expected, digest, longText }) {
      const { tools, call } = await nativeRequest(agent, 1, 'first native prompt');
      assert.deepEqual(tools, expected);
      const userMessages = call.messages.filter(message => message.role === 'user').map(messageText);
      assert.equal(userMessages.filter(text => text === digest).length, digest === undefined ? 0 : 1);
      assert(userMessages.includes('first native prompt'));
      assert(!userMessages.some(text => text === 'environment' || text === 'native history before ACP' || text.includes(longText)));
      assert(!call.messages.some(message => message.role === 'assistant'), 'first request has no replayed assistant messages');
    }

    for (const scenario of ['blank ACP', 'short ACP history with a source preset', 'long ACP history']) {
      await t.test(scenario, async () => {
        const withHistory = scenario !== 'blank ACP';
        const withSourcePreset = scenario === 'short ACP history with a source preset';
        const overBudget = scenario === 'long ACP history';
        const inWorkspace = withHistory;
        const { sessionId: sourceId } = await commands.create(inWorkspace ? { workspaceId: workspace.id } : { cwd: root.path });
        const source = ctx.agents.get(sourceId);
        if (withSourcePreset) {
          await ctx.agentPresets.select(source, sourcePreset);
          await send(source, 'native history before ACP');
        }
        const { sessionId } = await commands.selectModel({ sessionId: sourceId, provider: 'acp:copilot', model: 'claude-live' });
        const external = ctx.agents.get(sessionId);
        assert.equal(ctx.agents.executionOf(external.session), 'acp');
        // The Host lists the new engine Session as relayed from the Session it
        // replaced, and the visible history lives under one inherited boundary.
        const externalMeta = ctx.sessionQuery.getListMetadata(external.session);
        assert.equal(externalMeta.relayFromSessionId, sourceId);
        assert.equal(typeof externalMeta.relayAt, 'number');
        const externalEvents = external.session.snapshotEvents();
        const inheritedMarkers = externalEvents.filter(event => event.type === 'session/end-seed' && event.data?.inherited === true);
        // Only the source preset scenario had native history before the switch.
        assert.equal(inheritedMarkers.length, withSourcePreset ? 1 : 0);
        if (withSourcePreset) {
          assert.equal(Number(inheritedMarkers[0].seq), Number(external.session.inheritedEventCount));
        }
        await acp.warmups.get(sessionId);
        const longText = `Large ACP input ${'x'.repeat(31_000)} end of original input`;
        if (overBudget) {
          for (let turn = 1; turn <= 7; turn++) await send(external, `Synthetic turn ${turn} ${longText}`);
        }
        if (withHistory) {
          await send(external, 'environment');
          const history = external.session.snapshotEvents();
          assert(history.some(event => event.type === 'assistant/message'));
          const prompt = history.findLast(event => event.type === 'user/message' && event.data.source.kind === 'user');
          assert(prompt);
          external.session.append('session/title', { title: 'Environment', messageSeqs: [prompt.seq], source: { kind: 'fallback' } });
        }
        ctx.permissionPresets.set(external.session, 'danger-full-access');
        assert.equal(ctx.permissionPresets.current(external.session), 'danger-full-access');
        const goal = ctx.goals.create(external, { objective: 'Source goal remains in ACP', maxGoalRounds: 2 });
        const automatedPrompt = 'Private source Goal continuation fixture';
        if (withSourcePreset) {
          await send(external, automatedPrompt, { kind: 'goal', goalId: goal.id, revision: goal.revision, round: 1 });
          assert(external.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'goal'));
        }
        external.session.append('plan/mode', { active: true });
        const externalPresets = external.session.snapshotEvents()
          .slice(Number(external.session.inheritedEventCount))
          .filter(event => event.type === 'agent-preset/selected')
          .map(event => event.data.agentPreset);
        assert.deepEqual(externalPresets, [withSourcePreset ? sourcePreset : defaultPreset]);
        const savedBefore = savedSelections.length;
        if (!withHistory) {
          const agentsBefore = ctx.agents.list().map(agent => agent.id);
          const listStored = async () => (await ctx.sessionPersistence.list()).map(item => item.header.id).sort();
          const sessionsBefore = await listStored();
          assert(sessionsBefore.includes(sessionId));
          const publishedBefore = presetsAtPublication.size;
          for (const invalid of [{ model: 'unlisted-model' }, { reasoningEffort: 'unsupported' }]) {
            await assert.rejects(() => commands.selectModel({ sessionId, ...route, ...invalid }), { code: 'session/model-unavailable' });
            assert.equal(presetsAtPublication.size, publishedBefore);
            assert.deepEqual(ctx.agents.list().map(agent => agent.id), agentsBefore);
            assert.deepEqual(await listStored(), sessionsBefore);
          }
        }

        assert.equal(savedSelections.length, savedBefore);
        const callsBefore = adapter.calls.length;
        const switched = await commands.selectModel({ sessionId, ...route });
        assert.deepEqual(switched.selected, route);
        assert.deepEqual(savedSelections.slice(savedBefore), [route]);
        assert.notEqual(switched.sessionId, sessionId);
        assert.equal(adapter.calls.length, callsBefore, 'relay must await the first native prompt');
        const agent = ctx.agents.get(switched.sessionId);
        const { header } = agent.session;
        const events = agent.session.snapshotEvents();
        const nativeMeta = ctx.sessionQuery.getListMetadata(agent.session);
        assert.equal(nativeMeta.relayFromSessionId, sessionId);
        assert.equal(typeof nativeMeta.relayAt, 'number');
        assert(!events.some(event => event.type === 'session/end-seed' && event.data?.inherited === true));
        assert.equal(header.agentPreset, defaultPreset);
        assert.equal(presetsAtPublication.get(agent.id), defaultPreset);
        assert.equal(header.cwd, root.path);
        assert.equal(header.parentSession, undefined);
        assert(!header.isSeeded);
        assert.equal(workspace.sessionIds.includes(agent.id), inWorkspace);
        assert(!otherWorkspace.sessionIds.includes(agent.id));
        assert(!acp.handles.has(agent.id));
        assert.equal(ctx.agents.executionOf(agent.session), undefined);
        assert.equal(ctx.goals.get(agent), undefined);
        assert.equal(ctx.permissionPresets.current(agent.session), 'workspace-write');
        assert.deepEqual(permissions(events), ordinary.initialPermissions);
        assert.deepEqual(events.findLast(event => event.type === 'model/selection')?.data, route);
        for (const { type } of events) {
          assert(!/^(turn\/|step\/|request\/|tool\/|execution\/|goal\/|plan\/|session\/(title|end-seed)$|agent-preset\/selected$|(?:user|assistant)\/message$)/.test(type), type);
        }
        const injected = events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : []);
        assert.equal(injected.length, withHistory ? 1 : 0);
        let digest;
        const pointer = join(stateDir, 'handoffs', `${sessionId}.md`);
        if (withHistory) {
          assert.equal(events.find(event => event.type === 'agent/inbox/spliced').data.target, 'next-step');
          assert.deepEqual(injected[0].source, { kind: 'handoff', form: 'digest' });
          digest = messageText(injected[0]);
          assert(digest.length <= HANDOFF_SUMMARY_MAX_CHARS);
          assert(digest.includes(sessionId));
          assert(digest.includes('environment'));
          assert(digest.includes(pointer));
          const transcript = await readFile(pointer, 'utf8');
          assert(transcript.includes(sessionId));
          assert(transcript.includes('environment'));
          assert(!digest.includes(automatedPrompt));
          assert(!transcript.includes(automatedPrompt));
          if (overBudget) {
            assert(transcript.includes(`Synthetic turn 1 ${longText}`));
            assert(!digest.includes(longText));
          }
        } else {
          await assert.rejects(() => readFile(pointer, 'utf8'), { code: 'ENOENT' });
        }
        const selectedPreset = withSourcePreset ? chosenPreset : defaultPreset;
        if (withSourcePreset) {
          await ctx.agentPresets.select(agent, chosenPreset);
          assert.equal(ctx.agentPresets.composedPreset(agent.ctx), chosenPreset);
        }
        const expected = withSourcePreset ? custom.tools : ordinary.tools;
        const continuation = { id: agent.id, sourceId: sessionId, selectedPreset, expected, digest, longText };
        if (withSourcePreset) {
          pending = continuation;
        } else {
          await assertFirstNativeRequest(agent, continuation);
          reopen.push(continuation);
        }
      });
    }

    await owner.dispose();
    await t.test('cold reopen before the first native prompt delivers the pending handoff once', async () => {
      assert(pending);
      let resumeApi;
      const resumeOwner = await ctx.plugin({
        inject: ['agentDefaultModel', 'agents', 'sessions', 'sessionQuery'],
        apply(child) { resumeApi = new ApiSessionAgentController(child); },
      });
      try {
        assert.equal(ctx.agents.get(pending.id), undefined);
        assert.equal(ctx.sessions.get(pending.id), undefined);
        const reopened = await resumeApi.resolveAgent(pending.id);
        assert(!('error' in reopened), reopened.error?.message);
        const { agent } = reopened;
        assert.equal(ctx.agentPresets.composedPreset(agent.ctx), pending.selectedPreset);
        assert.equal(ctx.permissionPresets.current(agent.session), 'workspace-write');
        assert.equal(ctx.goals.get(agent), undefined);
        const pendingMeta = ctx.sessionQuery.getListMetadata(agent.session);
        assert.equal(pendingMeta.relayFromSessionId, pending.sourceId);
        assert.equal(typeof pendingMeta.relayAt, 'number');
        await assertFirstNativeRequest(agent, pending);
        reopen.push(pending);
      } finally {
        await resumeOwner.dispose();
      }
    });
    await t.test('cold reopen after the first prompt keeps the native model, preset, permissions and a single handoff', async () => {
      for (const { id, sourceId: relayFrom, selectedPreset, expected, digest } of reopen) {
        assert.equal(ctx.agents.get(id), undefined);
        assert.equal(ctx.sessions.get(id), undefined);
        const reopened = await api.resolveAgent(id);
        assert(!('error' in reopened), reopened.error?.message);
        const { agent } = reopened;
        const reopenedMeta = ctx.sessionQuery.getListMetadata(agent.session);
        assert.equal(reopenedMeta.relayFromSessionId, relayFrom);
        assert.equal(typeof reopenedMeta.relayAt, 'number');
        assert.equal(ctx.agentPresets.presetForSession(agent.session), selectedPreset);
        assert.equal(ctx.agentPresets.composedPreset(agent.ctx), selectedPreset);
        assert.equal(ctx.permissionPresets.current(agent.session), 'workspace-write');
        assert.equal(ctx.goals.get(agent), undefined);
        const { tools, call } = await nativeRequest(agent, 2, 'after reopening');
        assert.deepEqual(tools, expected);
        const userMessages = call.messages.filter(message => message.role === 'user').map(messageText);
        assert.equal(userMessages.filter(text => text === digest).length, digest === undefined ? 0 : 1);
        assert(userMessages.includes('first native prompt'));
        assert(userMessages.includes('after reopening'));
      }
    });
  });
}

test('ACP → ACP keeps the direct source and one inherited boundary', async t => {
  const root = await mkdtempDisposable(join(tmpdir(), 'acp-to-acp-'));
  const ctx = new Context();
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally { await root.remove(); }
  });
  const adapter = new ProbeAdapter();
  const sessions = join(root.path, 'sessions');
  const savedSelections = [];
  await mountNativeRuntime(ctx, { cwd: root.path, sessions, defaultPreset: 'standard', adapter, savedSelections });
  const makeWorkspace = (id, path) => ({
    id, path, sessionIds: [],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
  });
  const workspace = makeWorkspace('linked-workspace', root.path);
  const workspaces = [workspace];
  ctx.provide('workspaceRegistry', {
    list: () => workspaces,
    get: id => workspaces.find(item => item.id === id),
    archivedSessionIds: [],
  });
  const api = new ApiSessionAgentController(ctx);
  const commands = new SessionCommandController(ctx, api, root.path);
  await commands.initialize();
  const owner = await ctx.plugin({
    inject: ['agentDefaultModel', 'agents', 'llm', 'sessions', 'sessionQuery', 'workspaceRegistry'],
    apply(child) {
      const native = new SessionCommandController(child, new ApiSessionAgentController(child), root.path);
      ctx.provide('sessionController', {
        create: native.create.bind(native),
        selectModel: native.selectModel.bind(native),
      });
    },
  });
  const home = join(root.path, 'home');
  const stateDir = join(root.path, 'state');
  await mkdir(home);
  const fixture = fileURLToPath(new URL('../unified-mock-agent.ts', import.meta.url));
  await ctx.plugin(MainChatAcp, {
    ownerIdentity: { userId: 'fixture', device: 'fixture' },
    workspaceRoot: join(root.path, 'workspaces'),
    stateDir,
    publishFlushMs: 0,
    engines: {
      copilot: { home, executable: process.execPath, args: [fixture] },
      agy: { home, executable: process.execPath, args: [fixture, '--agy'] },
    },
  });
  const acp = ctx.externalAgents;
  assert(acp, 'ACP Host must activate');
  const inheritedMarkers = events => events.filter(event =>
    event.type === 'session/end-seed' && event.data?.inherited === true);
  const { sessionId: sourceId } = await commands.create({ workspaceId: workspace.id });
  await send(ctx.agents.get(sourceId), 'native history');
  const { sessionId: middleId } = await commands.selectModel({ sessionId: sourceId, provider: 'acp:copilot', model: 'claude-live' });
  const middle = ctx.agents.get(middleId);
  await acp.warmups.get(middleId);
  const middleMeta = ctx.sessionQuery.getListMetadata(middle.session);
  assert.equal(middleMeta.relayFromSessionId, sourceId);
  assert.equal(typeof middleMeta.relayAt, 'number');
  assert.equal(inheritedMarkers(middle.session.snapshotEvents()).length, 1);
  await send(middle, 'acp middle turn');
  const { sessionId: targetId } = await commands.selectModel({ sessionId: middleId, provider: 'acp:agy', model: 'gemini-live' });
  const target = ctx.agents.get(targetId);
  await acp.warmups.get(targetId);
  const targetMeta = ctx.sessionQuery.getListMetadata(target.session);
  assert.equal(targetMeta.relayFromSessionId, middleId);
  assert.equal(typeof targetMeta.relayAt, 'number');
  const events = target.session.snapshotEvents();
  const markers = inheritedMarkers(events);
  assert.equal(markers.length, 1, 'the copied ancestor boundary does not travel');
  assert.equal(Number(markers[0].seq), Number(target.session.inheritedEventCount));
  assert(events.some(event => event.type === 'user/message' && messageText(event.data).includes('native history')));
  assert(events.some(event => event.type === 'user/message' && messageText(event.data).includes('acp middle turn')));
  const prefix = events.slice(0, Number(target.session.inheritedEventCount));
  assert(!prefix.some(event => event.type === 'plugin:acp/' || event.type.startsWith('execution/') || event.type === 'model/selection'));
  await owner.dispose();
});
