import { randomBytes } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

/** Identity that owns one in-memory native bridge. */
export interface NativeBridgeParent {
  readonly agentId: string;
  readonly sessionId: string;
}

/** Values a parent-authorized native activation may use. */
export interface NativeBridgeRequest {
  readonly provider: string;
  readonly model: string;
  readonly task: string;
  readonly signal: AbortSignal;
}

/** Values used to list native routes allowed for one parent session. */
export interface NativeBridgeRouteRequest {
  readonly signal: AbortSignal;
  readonly provider?: string;
  readonly model?: string;
}

/** One DSH skill name to load for the external engine. */
export interface NativeBridgeSkillRequest {
  readonly name: string;
  readonly signal: AbortSignal;
}

/** Text or a safe error returned by one native bridge tool callback. */
export type NativeBridgeToolResult = { readonly text: string } | { readonly error: string };

/** Text returned by a native activation and its disposal operation. */
export interface NativeBridgeActivation {
  readonly result: Promise<{ readonly text: string }>;
  dispose(): Promise<void>;
}

/** Diagnostic passed to the owning Host when a bridge operation fails. */
export interface NativeBridgeDiagnostic {
  readonly kind: 'activation-start-failed' | 'activation-dispose-failed' | 'routes-list-failed' | 'skill-load-failed' | 'server-error';
  readonly parent: NativeBridgeParent;
  readonly cause: unknown;
}

/** Input needed to create one parent-session-bound MCP endpoint. */
export interface CreateNativeBridgeOptions {
  readonly parent: NativeBridgeParent;
  readonly start?: (request: NativeBridgeRequest) => Promise<NativeBridgeActivation>;
  readonly listRoutes?: (request: NativeBridgeRouteRequest) => Promise<string>;
  readonly loadSkill?: (request: NativeBridgeSkillRequest) => Promise<NativeBridgeToolResult>;
  readonly report: (diagnostic: NativeBridgeDiagnostic) => void;
}

/** A live HTTP MCP endpoint and its complete teardown operation. */
export interface NativeBridge {
  readonly url: string;
  readonly authorization: string;
  /** The MCP skill loader name when this bridge exposes one. */
  readonly skillTool?: string;
  dispose(): Promise<void>;
}

interface NativeBridgeSession {
  readonly mcp: McpServer;
  readonly transport: NodeStreamableHTTPServerTransport;
}

type NativeToolResult = NativeBridgeToolResult;

/**
 * Start a loopback Streamable HTTP MCP server for one parent session.
 * The bearer token is generated per server, returned only to its owner, and never persisted.
 * Each request must target the bound loopback Host and Origin; browser requests may omit Origin.
 * Each MCP initialize request owns a separate in-memory protocol session; reconnects create new sessions.
 *
 * @param options - The parent identity, authorized activation and route callbacks, and diagnostic sink.
 * @returns The local MCP URL, one-time bearer value, and an operation that aborts and awaits active calls.
 */
