import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { UnifiedManager, type HostEvent } from '../src/unified-manager.ts';
import { registerAcpWorker, type AcpWorkerProvider, type AcpWorkerOptions } from '../src/acp-worker.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

async function setup(t: TestContext, flags: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'acp-worker-'));
  const cwd = join(root, 'parent');
  await mkdir(cwd);
  const identity = { userId: 'alice', device: 'test' };
  const listeners = new Map<string, (event: HostEvent) => void>();
  const engine = { executable: process.execPath, args: [resolve('test/unified-mock-agent.ts'), ...flags] };
  const manager = new UnifiedManager({ workspaceRoot: join(root, 'work'), stateDir: join(root, 'state'),
    engines: { copilot: engine, agy: { ...engine, args: [...engine.args, '--agy'] } }, homeForIdentity: () => root,
    onEvent: event => listeners.get(event.dshSessionId)?.(event) });
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => { try { await shutdown?.(); } finally { await manager.close(); } });
  const providers = new Map<string, AcpWorkerProvider>();
  const parent = { id: 'parent' };
  const options: AcpWorkerOptions = { manager, workspaceRoot: manager.workspaceRoot, identity,
    authorize(agent, id) { if (agent !== parent || id !== parent.id) throw new Error('unauthorized'); },
    subscribe(id, listener) { listeners.set(id, listener); return () => listeners.delete(id); },
    permissionKnobs: () => ({ approval: 'ask', sandbox: 'read-only' }), requestApproval: async () => 'denied' };
  const unregister = registerAcpWorker({ subagents: { registerProvider(provider) {
    providers.set(provider.name, provider); return () => providers.delete(provider.name);
  } } }, options);
  shutdown = unregister;
  const provider = providers.get('acp:copilot');
  const controller = new AbortController();
  const task = (text: string) => ({ parent, cwd, signal: controller.signal, prompt: [{ type: 'text', text }] });
  const sessions = () => manager.snapshot(identity);
  return { provider, providers, unregister, task, cwd, sessions, controller, listeners, options };
}

test('engine catalogs use exact ids and close probes without prompting', async t => {
  const { providers, provider, sessions, unregister } = await setup(t);
  assert.deepEqual([...providers.keys()].sort(), ['acp:agy', 'acp:copilot']);
  assert.equal(provider.capabilities.modelSelection, true);
  assert.equal(provider.inheritsParentContext, false);
  assert.ok((await providers.get('acp:agy').listModels()).some(model => model.id === 'gemini-live'));
  await provider.resolveModel('claude-next');
  await assert.rejects(provider.resolveModel('Claude Next'), /advertise/);
  assert.ok((await sessions()).every(s => s.state === 'disconnected' && !s.events.some(e => e.type === 'user_message')));
  unregister(); unregister(); assert.equal(providers.size, 0);
});

test('concurrent workers isolate model, cwd and assistant text and close idempotently', async t => {
  const { provider, task, cwd, sessions, listeners } = await setup(t);
  const [first, second] = await Promise.all([provider.start({ ...task('environment'), model: 'claude-next' }), provider.start(task('empty'))]);
  assert.notEqual(first.id, second.id);
  const result = await first.result;
  assert.equal(result.stopReason, 'completed');
  assert.equal(JSON.parse(result.output[0].text).cwd, cwd);
  assert.deepEqual(await second.result, { output: [], stopReason: 'completed' });
  const views = await sessions();
  assert.equal(views.find(s => s.dshSessionId === first.id).modelId, 'claude-next');
  assert.equal(views.find(s => s.dshSessionId === second.id).modelId, 'claude-live');
  await Promise.all([first.dispose(), first.dispose(), second.dispose()]);
  assert.equal(listeners.size, 0);
  assert.ok((await sessions()).every(s => s.state === 'disconnected'));
});

test('unauthorized, aborted, unsupported or unconfirmed tasks never prompt', async t => {
  const { provider, task, sessions } = await setup(t, ['--no-confirm']);
  await assert.rejects(provider.start({ ...task('x'), parent: { id: 'parent' } }), /unauthorized/);
  await assert.rejects(provider.start({ ...task('x'), signal: AbortSignal.abort() }));
  await assert.rejects(provider.start({ ...task('x'), prompt: [{ type: 'image' }] }), /text/);
  assert.equal((await sessions()).length, 0);
  await assert.rejects(provider.start({ ...task('x'), model: 'unknown' }), /advertise/);
  await assert.rejects(provider.start({ ...task('x'), model: 'claude-next' }), /confirm/);
  assert.ok((await sessions()).every(s => s.state === 'disconnected' && !s.events.some(e => e.type === 'user_message')));
});

test('transport failure settles as an error without raw diagnostics', async t => {
  const { provider, task } = await setup(t);
  const run = await provider.start(task('auth-expired'));
  assert.deepEqual(await run.result, { output: [], stopReason: 'error', diagnostic: 'ACP child turn did not complete.' });
  await run.dispose();
});

test('restricted parent denies once through host approval', async t => {
  const { provider, task, sessions } = await setup(t);
  const run = await provider.start(task('permission'));
  assert.equal((await run.result).stopReason, 'completed');
  assert.equal((await sessions())[0].events.find(e => e.type === 'permission_resolved').data.optionId, 'no');
  await run.dispose();
});

test('startup cancellation after prepare closes before the first prompt', async t => {
  const { options, provider, task, controller, sessions } = await setup(t);
  const prepare = options.manager.prepare.bind(options.manager);
  options.manager.prepare = async input => {
    const session = await prepare(input);
    controller.abort();
    return session;
  };
  await assert.rejects(provider.start(task('x')), { name: 'AbortError' });
  const [session] = await sessions();
  assert.equal(session.state, 'disconnected');
  assert.ok(!session.events.some(event => event.type === 'user_message'));
});

