import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { UnifiedManager } from '../src/unified-manager.ts';
import { cliEnvironment, selectOptions, setModelPolicy } from '../src/engines.ts';
const fixture = resolve('test/unified-mock-agent.ts');
const alice = { userId: 'alice', device: 'nas' }, bob = { userId: 'bob', device: 'nas' };
async function setup(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'unified-acp-'));
  const homes = { alice: join(root, 'alice-home'), bob: join(root, 'bob-home') };
  const cwd = join(root, 'project'); await Promise.all([cwd, ...Object.values(homes)].map(p => mkdir(p)));
  const options = { workspaceRoot: join(root, 'work'), stateDir: join(root, 'state'),
    homeForIdentity: ({ userId }) => homes[userId],
    engines: { agy: { executable: process.execPath, args: [fixture, '--agy'] }, copilot: { executable: process.execPath, args: [fixture] } },
    ...extra };
  const m = new UnifiedManager(options); await m.ready; t.after(() => m.close());
  return { m, cwd, root, homes, options };
}
const create = (m, cwd, engine = 'copilot', who = alice, dshSessionId = `dsh-${engine}-${who.userId}`) => m.create({ ...who, engine, cwd, dshSessionId });
async function finish(m, s, text, who = alice) { await m.prompt({ ...who, id: s.id, text }); const { manager } = await m.bound({ ...who, id: s.id }); await manager.get(s.id).work; }
async function pending(m, s, who = alice) {
  for (let i = 0; i < 100; i++) { const p = (await m.snapshot({ ...who, id: s.id })).pending[0]; if (p) return p; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('Permission timeout');
}
test('dual engines filter actual grouped model options; prepare never prompts; cwd binding immutable', async t => {
  const { m, cwd } = await setup(t);
  // 两个引擎的 family 基线都放行引擎实际公布的模型，隐藏由 profile 策略表达；
  // 这里给 agy 一条 deny，验证上报的目录与 configOptions 仍按策略过滤。
  setModelPolicy({ agy: { models: { deny: ['gpt'] } } });
  t.after(() => setModelPolicy({}));
  for (const engine of ['agy', 'copilot']) {
    const s = await m.prepare({ ...alice, engine, cwd, dshSessionId: engine });
    assert.equal(s.cwd, cwd); assert.equal(s.engine, engine); assert.equal(s.userId, alice.userId);
    assert(!s.events.some(e => e.type === 'user_message'));
    const live = engine === 'agy' ? 'gemini-live' : 'claude-live';
    assert(s.models.availableModels.length > 0);
    if (engine === 'agy') {
      // agy 现在也公布转售的 Claude（claude-opus-5-5 / claude-sonnet-5-5），基线不再只放行 Gemini。
      assert(s.models.availableModels.some(o => o.modelId.startsWith('claude')));
      assert(s.models.availableModels.every(o => o.modelId !== 'gpt-other'));
      assert(selectOptions(s.configOptions[0].options).every(o => o.value !== 'gpt-other'));
      await assert.rejects(m.setModel({ ...alice, id: s.id, modelId: 'gpt-other' }), /advertised/);
    } else {
      assert(s.models.availableModels.some(o => o.modelId.startsWith('claude')));
      assert(s.models.availableModels.some(o => o.modelId === 'gpt-other'));
    }
    assert.equal(s.modelId, live); assert(s.displayName);
    await assert.rejects(m.create({ ...alice, engine, cwd, dshSessionId: engine }), /immutable/);
  }
});
test('dynamic config updates feed filtered models and confirmed switch persists actual id and name', async t => {
  const { m, cwd, options } = await setup(t); const s = await create(m, cwd);
  await finish(m, s, 'dynamic');
  let view = await m.snapshot({ ...alice, id: s.id });
  assert(view.models.availableModels.some(o => o.modelId === 'claude-dynamic'));
  // copilot 不再按家族过滤，动态推送的非 Claude 模型同样可见。
  assert(view.models.availableModels.some(o => o.modelId === 'gemini-dynamic'));
  view = await m.setModel({ ...alice, id: s.id, modelId: 'claude-dynamic' });
  assert.equal(view.modelId, 'claude-dynamic'); assert.equal(view.displayName, 'Claude Dynamic');
  await assert.rejects(m.setModel({ ...alice, id: s.id, modelId: 'claude-fail' }));
  assert.equal((await m.snapshot({ ...alice, id: s.id })).models.currentModelId, 'claude-dynamic');
  await m.close(); const archive = new UnifiedManager(options); await archive.ready; t.after(() => archive.close());
  view = await archive.snapshot({ ...alice, id: s.id }); assert.equal(view.state, 'suspended'); assert.equal(view.readonly, false); assert.equal(view.recovery, 'resumable'); assert.equal(view.modelId, 'claude-dynamic');
  // A restart is not an archive: the same DSH session takes a new prompt and
  // rebuilds the engine side (the fixture does not declare session/load).
  const receipt = await archive.prompt({ ...alice, id: s.id, text: 'resume' }); assert.equal(receipt.resumed, 'new');
  await archive.waitForTurn({ ...alice, id: s.id }); assert.equal((await archive.snapshot({ ...alice, id: s.id })).state, 'idle');
});
test('legacy set_model waits for acknowledgement and rejection leaves confirmed model intact', async t => {
  const { m, cwd } = await setup(t, { engines: { copilot: { executable: process.execPath, args: [fixture, '--legacy'] } } });
  const s = await create(m, cwd);
  assert.equal((await m.setModel({ ...alice, id: s.id, modelId: 'claude-next' })).modelId, 'claude-next');
  await assert.rejects(m.setModel({ ...alice, id: s.id, modelId: 'claude-fail' }));
  assert.equal((await m.snapshot({ ...alice, id: s.id })).models.currentModelId, 'claude-next');
});
test('cross-user approval/read/cancel rejected; request and turn binding invalidated on finish/cancel', async t => {
  const { m, cwd } = await setup(t); const s = await create(m, cwd); await create(m, cwd, 'copilot', bob);
  await m.prompt({ ...alice, id: s.id, text: 'permission' }); let p = await pending(m, s);
  const approval = { ...alice, id: s.id, requestId: p.requestId, acpSessionId: s.acpSessionId, turnId: p.turnId, optionId: 'yes' };
  await assert.rejects(m.approve({ ...approval, ...bob }), /identity/);
  await assert.rejects(m.snapshot({ ...bob, id: s.id }), /identity/);
  await assert.rejects(m.cancel({ ...bob, id: s.id }), /identity/);
  await assert.rejects(m.approve({ ...approval, turnId: 'wrong' }), /stale/);
  await m.approve(approval); let bound = await m.bound({ ...alice, id: s.id }); await bound.manager.get(s.id).work;
  await assert.rejects(m.approve(approval), /stale/);
  await m.prompt({ ...alice, id: s.id, text: 'permission' }); p = await pending(m, s);
  await m.cancel({ ...alice, id: s.id }); await bound.manager.get(s.id).work;
  await assert.rejects(m.approve({ ...approval, requestId: p.requestId, turnId: p.turnId }), /stale/);
});
test('official HOME/state isolation and env allowlist prevent token/BYOK injection', async t => {
  const { m, cwd, homes } = await setup(t, { env: { PATH: process.env.PATH, HOME: '/untrusted', XDG_CONFIG_HOME: '/untrusted', GITHUB_TOKEN: 'secret', GEMINI_API_KEY: 'secret' } });
  for (const who of [alice, bob]) {
    const s = await create(m, cwd, 'copilot', who); await finish(m, s, 'environment', who);
    const view = await m.snapshot({ ...who, id: s.id });
    const data = JSON.parse(view.events.find(e => e.type === 'session_update' && e.data.content?.type === 'text').data.content.text);
    assert.equal(data.home, homes[who.userId]); assert.equal(data.xdg, `${homes[who.userId]}/.config`); assert.equal(data.token, null); assert.equal(data.key, null); assert.equal(data.cwd, cwd);
  }
  const a = await m.bound({ ...alice, id: [...m.bindings.values()].find(b => b.userId === 'alice').id });
  const b = await m.bound({ ...bob, id: [...m.bindings.values()].find(b => b.userId === 'bob').id });
  assert.notEqual(a.manager.stateDir, b.manager.stateDir);
  assert(!Object.hasOwn(cliEnvironment('/safe', { OPENAI_API_KEY: 'secret' }), 'OPENAI_API_KEY'));
});
test('auth errors during discover and expired login hide all available models', async t => {
  const initial = await setup(t, { engines: { copilot: { executable: process.execPath, args: [fixture, '--unauthenticated'] } } });
  const result = await initial.m.discover({ ...alice, engine: 'copilot', cwd: initial.cwd, dshSessionId: 'no-auth' });
  assert.equal(result.state, 'login_required'); assert.deepEqual(result.models.availableModels, []);
  const { m, cwd } = await setup(t); const s = await create(m, cwd); await finish(m, s, 'auth-expired');
  const view = await m.snapshot({ ...alice, id: s.id }); assert.equal(view.state, 'login_required'); assert.deepEqual(view.models.availableModels, []); assert.deepEqual(view.configOptions, []);
  await assert.rejects(m.prompt({ ...alice, id: s.id, text: 'hello' }), /login/);
});
test('official default HOME is pinned to one owner identity; extra users need explicit HOME', async t => {
  const root = await mkdtemp(join(tmpdir(), 'unified-owner-')); const home = join(root, 'official'); const cwd = join(root, 'cwd'); await mkdir(home); await mkdir(cwd);
  const options = { stateDir: join(root, 'state'), workspaceRoot: join(root, 'work'), ownerIdentity: alice, env: { HOME: home, PATH: process.env.PATH }, engines: { copilot: { executable: process.execPath, args: [fixture] } } };
  const m = new UnifiedManager(options); await m.ready; t.after(() => m.close());
  await create(m, cwd); await assert.rejects(create(m, cwd, 'copilot', bob), /independent/);
  assert.equal(JSON.parse(await readFile(join(options.stateDir, 'owner.json'), 'utf8')).userId, 'alice');
  const other = new UnifiedManager({ ...options, ownerIdentity: bob }); await assert.rejects(other.ready, /another owner/);
});
test('a successful config RPC without actual requested value is not confirmation', async t => {
  const { m, cwd } = await setup(t, { engines: { copilot: { executable: process.execPath, args: [fixture, '--no-confirm'] } } });
  const s = await create(m, cwd);
  await assert.rejects(m.setModel({ ...alice, id: s.id, modelId: 'claude-next' }), /confirm/);
  assert.equal((await m.snapshot({ ...alice, id: s.id })).modelId, 'claude-live');
});
test('model stays unchanged while set RPC is pending and prompts cannot race it', async t => {
  const { m, cwd } = await setup(t, { engines: { copilot: { executable: process.execPath, args: [fixture, '--slow-set'] } } });
  const s = await create(m, cwd);
  const switching = m.setModel({ ...alice, id: s.id, modelId: 'claude-next' });
  const { manager } = await m.bound({ ...alice, id: s.id });
  for (let i = 0; i < 100 && !manager.get(s.id).switching; i++) await new Promise(r => setTimeout(r, 1));
  assert.equal((await m.snapshot({ ...alice, id: s.id })).modelId, 'claude-live');
  await assert.rejects(m.prompt({ ...alice, id: s.id, text: 'race' }));
  assert.equal((await switching).modelId, 'claude-next');
});
test('HOME cannot be shared across identities including after restart', async t => {
  const { m, cwd, homes, options } = await setup(t); await create(m, cwd); await m.close();
  const other = new UnifiedManager({ ...options, homeForIdentity: () => homes.alice });
  await other.ready; t.after(() => other.close());
  await assert.rejects(create(other, cwd, 'copilot', bob), /another identity/);
});

test('the Host facade applies a reasoning tier to the engine-owned session', async t => {
  const { m, cwd } = await setup(t);
  const s = await create(m, cwd);
  const effort = () => m.snapshot({ ...alice, id: s.id }).then(view => view.configOptions.find(o => o.category === 'thought_level')?.currentValue);
  assert.equal(await effort(), 'medium');
  await m.setEffort({ ...alice, id: s.id }, 'xhigh');
  assert.equal(await effort(), 'xhigh', 'the tier is confirmed by the engine and visible to the Host');
  assert.equal(await m.setEffort({ ...alice, id: s.id }, 'max').then(view => view.configOptions.find(o => o.category === 'thought_level').currentValue), 'xhigh', 'max degrades to the offered xhigh');
  assert.equal((await m.setEffort({ ...alice, id: s.id }, 'minimal')).configOptions.find(o => o.category === 'thought_level').currentValue, 'low', 'minimal degrades to the offered low');
  await assert.rejects(m.setEffort({ ...alice, id: s.id }, 'none'), /not offered/);
  await assert.rejects(m.setEffort({ ...bob, id: s.id }, 'high'), /does not belong/);
});
test('a recovered session accepts a model switch after reconnecting', async t => {
  const { m, cwd, options } = await setup(t); const s = await create(m, cwd);
  await finish(m, s, 'dynamic');
  await m.close(); const reopened = new UnifiedManager(options); await reopened.ready; t.after(() => reopened.close());
  assert.equal((await reopened.snapshot({ ...alice, id: s.id })).state, 'suspended');
  // The rebuilt engine session advertises its own catalogue; pick one it lists.
  const switched = await reopened.setModel({ ...alice, id: s.id, modelId: 'claude-next' });
  assert.equal(switched.modelId, 'claude-next');
  assert.equal((await reopened.snapshot({ ...alice, id: s.id })).state, 'idle');
});