export async function createNativeBridge(options: CreateNativeBridgeOptions): Promise<NativeBridge> {
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const shutdown = new AbortController();
  const sessions = new Map<string, NativeBridgeSession>();
  const active = new Set<Promise<void>>();
  const requests = new Set<Promise<void>>();
  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  let endpoint = '';
  let expectedHost = '';

  const report = (diagnostic: NativeBridgeDiagnostic): void => {
    try {
      options.report(diagnostic);
    } catch (_reporterFailed) {
      // A diagnostics callback failure must not change MCP request behavior.
    }
  };

  async function track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(() => undefined, () => undefined);
    active.add(settled);
    try {
      return await operation;
    } finally {
      active.delete(settled);
    }
  }

  async function start(request: Omit<NativeBridgeRequest, 'signal'>, requestSignal: AbortSignal): Promise<NativeToolResult> {
    if (options.start === undefined) return { error: 'Native subagent activation is unavailable.' };
    const signal = AbortSignal.any([shutdown.signal, requestSignal]);
    let activation: NativeBridgeActivation | undefined;
    let disposeActivation: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
      if (activation === undefined) return Promise.resolve();
      if (disposeActivation === undefined) {
        disposeActivation = activation.dispose().catch(cause => {
          report({ kind: 'activation-dispose-failed', parent: options.parent, cause });
        });
      }
      return disposeActivation;
    };
    const onAbort = (): void => { void dispose(); };
    try {
      activation = await options.start({ ...request, signal });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      const result = await activation.result;
      return { text: result.text };
    } catch (cause) {
      report({ kind: 'activation-start-failed', parent: options.parent, cause });
      return { error: 'Native subagent activation failed.' };
    } finally {
      signal.removeEventListener('abort', onAbort);
      await dispose();
    }
  }

  async function listRoutes(request: Omit<NativeBridgeRouteRequest, 'signal'>, requestSignal: AbortSignal): Promise<NativeToolResult> {
    if (options.listRoutes === undefined) return { error: 'Native model routes are unavailable.' };
    try {
      return { text: await options.listRoutes({ ...request, signal: AbortSignal.any([shutdown.signal, requestSignal]) }) };
    } catch (cause) {
      report({ kind: 'routes-list-failed', parent: options.parent, cause });
      return { error: 'Native model routes are unavailable.' };
    }
  }

  async function loadSkill(request: Omit<NativeBridgeSkillRequest, 'signal'>, requestSignal: AbortSignal): Promise<NativeToolResult> {
    if (options.loadSkill === undefined) return { error: 'DSH skill loading is unavailable.' };
    try {
      return await options.loadSkill({ ...request, signal: AbortSignal.any([shutdown.signal, requestSignal]) });
    } catch (cause) {
      report({ kind: 'skill-load-failed', parent: options.parent, cause });
      return { error: 'DSH skill could not be loaded.' };
    }
  }

  function toolResult(result: NativeToolResult): { content: [{ type: 'text'; text: string }]; isError?: true; structuredContent?: { text: string } } {
    if ('error' in result) return { isError: true, content: [{ type: 'text', text: result.error }] };
    return { content: [{ type: 'text', text: result.text }], structuredContent: { text: result.text } };
  }

  function createMcp(): McpServer {
    const mcp = new McpServer({ name: 'dsh-native-bridge', version: '1.0.0' });
    if (options.listRoutes !== undefined) {
      mcp.registerTool('list_native_routes', {
        title: 'List available native model routes',
        description: 'List only native provider and model routes authorized for this parent session. Set provider or model to narrow the list. Parent identity is fixed by this connection.',
        inputSchema: z.object({
          provider: z.string().min(1).max(256).optional().describe('Optional exact native route provider filter.'),
          model: z.string().min(1).max(256).optional().describe('Optional exact model id filter.'),
        }),
        outputSchema: z.object({ text: z.string() }),
      }, async ({ provider, model }, context) => {
        if (disposed) return toolResult({ error: 'Native bridge is closed.' });
        const result = await track(listRoutes({ provider, model }, context.mcpReq.signal));
        return toolResult(result);
      });
    }
    if (options.start !== undefined) {
      mcp.registerTool('start_subagent', {
        title: 'Start a native subagent',
        description: 'Start one native subagent with an explicit provider, model, and task. The provider and model select the native route. Parent identity is fixed by this connection and cannot be supplied or changed by the request.',
        inputSchema: z.object({
          provider: z.string().min(1).max(256).describe('Exact native model route provider.'),
          model: z.string().min(1).max(256).describe('Exact model id under the selected provider.'),
          task: z.string().min(1).max(20_000).describe('Task for the native subagent.'),
        }),
        outputSchema: z.object({ text: z.string() }),
      }, async ({ provider, model, task }, context) => {
        if (disposed) return toolResult({ error: 'Native bridge is closed.' });
        const result = await track(start({ provider, model, task }, context.mcpReq.signal));
        return toolResult(result);
      });
    }
    if (options.loadSkill !== undefined) {
      mcp.registerTool('dsh_skill', {
        title: 'Load a DSH skill',
        description: 'Load the full instructions for a skill named in the DSH session skill catalog. Use this MCP tool for DSH skills; engine built-in skill tools do not know the DSH catalog.',
        inputSchema: z.object({
          name: z.string().min(1).max(256).describe('Exact skill name from the DSH session skill catalog.'),
        }),
        outputSchema: z.object({ text: z.string() }),
      }, async ({ name }, context) => {
        if (disposed) return toolResult({ error: 'Native bridge is closed.' });
        const result = await track(loadSkill({ name }, context.mcpReq.signal));
        return toolResult(result);
      });
    }
    return mcp;
  }

  async function closeSession(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (session === undefined) return;
    sessions.delete(sessionId);
    try {
      await session.mcp.close();
    } catch (cause) {
      report({ kind: 'server-error', parent: options.parent, cause });
    }
  }

  async function handleRequest(request: import('node:http').IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.host !== expectedHost) {
      response.writeHead(403);
      response.end();
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== endpoint) {
      response.writeHead(403);
      response.end();
      return;
    }
    if (request.url !== '/mcp' || request.headers.authorization !== authorization) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const sessionIdHeader = request.headers['mcp-session-id'];
    const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader : undefined;
    if (sessionIdHeader !== undefined && sessionId === undefined) {
      response.writeHead(400);
      response.end();
      return;
    }
    let session = sessionId === undefined ? undefined : sessions.get(sessionId);
    if (sessionId !== undefined && session === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    if (disposed) {
      response.writeHead(503);
      response.end();
      return;
    }
    let createdSessionId: string | undefined;
    if (session === undefined) {
      const mcp = createMcp();
      let createdSession: NativeBridgeSession | undefined;
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomBytes(24).toString('base64url'),
        onsessioninitialized: sessionId => {
          if (disposed || createdSession === undefined) return;
          sessions.set(sessionId, createdSession);
          createdSessionId = sessionId;
        },
        onsessionclosed: sessionId => {
          const current = sessions.get(sessionId);
          if (current === createdSession) sessions.delete(sessionId);
        },
      });
      createdSession = { mcp, transport };
      session = createdSession;
      try {
        await mcp.connect(transport);
      } catch (cause) {
        report({ kind: 'server-error', parent: options.parent, cause });
        response.writeHead(500);
        response.end();
        return;
      }
    }

    try {
      await session.transport.handleRequest(request, response);
    } catch (cause) {
      report({ kind: 'server-error', parent: options.parent, cause });
      if (!response.headersSent) response.writeHead(500);
      if (!response.writableEnded) response.end();
    } finally {
      if (request.method === 'DELETE' && sessionId !== undefined) await session.mcp.close();
      if (createdSessionId === undefined && sessionId === undefined) {
        await session.mcp.close();
      }
    }
  }

  const http = createServer((request, response) => {
    const handled = handleRequest(request, response);
    requests.add(handled);
    void handled.then(() => requests.delete(handled), cause => {
      requests.delete(handled);
      report({ kind: 'server-error', parent: options.parent, cause });
      if (!response.headersSent) response.writeHead(500);
      if (!response.writableEnded) response.end();
    });
  });
  http.on('error', cause => report({ kind: 'server-error', parent: options.parent, cause }));

  const address = await new Promise<{ port: number }>((resolve, reject) => {
    const onError = (cause: Error): void => reject(cause);
    http.once('error', onError);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', onError);
      const bound = http.address();
      if (bound === null || typeof bound === 'string') {
        reject(/* plain-error: A loopback TCP listener must return an IP address. */ new Error('Native bridge did not bind an IP endpoint'));
        return;
      }
      resolve({ port: bound.port });
    });
  });
  endpoint = `http://127.0.0.1:${address.port}`;
  expectedHost = `127.0.0.1:${address.port}`;

  return {
    url: `${endpoint}/mcp`,
    authorization,
    ...(options.loadSkill === undefined ? {} : { skillTool: 'dsh_skill' }),
    dispose(): Promise<void> {
      if (disposePromise !== undefined) return disposePromise;
      disposed = true;
      shutdown.abort();
      const closed = new Promise<void>((resolve, reject) => {
        http.close(error => error === undefined ? resolve() : reject(error));
        http.closeAllConnections();
      });
      disposePromise = (async () => {
        await Promise.all([...sessions.keys()].map(closeSession));
        await Promise.all([...active]);
        await Promise.all([...requests]);
        await closed;
      })();
      return disposePromise;
    },
  };
}
