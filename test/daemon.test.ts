import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type * as Llm from '@deepseek-ai/dsh-llm';
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session';
import { AcpDaemon } from '../src/daemon.ts';
import { DaemonManagerClient } from '../src/daemon-client.ts';
import { createAcpDriverProvider } from '../src/acp-driver.ts';
import type { AcpBinding, AcpDriverInput, AcpManagerEvent, AcpRuntimeFacilities } from '../src/acp-driver.ts';
import type { DaemonHostEvent } from '../src/daemon-protocol.ts';

/** Write a fake ACP CLI that streams chunk 1, waits `delayMs`, then streams chunk 2 + end_turn. */
async function writeSlowCli(dir: string, delayMs: number): Promise<string> {
  const file = join(dir, 'slow-acp-cli.mjs');
  const script = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let cancelled = false;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp-slow-1',
        models: { currentModelId: 'claude-live', availableModels: [{ modelId: 'claude-live', name: 'Claude Live' }] },
        configOptions: [{ id: 'model', category: 'model', currentValue: 'claude-live', options: [{ value: 'claude-live', name: 'Claude Live' }] }],
      },
    });
  } else if (msg.method === 'session/cancel') {
    cancelled = true;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    cancelled = false;
    const sid = msg.params.sessionId;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PART-1:' } } } });
    setTimeout(() => {
      if (cancelled) {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
        return;
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PART-2-WHILE-RESTARTING:' } } } });
      setTimeout(() => {
        if (cancelled) {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
          return;
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PART-3-FINAL' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, ${delayMs});
    }, ${delayMs});
  }
});
`;
  await writeFile(file, script, 'utf8');
  return file;
}

function makeSessionFixture() {
  const events: Array<{ type: string; data: unknown; seq: SessionSeq; time: number }> = [];
  let inbox: { 'next-turn': Llm.UserMessage[]; 'next-step': Llm.UserMessage[] } = { 'next-turn': [], 'next-step': [] };
  let model: { pending: null; lastUsed: unknown } = { pending: null, lastUsed: null };
  const session = {
    append(type: string, data: unknown) {
      if (type === 'agent/inbox/spliced') {
        const d = data as { target: 'next-turn' | 'next-step'; start: number; removedCount?: number; inserted: Llm.UserMessage[] };
        inbox = { ...inbox, [d.target]: inbox[d.target].toSpliced(d.start, d.removedCount ?? 0, ...structuredClone(d.inserted)) };
      }
      if (type === 'execution/model-confirmed') model = { pending: null, lastUsed: structuredClone(data) };
      const ev = { type, data: structuredClone(data), seq: events.length as SessionSeq, time: Date.now() };
      events.push(ev);
      return ev;
    },
    snapshotEvents() { return events.map(e => ({ ...e })); },
  };
  class Accumulator {
    readonly chunks: unknown[] = [];
    push(v: unknown) { const c = structuredClone(v); this.chunks.push({ type: 'chunk', ...(c as object) }); return c; }
    snapshot() { return structuredClone(this.chunks); }
  }
  class Assembler {
    readonly values = new Map<unknown, { type: string; text: string }>();
    push(chunk: { type: string; index: unknown; blockType?: string; text?: string; block?: { type: string; text: string } }) {
      if (chunk.type === 'block-start') this.values.set(chunk.index, { type: chunk.blockType!, text: '' });
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') this.values.get(chunk.index)!.text += chunk.text!;
      if (chunk.type === 'block-end') this.values.set(chunk.index, chunk.block!);
    }
    blocks() { return [...this.values.values()]; }
    interruptedBlocks() { return this.blocks(); }
  }
  const runtime = {
    AssistantStreamAccumulator: Accumulator,
    BlockAssembler: Assembler,
    createAssistantMessage: ({ content, source }: { content: unknown; source: object }) => ({ id: randomUUID(), role: 'assistant', content, source: { kind: 'model', ...source } }),
    createToolResultMessage: ({ callId, content, isError }: { callId: string; content: unknown; isError?: boolean }) => ({ id: randomUUID(), role: 'tool', callId, content, isError: Boolean(isError) }),
    appendPluginRecord(s: typeof session, type: string, data: unknown) { return s.append(type, data).seq; },
  } as unknown as AcpRuntimeFacilities;
  const hostRuntime = {
    createScope: () => ({ ctx: { agents: { withInitiator: (_a: unknown, fn: () => Promise<void>) => fn() } } }),
    agentEvents: () => ({ emit: () => {} }),
  };
  return {
    events,
    session,
    runtime,
    hostRuntime,
    projections: { inbox: () => inbox, modelSelection: () => model },
  };
}

function assistantTexts(events: ReadonlyArray<{ type: string; data: unknown }>): string {
  const out: string[] = [];
  for (const ev of events) {
    if (ev.type === 'assistant/message') {
      const blocks = (ev.data as { message?: { content?: Array<{ type?: string; text?: string }> } })?.message?.content ?? [];
      for (const b of blocks) if (b.type === 'text' && b.text) out.push(b.text);
    } else if (ev.type === 'assistant/attempt') {
      const blocks = (ev.data as { partial?: { content?: Array<{ type?: string; text?: string }> } })?.partial?.content ?? [];
      for (const b of blocks) if (b.type === 'text' && b.text) out.push(b.text);
    }
  }
  return out.join('');
}

test('daemon keeps ACP turn running across simulated DSH restart and re-attaches without losing output', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-daemon-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const workspace = join(root, 'work');
  const stateDir = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const cli = await writeSlowCli(root, 180);
  const socketPath = join(stateDir, 'daemon.sock');

  const daemon = new AcpDaemon({
    socketPath,
    workspaceRoot: workspace,
    stateDir,
    ownerIdentity: { userId: 'alice', device: 'home' },
    engines: { copilot: { executable: process.execPath, args: [cli], home } },
  });
  await daemon.start();
  t.after(async () => { await daemon.close(); });

  const dshSessionId = 'session-restart-1' as unknown as SessionId;
  const listeners1 = new Set<(e: AcpManagerEvent) => void>();
  const client1 = new DaemonManagerClient({
    socketPath,
    onEvent: (ev: DaemonHostEvent) => {
      if (ev.dshSessionId === dshSessionId) for (const l of listeners1) l(ev as unknown as AcpManagerEvent);
    },
  });
  await client1.ready;

  const created = await client1.prepare({ userId: 'alice', device: 'home', dshSessionId, engine: 'copilot', cwd: workspace });
  const binding: AcpBinding = {
    id: created.id,
    userId: 'alice',
    device: 'home',
    dshSessionId,
    engine: 'copilot',
    modelId: created.modelId ?? 'claude-live',
    displayName: created.displayName ?? 'Claude Live',
    state: 'idle',
  };

  const fx = makeSessionFixture();
  const provider1 = createAcpDriverProvider({
    manager: client1 as unknown as Parameters<typeof createAcpDriverProvider>[0]['manager'],
    persistentDaemon: true,
    lookupBinding: () => binding,
    requestApproval: async () => 'allowed-once',
    subscribe: (_b, l) => { listeners1.add(l); return () => listeners1.delete(l); },
    runtime: fx.runtime,
  });
  const driver1 = provider1.create({
    id: dshSessionId,
    options: { provider: 'acp:copilot', model: 'claude-live' },
    session: fx.session,
    runtime: fx.hostRuntime,
    projections: fx.projections,
    lastTurn: 0,
  } as unknown as AcpDriverInput);
  driver1.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-live' });

  // Kick off the prompt and wait until PART-1 arrives.
  driver1.followup({ id: 'u1' as unknown as Llm.MessageId, role: 'user', content: [{ type: 'text', text: 'do long work' }], source: { kind: 'user' } });
  for (let i = 0; i < 60; i++) {
    if (fx.events.some(e => e.type === 'plugin:acp/turn-attached')) break;
    await new Promise(r => setTimeout(r, 15));
  }
  await new Promise(r => setTimeout(r, 60));

  // Simulate DSH restart mid-turn: dispose driver1 + disconnect client1.
  driver1.cancel({ kind: 'disposed' });
  await driver1.whenIdle();
  await client1.close();

  assert.ok(fx.events.some(e => e.type === 'plugin:acp/turn-detached'), 'driver recorded turn-detached seq on shutdown');

  // Wait long enough for PART-2 to be produced while DSH is completely offline.
  await new Promise(r => setTimeout(r, 220));

  // Simulate DSH coming back up with a fresh client2 + driver2 over the persisted session log.
  const listeners2 = new Set<(e: AcpManagerEvent) => void>();
  const client2 = new DaemonManagerClient({
    socketPath,
    onEvent: (ev: DaemonHostEvent) => {
      if (ev.dshSessionId === dshSessionId) for (const l of listeners2) l(ev as unknown as AcpManagerEvent);
    },
  });
  await client2.ready;
  t.after(async () => { await client2.close(); });

  const active = await client2.activeTurns({ userId: 'alice', device: 'home' });
  assert.equal(active.length, 1, 'daemon retained active/unacked turn while DSH was down');
  assert.equal(active[0].dshSessionId, dshSessionId);

  const provider2 = createAcpDriverProvider({
    manager: client2 as unknown as Parameters<typeof createAcpDriverProvider>[0]['manager'],
    persistentDaemon: true,
    lookupBinding: () => binding,
    requestApproval: async () => 'allowed-once',
    subscribe: (_b, l) => { listeners2.add(l); return () => listeners2.delete(l); },
    runtime: fx.runtime,
  });
  const driver2 = provider2.create({
    id: dshSessionId,
    options: { provider: 'acp:copilot', model: 'claude-live' },
    session: fx.session,
    runtime: fx.hostRuntime,
    projections: fx.projections,
    lastTurn: 1,
  } as unknown as AcpDriverInput);

  const reattached = await driver2.reattachTurn({ turnId: active[0].turnId });
  assert.equal(reattached, true);
  await driver2.whenIdle();

  const combined = assistantTexts(fx.events);
  assert.match(combined, /PART-1:/, 'kept output from before restart');
  assert.match(combined, /PART-2-WHILE-RESTARTING:/, 'replayed output generated while DSH was offline');
  assert.match(combined, /PART-3-FINAL/, 'streamed live output after reconnect until completion');

  const lastEnd = fx.events.filter(e => e.type === 'turn/end').at(-1);
  assert.deepEqual((lastEnd?.data as { reason?: unknown })?.reason, { kind: 'completed' });

  // Wait briefly for ackTurn to settle; daemon should no longer report it as unacked.
  await new Promise(r => setTimeout(r, 50));
  const remaining = await client2.activeTurns({ userId: 'alice', device: 'home' });
  assert.equal(remaining.length, 0, 'completed turn cleared from activeTurns after ack');
});

test('daemon delivers complete turn tail when turn finishes entirely while DSH is offline', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-daemon-offline-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const workspace = join(root, 'work');
  const stateDir = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const cli = await writeSlowCli(root, 60);
  const socketPath = join(stateDir, 'daemon.sock');

  const daemon = new AcpDaemon({
    socketPath,
    workspaceRoot: workspace,
    stateDir,
    ownerIdentity: { userId: 'alice', device: 'home' },
    engines: { copilot: { executable: process.execPath, args: [cli], home } },
  });
  await daemon.start();
  t.after(async () => { await daemon.close(); });

  const dshSessionId = 'session-restart-2' as unknown as SessionId;
  const listeners1 = new Set<(e: AcpManagerEvent) => void>();
  const client1 = new DaemonManagerClient({
    socketPath,
    onEvent: (ev: DaemonHostEvent) => {
      if (ev.dshSessionId === dshSessionId) for (const l of listeners1) l(ev as unknown as AcpManagerEvent);
    },
  });
  await client1.ready;

  const created = await client1.prepare({ userId: 'alice', device: 'home', dshSessionId, engine: 'copilot', cwd: workspace });
  const binding: AcpBinding = {
    id: created.id,
    userId: 'alice',
    device: 'home',
    dshSessionId,
    engine: 'copilot',
    modelId: created.modelId ?? 'claude-live',
    displayName: created.displayName ?? 'Claude Live',
    state: 'idle',
  };

  const fx = makeSessionFixture();
  const provider1 = createAcpDriverProvider({
    manager: client1 as unknown as Parameters<typeof createAcpDriverProvider>[0]['manager'],
    persistentDaemon: true,
    lookupBinding: () => binding,
    requestApproval: async () => 'allowed-once',
    subscribe: (_b, l) => { listeners1.add(l); return () => listeners1.delete(l); },
    runtime: fx.runtime,
  });
  const driver1 = provider1.create({
    id: dshSessionId,
    options: { provider: 'acp:copilot', model: 'claude-live' },
    session: fx.session,
    runtime: fx.hostRuntime,
    projections: fx.projections,
    lastTurn: 0,
  } as unknown as AcpDriverInput);
  driver1.model.select({ execution: 'acp', provider: 'acp:copilot', model: 'claude-live' });

  driver1.followup({ id: 'u2' as unknown as Llm.MessageId, role: 'user', content: [{ type: 'text', text: 'finish while down' }], source: { kind: 'user' } });
  for (let i = 0; i < 60; i++) {
    if (fx.events.some(e => e.type === 'plugin:acp/turn-attached')) break;
    await new Promise(r => setTimeout(r, 10));
  }

  // Disconnect immediately after prompt started, and wait for the CLI to finish completely while offline.
  driver1.cancel({ kind: 'disposed' });
  await driver1.whenIdle();
  await client1.close();

  await new Promise(r => setTimeout(r, 300));

  const listeners2 = new Set<(e: AcpManagerEvent) => void>();
  const client2 = new DaemonManagerClient({
    socketPath,
    onEvent: (ev: DaemonHostEvent) => {
      if (ev.dshSessionId === dshSessionId) for (const l of listeners2) l(ev as unknown as AcpManagerEvent);
    },
  });
  await client2.ready;
  t.after(async () => { await client2.close(); });

  const active = await client2.activeTurns({ userId: 'alice', device: 'home' });
  assert.equal(active.length, 1);
  assert.equal(active[0].running, false, 'turn already completed on daemon while DSH was offline');

  const provider2 = createAcpDriverProvider({
    manager: client2 as unknown as Parameters<typeof createAcpDriverProvider>[0]['manager'],
    persistentDaemon: true,
    lookupBinding: () => binding,
    requestApproval: async () => 'allowed-once',
    subscribe: (_b, l) => { listeners2.add(l); return () => listeners2.delete(l); },
    runtime: fx.runtime,
  });
  const driver2 = provider2.create({
    id: dshSessionId,
    options: { provider: 'acp:copilot', model: 'claude-live' },
    session: fx.session,
    runtime: fx.hostRuntime,
    projections: fx.projections,
    lastTurn: 1,
  } as unknown as AcpDriverInput);

  assert.equal(await driver2.reattachTurn({ turnId: active[0].turnId }), true);
  await driver2.whenIdle();

  const combined = assistantTexts(fx.events);
  assert.match(combined, /PART-2-WHILE-RESTARTING:/);
  assert.match(combined, /PART-3-FINAL/);
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await client2.activeTurns({ userId: 'alice', device: 'home' })).length, 0);
});
