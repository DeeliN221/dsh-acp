import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CopilotManager } from '../src/manager.ts';
import { AcpDaemon } from '../src/daemon.ts';
import { DaemonManagerClient } from '../src/daemon-client.ts';
import type { NewSessionRequest } from '@agentclientprotocol/sdk';

const fixture = resolve('test/mcp-session-agent.mjs');
type HttpMcpServer = Extract<NewSessionRequest['mcpServers'][number], { type: 'http' }>;
const server = (name: string, token: string): HttpMcpServer[] => [{
  type: 'http',
  name,
  url: 'https://mcp.invalid/mcp',
  headers: [{ name: 'Authorization', value: token }],
}];

async function waitUntil<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await read();
    if (result !== undefined) return result;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
  }
  throw new Error('MCP transport fixture did not report a request');
}

test('an engine without HTTP capability receives no bridge credentials on new or load', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acp-legacy-'));
  const captures = join(root, 'requests.jsonl');
  const manager = new CopilotManager({
    workspaceRoot: join(root, 'work'), stateDir: join(root, 'state'),
    executable: process.execPath, args: [fixture, captures, '--legacy'],
  });
  t.after(() => manager.close());
  await manager.ready;
  const session = await manager.create({ mcpServers: server('bridge', 'fixture-secret') });
  manager.suspendSession(session.id);
  await manager.resume(session.id);
  assert.deepEqual((await readFile(captures, 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [
    { method: 'new', mcpServers: [] }, { method: 'load', mcpServers: [] },
  ]);
});

test('each ACP session receives only its own in-memory MCP descriptors on new and load', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acp-mcp-session-'));
  const captures = join(root, 'requests.jsonl');
  const manager = new CopilotManager({
    workspaceRoot: join(root, 'work'),
    stateDir: join(root, 'state'),
    executable: process.execPath,
    args: [fixture, captures],
  });
  await manager.ready;
  t.after(() => manager.close());

  const firstDescriptors = server('first', 'secret-first');
  const first = await manager.create({ mcpServers: firstDescriptors });
  firstDescriptors[0]!.headers[0]!.value = 'mutated-after-create';
  const second = await manager.create({ mcpServers: server('second', 'secret-second') });
  manager.suspendSession(first.id);
  await manager.resume(first.id);

  const records = (await waitUntil(async () => {
    try { return (await readFile(captures, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
    catch { return undefined; }
  }));
  assert.deepEqual(records.map(record => record.mcpServers), [
    server('first', 'secret-first'),
    server('second', 'secret-second'),
    server('first', 'secret-first'),
  ]);
  assert.equal(records[2].method, 'load');
  assert.equal('mcpServers' in manager.snapshot(first.id), false);
  const journal = await readFile(join(root, 'state', 'display.jsonl'), 'utf8');
  assert(!journal.includes('secret-first'));
  assert(!journal.includes('secret-second'));
});

test('daemon accepts session MCP replacement without persisting or projecting descriptors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acp-mcp-daemon-'));
  const home = join(root, 'home');
  const cwd = join(root, 'cwd');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  const captures = join(root, 'requests.jsonl');
  const socketPath = join(root, 'daemon.sock');
  const daemon = new AcpDaemon({
    socketPath,
    workspaceRoot: join(root, 'work'),
    stateDir: join(root, 'state'),
    ownerIdentity: { userId: 'alice', device: 'test' },
    engines: { copilot: { executable: process.execPath, args: [fixture, captures] } },
  });
  await daemon.start();
  const client = new DaemonManagerClient({ socketPath });
  t.after(async () => {
    try { await client.close(); } finally { await daemon.close(); }
  });
  await client.ready;

  const session = await client.create({
    userId: 'alice', device: 'test', engine: 'copilot', cwd,
    dshSessionId: 'mcp-daemon-session', mcpServers: server('old', 'secret-old'),
  });
  assert.deepEqual(await client.setMcpServers({
    userId: 'alice', device: 'test', id: session.id, dshSessionId: session.dshSessionId,
    mcpServers: server('old', 'secret-old'),
  }), { restarted: false });
  await assert.rejects(client.setMcpServers({
    userId: 'another', device: 'test', id: session.id, dshSessionId: session.dshSessionId,
    mcpServers: server('foreign', 'secret-foreign'),
  }));
  await client.setMcpServers({
    userId: 'alice', device: 'test', id: session.id, dshSessionId: session.dshSessionId,
    mcpServers: server('fresh', 'secret-fresh'),
  });
  const handles = await client.durableHandles({ userId: 'alice', device: 'test' });
  assert.equal(JSON.stringify(handles).includes('secret-'), false);
  assert.equal(JSON.stringify(await client.snapshot({ userId: 'alice', device: 'test', id: session.id })).includes('secret-'), false);
  await client.prompt({ userId: 'alice', device: 'test', id: session.id }, 'hello');
  await client.waitForTurn({ userId: 'alice', device: 'test', id: session.id });

  const calls = (await readFile(captures, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(call => call.mcpServers), [server('old', 'secret-old'), server('fresh', 'secret-fresh')]);
  assert.equal(calls[1].method, 'load');
  const bindingLog = await readFile(join(root, 'state', 'bindings.jsonl'), 'utf8');
  assert(!bindingLog.includes('secret-old'));
  assert(!bindingLog.includes('secret-fresh'));
});
