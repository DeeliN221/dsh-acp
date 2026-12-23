import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { createNativeBridge, type NativeBridgeActivation, type NativeBridgeRequest } from '../src/native-bridge.ts';

type RpcResponse = {
  readonly result?: {
    readonly isError?: boolean;
    readonly tools?: readonly { readonly name: string; readonly inputSchema: { readonly properties?: Record<string, unknown> } }[];
    readonly content?: readonly { readonly text?: string }[];
    readonly structuredContent?: { readonly text?: string };
  };
  readonly error?: { readonly message?: string };
};

async function call(bridge: { url: string; authorization: string }, id: number, method: string, params?: object, init: RequestInit = {}): Promise<{ status: number; body: RpcResponse | undefined; sessionId?: string }> {
  const response = await fetch(bridge.url, {
    ...init,
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: bridge.authorization,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await response.text();
  if (text.length === 0) return { status: response.status, body: undefined };
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = text.split('\n').find(line => line.startsWith('data: '));
    return {
      status: response.status,
      body: data === undefined ? undefined : JSON.parse(data.slice(6)) as RpcResponse,
      sessionId: response.headers.get('mcp-session-id') ?? undefined,
    };
  }
  return {
    status: response.status,
    body: JSON.parse(text) as RpcResponse,
    sessionId: response.headers.get('mcp-session-id') ?? undefined,
  };
}

async function cancel(bridge: { url: string; authorization: string }, sessionId: string, requestId: number): Promise<number> {
  const response = await fetch(bridge.url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: bridge.authorization,
      'content-type': 'application/json',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }),
  });
  await response.text();
  return response.status;
}