test('approval service failure cancels the turn without leaking authority', async t => {
  const { options, provider, task, sessions } = await setup(t);
  Object.assign(options, { requestApproval: async () => { throw new Error('sensitive'); } });
  const run = await provider.start(task('permission'));
  assert.deepEqual(await run.result, { output: [], stopReason: 'error', diagnostic: 'ACP permission check failed.' });
  await run.dispose();
  assert.equal((await sessions())[0].events.find(e => e.type === 'permission_resolved').data.optionId, null);
});

test('explicit parent approval selects only the offered allow-once option', async t => {
  const { options, provider, task, sessions } = await setup(t);
  const request = task('permission');
  Object.assign(options, { requestApproval: async ({ agent }) => agent === request.parent ? 'allowed-once' : 'denied' });
  const run = await provider.start(request);
  assert.equal((await run.result).stopReason, 'completed');
  assert.equal((await sessions())[0].events.find(e => e.type === 'permission_resolved').data.optionId, 'yes');
  await run.dispose();
});

for (const stop of ['abort', 'dispose']) test(`${stop} cancels a pending parent approval and closes the child`, async t => {
  const { provider, task, controller, options, listeners, sessions } = await setup(t);
  const pending = deferred<AbortSignal>();
  Object.assign(options, { requestApproval: ({ signal }) => {
    pending.resolve(signal);
    return new Promise(resolve => signal.addEventListener('abort', () => resolve('denied'), { once: true }));
  } });
  const run = await provider.start(task('permission'));
  const signal = await pending.promise;
  if (stop === 'abort') controller.abort(); else await run.dispose();
  assert.equal((await run.result).stopReason, 'aborted');
  await run.dispose();
  assert.ok(signal.aborted);
  assert.equal(listeners.size, 0);
  assert.equal((await sessions())[0].state, 'disconnected');
});

for (const operation of ['start', 'catalog']) test(`unload waits for pending ${operation} and closes its late binding`, async t => {
  const { options, provider, providers, task, unregister, sessions, listeners } = await setup(t);
  const entered = deferred<void>();
  const release = deferred<void>();
  const prepare = options.manager.prepare.bind(options.manager);
  options.manager.prepare = async input => {
    const session = await prepare(input);
    entered.resolve();
    await release.promise;
    return session;
  };
  const pending = operation === 'start' ? provider.start(task('x')) : provider.listModels();
  await entered.promise;
  const shutdown = unregister();
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  try {
    assert.equal(providers.size, 0);
    assert.equal(unregister(), shutdown);
    assert.equal(await Promise.race([shutdown, Promise.resolve('pending')]), 'pending');
  } finally { release.resolve(); }
  await Promise.all([shutdown, rejected]);
  await assert.rejects(provider.start(task('late')), { name: 'AbortError' });
  await assert.rejects(provider.listModels(), { name: 'AbortError' });
  const views = await sessions();
  assert.equal(views.length, 1);
  assert.equal(views[0].state, 'disconnected');
  assert.ok(!views[0].events.some(event => event.type === 'user_message'));
  assert.equal(listeners.size, 0);
});

test('unload unregisters before cancelling and awaits closure of a pinned live worker', async t => {
  const { options, provider, providers, task, unregister, sessions, listeners } = await setup(t);
  const pending = deferred<AbortSignal>();
  Object.assign(options, { requestApproval: ({ signal }) => {
    pending.resolve(signal);
    return new Promise(resolve => signal.addEventListener('abort', () => resolve('denied'), { once: true }));
  } });
  const calls: string[] = [];
  const cancel = options.manager.cancel.bind(options.manager);
  const close = options.manager.closeSession.bind(options.manager);
  const closing = deferred<void>();
  const release = deferred<void>();
  options.manager.cancel = ref => { calls.push(`cancel:${providers.size}`); return cancel(ref); };
  options.manager.closeSession = async ref => {
    calls.push('close'); closing.resolve(); await release.promise; return close(ref);
  };
  const run = await provider.start(task('permission'));
  const signal = await pending.promise;
  const shutdown = unregister();
  try {
    assert.equal(unregister(), shutdown);
    assert.equal(providers.size, 0);
    await closing.promise;
    assert.ok(signal.aborted);
    assert.equal(await Promise.race([shutdown, Promise.resolve('pending')]), 'pending');
  } finally { release.resolve(); }
  await shutdown;
  assert.equal((await run.result).stopReason, 'aborted');
  await run.dispose();
  assert.deepEqual(calls, ['cancel:0', 'close']);
  assert.equal(listeners.size, 0);
  const [view] = await sessions();
  assert.equal(view.pending.length, 0);
  assert.equal(view.state, 'disconnected');
});

test('unload cancels an admitted prompt before its start handle is published', async t => {
  const { options, provider, unregister, task, sessions, listeners } = await setup(t);
  const admitted = deferred<void>();
  const cancelled = deferred<void>();
  const prompt = options.manager.prompt.bind(options.manager);
  const cancel = options.manager.cancel.bind(options.manager);
  options.manager.prompt = async (...args) => {
    const response = await prompt(...args);
    admitted.resolve();
    await cancelled.promise;
    return response;
  };
  options.manager.cancel = async ref => {
    try { return await cancel(ref); } finally { cancelled.resolve(); }
  };
  const start = provider.start(task('permission'));
  await admitted.promise;
  const rejection = assert.rejects(start, { name: 'AbortError' });
  await Promise.all([unregister(), rejection]);
  const [view] = await sessions();
  assert.equal(view.state, 'disconnected');
  assert.equal(view.pending.length, 0);
  assert.equal(listeners.size, 0);
  assert.equal(view.events.filter(event => event.type === 'cancel_requested').length, 1);
});
