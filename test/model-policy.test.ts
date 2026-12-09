import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedModel, setModelPolicy, normalizeModelPolicy, parseModelPolicyFile, activeModelPolicy } from '../src/engines.ts';
import type { AcpConfig } from '../src/mainchat-host.ts';
// mainchat-host imports the Cordis/core shell; the same fixture the other host
// tests use keeps this case focused on policy resolution.
registerHooks({ resolve(specifier, context, next) {
  if (['@deepseek-ai/cordis','@deepseek-ai/dsh-session','@deepseek-ai/dsh-agent','@deepseek-ai/dsh-scope','@deepseek-ai/dsh-llm'].includes(specifier)) return { url: new URL('./mainchat-core-stub.ts', import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
} });
const { resolveModelPolicy } = await import('../src/mainchat-host.ts');

// Policy resolution reads only the policy file and the inline engine lists; a real
// AcpConfig also carries the live workspace, which these cases never build.
const policyConfig = (config: Pick<AcpConfig, 'policyFile' | 'engines'>): AcpConfig => config as AcpConfig;

// Every case installs a policy into module state, so each one resets it.
const reset = t => t.after(() => setModelPolicy({}));

test('bundled baseline is unchanged without a policy', async t => {
  reset(t);
  setModelPolicy({});
  assert.equal(allowedModel('copilot', 'claude-opus-5.5', 'Claude Opus 5.5'), true);
  assert.equal(allowedModel('copilot', 'claude-haiku-4.5', 'Claude Haiku 4.5'), true);
  // agy 与 copilot 一样放行引擎实际公布的全部模型：1.5.20 起 agy 也公布转售的 Claude，
  // 隐藏是部署策略（engines.<engine>.models），不再写进包内的 family 基线。
  assert.equal(allowedModel('agy', 'gemini-4-neon', 'Gemini 4 Neon'), true);
  assert.equal(allowedModel('agy', 'claude-opus-5-5', 'Claude Opus 5.5'), true);
});

test('deny hides by substring on id and display name', async t => {
  reset(t);
  setModelPolicy({ copilot: { models: { deny: ['haiku'] } } });
  assert.equal(allowedModel('copilot', 'claude-haiku-4.5', 'Claude Haiku 4.5'), false);
  assert.equal(allowedModel('copilot', 'claude-opus-5.5', 'Claude Opus 5.5'), true);
});

test('allow restricts to the listed patterns and deny wins over allow', async t => {
  reset(t);
  setModelPolicy({ copilot: { models: { allow: ['sonnet', 'opus'], deny: ['opus'] } } });
  assert.equal(allowedModel('copilot', 'claude-sonnet-5.5', 'Claude Sonnet 5.5'), true);
  assert.equal(allowedModel('copilot', 'claude-opus-5.5', 'Claude Opus 5.5'), false);
  assert.equal(allowedModel('copilot', 'claude-haiku-4.5', 'Claude Haiku 4.5'), false);
});

test('glob wildcards match engine-specific labels', async t => {
  reset(t);
  setModelPolicy({ agy: { models: { deny: ['*orchestrator*'] } } });
  assert.equal(allowedModel('agy', 'gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'), false);
  assert.equal(allowedModel('agy', 'gemini-4-carbon', 'Gemini 4 Carbon'), true);
});

test('lists are accepted directly next to the engine entry', async t => {
  reset(t);
  setModelPolicy({ copilot: { deny: ['fable'] } });
  assert.equal(allowedModel('copilot', 'claude-fable-5.2', 'Claude Fable 5.2'), false);
  assert.equal(allowedModel('copilot', 'claude-sonnet-5', 'Claude Sonnet 5'), true);
});

test('unknown engines, empty and malformed patterns are rejected', () => {
  assert.throws(() => normalizeModelPolicy({ nope: { models: { deny: ['x'] } } }), /unknown engine/);
  assert.throws(() => normalizeModelPolicy({ copilot: { models: { deny: ['   '] } } }), /non-empty string/);
  assert.throws(() => normalizeModelPolicy({ copilot: { models: { deny: 'haiku' } } }), /must be an array/);
});

test('policy file JSON shape is validated', () => {
  assert.deepEqual(parseModelPolicyFile('{"engines":{"copilot":{"models":{"deny":["haiku"]}}}}'), { engines: { copilot: { models: { deny: ['haiku'] } } } });
  assert.deepEqual(parseModelPolicyFile('{"copilot":{"models":{"deny":["haiku"]}}}'), { engines: { copilot: { models: { deny: ['haiku'] } } } });
  assert.throws(() => parseModelPolicyFile('not json'), /not valid JSON/);
  assert.throws(() => parseModelPolicyFile('[]'), /must contain a JSON object/);
});

test('policyFile wins over inline lists', async t => {
  reset(t);
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-policy-'));
  const file = join(dir, 'policy.json');
  await writeFile(file, JSON.stringify({ engines: { copilot: { models: { deny: ['haiku'] } } } }));
  const result = resolveModelPolicy(
    policyConfig({ policyFile: file, engines: { copilot: { executable: 'copilot', models: { deny: ['opus'] } } } }),
  );
  assert.equal(result.source, `file:${file}`);
  assert.equal(allowedModel('copilot', 'claude-haiku-4.5', 'Claude Haiku 4.5'), false);
  assert.equal(allowedModel('copilot', 'claude-opus-5.5', 'Claude Opus 5.5'), true, 'file, not inline, is active');
  assert.deepEqual(Object.keys(activeModelPolicy()), ['copilot']);
});

test('a broken file keeps the last good policy and falls back to inline only when nothing is active', async t => {
  reset(t);
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-policy-'));
  const file = join(dir, 'policy.json');
  await writeFile(file, '{ broken');
  const logs = [];
  // Nothing active yet: inline lists are the fallback.
  const first = resolveModelPolicy(policyConfig({ policyFile: file, engines: { copilot: { models: { deny: ['haiku'] } } } }), { log: m => logs.push(m) });
  assert.equal(first.source, 'inline-after-file-error');
  assert.equal(allowedModel('copilot', 'claude-haiku-4.5', 'Claude Haiku 4.5'), false);
  // A good policy already active: a later broken read must not widen visibility.
  await writeFile(file, JSON.stringify({ engines: { copilot: { models: { deny: ['opus'] } } } }));
  assert.equal(resolveModelPolicy(policyConfig({ policyFile: file })).source, `file:${file}`);
  await writeFile(file, '{ broken again');
  const third = resolveModelPolicy(policyConfig({ policyFile: file }), { log: m => logs.push(m) });
  assert.equal(third.source, `keep:${file}`);
  assert.equal(allowedModel('copilot', 'claude-opus-5.5', 'Claude Opus 5.5'), false, 'previous deny still applies');
  assert.equal(logs.filter(m => m.includes('model policy file unusable')).length, 2);
});

test('a rejected policy keeps the previous one instead of widening', async t => {
  reset(t);
  setModelPolicy({ copilot: { models: { deny: ['haiku'] } } });
  const logs = [];
  const result = resolveModelPolicy(policyConfig({ engines: { copilot: { models: { deny: ['   '] } } } }), { log: m => logs.push(m) });
  assert.equal(result.source, 'invalid');
  assert.equal(allowedModel('copilot', 'claude-haiku-4.5', 'Claude Haiku 4.5'), false);
  assert.equal(logs.length, 1);
});

test('executable-only engine config is not mistaken for a policy', () => {
  const result = resolveModelPolicy(policyConfig({ engines: { copilot: { executable: 'copilot', args: ['--acp'] } } }));
  assert.equal(result.source, 'baseline');
  assert.deepEqual(result.engines, []);
});