function sessionHeader(sessionId: string): RequestInit {
  return { headers: { 'mcp-session-id': sessionId } };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(cause: Error): void } {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function rpcText(response: RpcResponse | undefined): string | undefined {
  return response?.result?.structuredContent?.text;
}

async function waitForCount(readCount: () => number, expected: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (readCount() >= expected) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Expected ${expected} native calls, got ${readCount()}`);
}

test('bridge exposes DSH skill loading as the dsh_skill MCP tool', async t => {
  const loads: string[] = [];
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    loadSkill: async ({ name }) => {
      loads.push(name);
      if (name === 'missing') return { error: 'skill "missing" is unavailable' };
      return { text: `SKILL BODY ${name}` };
    },
    report: () => {},
  });
  t.after(() => bridge.dispose());

  const init = await call(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  assert(init.sessionId);
  const session = sessionHeader(init.sessionId);
  const listed = await call(bridge, 1, 'tools/list', undefined, session);
  assert.deepEqual(listed.body?.result?.tools?.map(tool => tool.name), ['dsh_skill']);
  const loaded = await call(bridge, 2, 'tools/call', { name: 'dsh_skill', arguments: { name: 'code-router' } }, session);
  assert.equal(rpcText(loaded.body), 'SKILL BODY code-router');
  const missing = await call(bridge, 3, 'tools/call', { name: 'dsh_skill', arguments: { name: 'missing' } }, session);
  assert.equal(missing.body?.result?.isError, true);
  assert.equal(missing.body?.result?.content?.[0]?.text, 'skill "missing" is unavailable');
  assert.deepEqual(loads, ['code-router', 'missing']);
});

test('bridge exposes only scoped route and activation tools over Streamable HTTP', async t => {
  const routeQueries: { provider?: string; model?: string }[] = [];
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    listRoutes: async ({ provider, model }) => {
      routeQueries.push({ provider, model });
      return 'provider-a/model-1';
    },
    start: async () => ({ result: Promise.resolve({ text: 'finished' }), dispose: async () => {} }),
    report: () => {},
  });
  t.after(() => bridge.dispose());

  const init = await call(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  assert(init.sessionId);
  const session = sessionHeader(init.sessionId);
  const listed = await call(bridge, 1, 'tools/list', undefined, session);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body?.result?.tools?.map(tool => tool.name).sort(), ['list_native_routes', 'start_subagent']);
  const startTool = listed.body?.result?.tools?.find(tool => tool.name === 'start_subagent');
  assert.deepEqual(Object.keys(startTool?.inputSchema.properties ?? {}).sort(), ['model', 'provider', 'task']);

  const routes = await call(bridge, 2, 'tools/call', { name: 'list_native_routes', arguments: { provider: 'provider-a' } }, session);
  assert.equal(routes.status, 200);
  assert.equal(rpcText(routes.body), 'provider-a/model-1');
  assert.deepEqual(routeQueries, [{ provider: 'provider-a', model: undefined }]);

  const started = await call(bridge, 3, 'tools/call', { name: 'start_subagent', arguments: { provider: 'provider-a', model: 'model-1', task: 'do the work' } }, session);
  assert.equal(started.status, 200);
  assert.equal(rpcText(started.body), 'finished');
});

test('a reconnect initializes a new isolated MCP session', async t => {
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    listRoutes: async () => 'provider-a/model-1',
    start: async () => ({ result: Promise.resolve({ text: 'finished' }), dispose: async () => {} }),
    report: () => {},
  });
  t.after(() => bridge.dispose());

  const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } };
  const first = await call(bridge, 1, 'initialize', params);
  const second = await call(bridge, 2, 'initialize', params);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body?.error, undefined);
  assert.equal(second.body?.error, undefined);
  assert(first.sessionId);
  assert(second.sessionId);
  assert.notEqual(first.sessionId, second.sessionId);
  const firstList = await call(bridge, 3, 'tools/list', undefined, sessionHeader(first.sessionId));
  const secondList = await call(bridge, 4, 'tools/list', undefined, sessionHeader(second.sessionId));
  assert.equal(firstList.status, 200);
  assert.equal(secondList.status, 200);
});

test('concurrent calls return their own activation result when they complete out of order', async t => {
  const pending = new Map<string, ReturnType<typeof deferred<{ text: string }>>>();
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    listRoutes: async () => 'provider-a/model-1',
    start: async ({ task }: NativeBridgeRequest): Promise<NativeBridgeActivation> => {
      const result = deferred<{ text: string }>();
      pending.set(task, result);
      return { result: result.promise, dispose: async () => {} };
    },
    report: () => {},
  });
  t.after(() => bridge.dispose());
  const init = await call(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  assert(init.sessionId);
  const session = sessionHeader(init.sessionId);

  const first = call(bridge, 1, 'tools/call', { name: 'start_subagent', arguments: { provider: 'provider-a', model: 'model-1', task: 'first' } }, session);
  const second = call(bridge, 2, 'tools/call', { name: 'start_subagent', arguments: { provider: 'provider-b', model: 'model-2', task: 'second' } }, session);
  await waitForCount(() => pending.size, 2);
  pending.get('second')?.resolve({ text: 'result second' });
  pending.get('first')?.resolve({ text: 'result first' });
  const [firstResponse, secondResponse] = await Promise.all([first, second]);

  assert.equal(rpcText(firstResponse.body), 'result first');
  assert.equal(rpcText(secondResponse.body), 'result second');
});

test('notifications/cancelled aborts one live call while a parallel call keeps running', async t => {
  const pending = new Map<string, { readonly result: ReturnType<typeof deferred<{ text: string }>>; readonly request: NativeBridgeRequest; readonly disposed: ReturnType<typeof deferred<void>> }>();
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    listRoutes: async () => 'provider-a/model-1',
    start: async request => {
      const entry = { result: deferred<{ text: string }>(), request, disposed: deferred<void>() };
      pending.set(request.task, entry);
      return {
        result: entry.result.promise,
        dispose: async () => {
          entry.disposed.resolve();
          if (request.task === 'cancel this task') entry.result.reject(new Error('cancelled'));
        },
      };
    },
    report: () => {},
  });
  t.after(() => bridge.dispose());
  const init = await call(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  assert(init.sessionId);
  const session = sessionHeader(init.sessionId);
  const firstAbort = new AbortController();
  const first = call(bridge, 41, 'tools/call', { name: 'start_subagent', arguments: { provider: 'provider-a', model: 'model-1', task: 'cancel this task' } }, { ...session, signal: firstAbort.signal });
  const second = call(bridge, 42, 'tools/call', { name: 'start_subagent', arguments: { provider: 'provider-a', model: 'model-1', task: 'keep this task' } }, session);
  await waitForCount(() => pending.size, 2);

  assert.equal(await cancel(bridge, init.sessionId, 41), 202);
  await pending.get('cancel this task')?.disposed.promise;
  assert.equal(pending.get('cancel this task')?.request.signal.aborted, true);
  assert.equal(pending.get('keep this task')?.request.signal.aborted, false);
  firstAbort.abort();
  await assert.rejects(first);
  pending.get('keep this task')?.result.resolve({ text: 'still running' });
  const completed = await second;
  assert.equal(rpcText(completed.body), 'still running');
  assert.equal(pending.get('keep this task')?.request.signal.aborted, false);
});

test('a thrown skill load returns a fixed error and reports the diagnostic', async t => {
  const reported: string[] = [];
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    loadSkill: async () => { throw new Error('private skill failure') },
    report: diagnostic => reported.push(diagnostic.kind),
  });
  t.after(() => bridge.dispose());
  const init = await call(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  assert(init.sessionId);
  const failed = await call(bridge, 1, 'tools/call', { name: 'dsh_skill', arguments: { name: 'code-router' } }, sessionHeader(init.sessionId));
  assert.equal(failed.status, 200);
  assert.equal(failed.body?.result?.isError, true);
  assert.equal(rpcText(failed.body), undefined);
  assert.equal(JSON.stringify(failed.body).includes('private skill failure'), false);
  assert.deepEqual(reported, ['skill-load-failed']);
});

test('activation failures are reported and returned as MCP tool errors', async t => {
  const reported: string[] = [];
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    listRoutes: async () => 'provider-a/model-1',
    start: async () => ({
      result: Promise.reject(new Error('private activation failure')),
      dispose: async () => {},
    }),
    report: diagnostic => reported.push(diagnostic.kind),
  });
  t.after(() => bridge.dispose());
  const init = await call(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  assert(init.sessionId);

  const failed = await call(bridge, 1, 'tools/call', { name: 'start_subagent', arguments: { provider: 'provider-a', model: 'model-1', task: 'fail safely' } }, sessionHeader(init.sessionId));
  assert.equal(failed.status, 200);
  assert.equal(failed.body?.result?.isError, true);
  assert.equal(rpcText(failed.body), undefined);
  assert.equal(JSON.stringify(failed.body).includes('private activation failure'), false);
  assert.deepEqual(reported, ['activation-start-failed']);
});

test('bridge disposal aborts work and disposes an activation handle before its result settles', async () => {
  const result = deferred<{ text: string }>();
  const handleStarted = deferred<void>();
  const handleDisposal = deferred<void>();
  let receivedRequest: NativeBridgeRequest | undefined;
  let disposeCount = 0;
  const bridge = await createNativeBridge({
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    listRoutes: async () => 'provider-a/model-1',
    start: async request => {
      receivedRequest = request;
      handleStarted.resolve();
      return {
        result: result.promise,
        dispose: async () => {
          disposeCount++;
          handleDisposal.resolve();
        },
      };
    },
    report: () => {},
  });

  const init = await call(bridge, 0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  assert(init.sessionId);
  const request = call(bridge, 1, 'tools/call', { name: 'start_subagent', arguments: { provider: 'provider-a', model: 'model-1', task: 'cancel me' } }, sessionHeader(init.sessionId));
  await handleStarted.promise;
  const disposed = bridge.dispose();
  await handleDisposal.promise;
  assert.equal(receivedRequest?.signal.aborted, true);
  result.reject(new Error('cancelled'));
  await disposed;
  await assert.rejects(request);
  assert.equal(disposeCount, 1);
});

test('each parent gets a random token and hostile Host or Origin requests are rejected', async t => {
  const options = {
    parent: { agentId: 'parent-a', sessionId: 'session-a' },
    listRoutes: async () => 'provider-a/model-1',
    start: async () => ({ result: Promise.resolve({ text: 'finished' }), dispose: async () => {} }),
    report: () => {},
  };
  const first = await createNativeBridge(options);
  const second = await createNativeBridge(options);
  t.after(async () => { await first.dispose(); await second.dispose(); });
  assert.notEqual(first.authorization, second.authorization);

  const badToken = await fetch(first.url, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(badToken.status, 401);

  const badOrigin = await fetch(first.url, {
    method: 'POST',
    headers: { authorization: first.authorization, origin: 'http://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(badOrigin.status, 403);

  const badHost = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(first.url, {
      method: 'POST',
      headers: { authorization: first.authorization, host: 'evil.example', 'content-type': 'application/json' },
    }, response => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
  assert.equal(badHost, 403);
});
