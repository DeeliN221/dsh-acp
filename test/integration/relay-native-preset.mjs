// Run after npm run build, passing the directory containing the DSH Host's node_modules.
import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

assert(process.argv[2], 'Usage: node test/integration/relay-native-preset.mjs <DSH runtime directory> [ACP host artifact]');
const packages = resolve(process.argv[2], 'node_modules', '@deepseek-ai');
const artifact = process.argv[3] ? pathToFileURL(resolve(process.argv[3])) : new URL('../../dist/mainchat-host.js', import.meta.url);
const moduleUrl = (name, entry = 'lib/index.js') => pathToFileURL(join(packages, name, entry)).href;
const load = (name, entry) => import(moduleUrl(name, entry));
const { Context } = await load('cordis');
const { LlmAdapter, createUserMessage } = await load('dsh-llm');
const { ApiSessionAgentController } = await load('dsh-api-session-controller', 'lib/types/agent.js');
const { MainChatAcp } = await import(artifact.href);
const route = { provider: 'probe', model: 'native-target', reasoningEffort: 'high' };
const requiredTools = ['subagent', 'subagent_fork', 'read', 'bash'];
const policies = [
  ['permission/preset', { preset: 'workspace-write' }],
  ['sandbox/mode', { mode: 'workspace-write' }],
  ['approval/policy', { policy: 'ask' }],
];
const send = async (agent, text) => {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
  await agent.whenIdle();
};

class ProbeAdapter extends LlmAdapter {
  calls = [];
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

for (const defaultPreset of ['standard', 'fixture-default']) {
  test(`ACP → native first request uses configured preset ${defaultPreset}`, async t => {
    const root = await mkdtempDisposable(join(tmpdir(), 'acp-native-preset-'));
    const ctx = new Context();
    ctx.baseUrl = import.meta.url;
    t.after(async () => {
      try { await ctx.fiber.dispose(); }
      finally { await root.remove(); }
    });
    async function mount(name, config) {
      const plugin = await load(name);
      await ctx.plugin(plugin.default ?? plugin, config);
    }
    for (const name of [
      'cordis-plugin-loader', 'dsh-llm', 'dsh-session-store', 'dsh-session-data-persisted', 'dsh-session-projection',
      'dsh-system-prompt', 'dsh-fs-local', 'dsh-working-directory', 'dsh-tools', 'dsh-tool-registry-native',
      'dsh-agent', 'dsh-session-query', 'dsh-subagent', 'dsh-subagent-spawn-in-process', 'dsh-subagent-fork-in-process',
      'dsh-shell-env', 'dsh-subprocess-local', 'dsh-bash-local', 'dsh-user-approval',
    ]) await mount(name, {});
    await mount('dsh-session-persistence-jsonl', { root: join(root.path, 'sessions') });
    await mount('dsh-agent-loop', { agents: [] });
    await mount('dsh-agent-preset-registry', { default: defaultPreset });
    const sourcePreset = 'relay-source-preset';
    await ctx.plugin({
      inject: ['agentPresets'],
      async *apply(child) {
        yield await child.agentPresets.register({ id: sourcePreset, plugins: [] });
        yield await child.agentPresets.register({
          id: defaultPreset,
          plugins: [
            { id: 'fs', name: moduleUrl('dsh-tool-fs') },
            { id: 'shell', name: moduleUrl('dsh-tool-bash') },
            { id: 'delegate', name: moduleUrl('dsh-tool-subagent'), config: { provider: 'spawn', toolName: 'subagent' } },
            { id: 'fork', name: moduleUrl('dsh-tool-subagent'), config: { provider: 'fork', toolName: 'subagent_fork' } },
          ],
        });
      },
    });

    const defaultRoute = { ...route, model: 'native-default' };
    ctx.provide('agentDefaultModel', { currentSelection: () => defaultRoute, saveSelection: async () => {} });
    const workspace = {
      sessionIds: [],
      async attachSession(id) { this.sessionIds.push(id); },
    };
    const otherWorkspace = { sessionIds: [], async attachSession(id) { this.sessionIds.push(id); } };
    ctx.provide('workspaceRegistry', { list: () => [otherWorkspace, workspace] });
    const adapter = new ProbeAdapter();
    ctx.llm.registerAdapter([route.provider], adapter);
    const api = new ApiSessionAgentController(ctx);
    const home = join(root.path, 'home');
    await mkdir(home);
    await ctx.plugin(MainChatAcp, {
      ownerIdentity: { userId: 'fixture', device: 'fixture' },
      workspaceRoot: join(root.path, 'workspaces'),
      stateDir: join(root.path, 'state'),
      publishFlushMs: 0,
      engines: { copilot: {
        home,
        executable: process.execPath,
        args: [fileURLToPath(new URL('../unified-mock-agent.ts', import.meta.url))],
      } },
    });
    const acp = ctx.externalAgents;
    assert(acp, 'ACP Host must activate');
    const native = await api.createSession({ cwd: root.path, reusable: () => false });
    assert.equal(native.agent.session.header.agentPreset, defaultPreset);
    native.agent.model.select(route);

    async function firstRequest(agent) {
      const before = adapter.calls.length;
      assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'request/header').length, 0);
      await send(agent, 'first native prompt');
      assert.equal(adapter.calls.length, before + 1);
      const event = agent.session.snapshotEvents().find(item => item.type === 'request/header');
      assert(event, 'native AgentLoop persisted its first request');
      const tools = event.data.header.tools?.map(tool => tool.name) ?? [];
      const call = adapter.calls.at(-1);
      assert.deepEqual(tools, call.tools?.map(tool => tool.name) ?? []);
      for (const key of Object.keys(route)) assert.equal(event.data.header.config[key], route[key], key);
      return { tools: tools.sort(), call };
    }

    const { tools: baseline } = await firstRequest(native.agent);
    for (const tool of requiredTools) assert(baseline.includes(tool), `native baseline is missing ${tool}`);
    const presetsAtPublication = new Map();
    ctx.on('agent/created', ({ agent }) => {
      presetsAtPublication.set(agent.id, ctx.agentPresets.composedPreset(agent.ctx));
    });
    for (const scenario of ['blank ACP', 'ACP with history', 'ACP with an inherited preset selection', 'ACP over the history budget']) {
      await t.test(scenario, async t => {
        const withHistory = scenario !== 'blank ACP';
        const withSourcePreset = scenario === 'ACP with an inherited preset selection';
        const overBudget = scenario === 'ACP over the history budget';
        const { agent: source } = await api.createSession({ cwd: root.path, reusable: () => false });
        await workspace.attachSession(source.id);
        for (const [type, data] of policies) source.session.append(type, data);
        if (withSourcePreset) {
          await ctx.agentPresets.select(source, sourcePreset);
          await send(source, 'native history before ACP');
        }
        const { sessionId } = await acp.selectModel(source, { provider: 'acp:copilot', model: 'claude-live' });
        const external = ctx.agents.get(sessionId);
        assert.equal(ctx.agents.executionOf(external.session), 'acp');
        await acp.warmups.get(sessionId);
        if (overBudget) {
          for (let turn = 1; turn <= 7; turn++) await send(external, `Synthetic turn ${turn}: ${'x'.repeat(31_000)}`);
        }
        if (withHistory) {
          await send(external, 'environment');
          const history = external.session.snapshotEvents();
          assert(history.some(event => event.type === 'assistant/message'));
          const prompt = history.findLast(event => event.type === 'user/message' && event.data.source.kind === 'user');
          assert(prompt);
          external.session.append('session/title', { title: 'Environment', messageSeqs: [prompt.seq], source: { kind: 'fallback' } });
        }
        const sourceSelections = external.session.snapshotEvents().filter(event => event.type === 'agent-preset/selected');
        assert.equal(sourceSelections.length, withSourcePreset ? 1 : 0);
        if (withSourcePreset) assert.equal(sourceSelections[0].data.agentPreset, sourcePreset);
        const switched = await acp.selectModel(external, route);
        assert.deepEqual(switched.selected, route);
        const agent = ctx.agents.get(switched.sessionId);
        const { header } = agent.session;
        const events = agent.session.snapshotEvents();
        if (overBudget) {
          const inheritedTurns = events.filter(event => event.type === 'turn/start').map(event => event.data.turn);
          assert.equal(external.session.snapshotEvents().filter(event => event.type === 'turn/start').length, 8);
          assert(inheritedTurns.length > 0 && inheritedTurns.length < 8, 'the relay dropped older turns');
          assert.deepEqual(inheritedTurns, inheritedTurns.map((_, index) => index + 1));
        }
        const { tools, call } = await firstRequest(agent);
        assert.deepEqual(tools, baseline);
        assert.equal(header.agentPreset, defaultPreset);
        assert.equal(presetsAtPublication.get(agent.id), defaultPreset, 'the preset is mounted when the Agent is published');
        assert.equal(header.cwd, root.path);
        assert.equal(header.parentSession, withHistory ? sessionId : undefined);
        assert.equal(header.isSeeded, withHistory);
        assert(workspace.sessionIds.includes(agent.id));
        assert(!otherWorkspace.sessionIds.includes(agent.id));
        assert.equal(events.some(event => event.type === 'session/end-seed'), withHistory);
        assert.equal(events.some(event => event.type === 'assistant/message'), withHistory);
        assert(!events.some(event => event.type === 'execution/bound'), 'the native continuation does not inherit the ACP binding');
        for (const [type, data] of policies) assert.deepEqual(events.findLast(event => event.type === type)?.data, data);
        assert.deepEqual(events.findLast(event => event.type === 'model/selection')?.data, route);
        assert.equal(call.messages.some(message => message.role === 'user' && message.content.some(block => block.text === 'environment')), withHistory);
        const created = acp.handles.get(agent.id);
        assert(created);
        await created.dispose();
        assert.equal(ctx.agents.get(agent.id), undefined);
        const reopened = await api.resolveAgent(agent.id);
        assert(!('error' in reopened), reopened.error?.message);
        assert.equal(ctx.agentPresets.presetForSession(reopened.agent.session), defaultPreset);
        assert.equal(ctx.agentPresets.composedPreset(reopened.agent.ctx), defaultPreset);
        const before = adapter.calls.length;
        await send(reopened.agent, 'after reopening');
        assert.equal(adapter.calls.length, before + 1);
        assert.deepEqual((adapter.calls.at(-1).tools ?? []).map(tool => tool.name).sort(), baseline);
        t.diagnostic(`${tools.length} tools match native before and after reopening, preset=${header.agentPreset}`);
      });
    }
  });
}
