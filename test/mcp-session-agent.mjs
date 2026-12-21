import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { appendFile } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';

const captureFile = process.argv[2];
const app = agent()
  .onRequest('initialize', () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true, ...(process.argv[3] === '--legacy' ? {} : { mcpCapabilities: { http: true } }) },
    agentInfo: { name: 'MCP session transport fixture', version: '1' },
  }))
  .onRequest('session/new', async ({ params }) => {
    const sessionId = randomUUID();
    await appendFile(captureFile, `${JSON.stringify({ method: 'new', mcpServers: params.mcpServers })}\n`);
    return { sessionId, models: { currentModelId: 'fixture', availableModels: [{ modelId: 'fixture', name: 'Fixture' }] } };
  });

app.onRequest('session/load', async ({ params }) => {
  await appendFile(captureFile, `${JSON.stringify({ method: 'load', mcpServers: params.mcpServers })}\n`);
  return {};
});

app.onRequest('session/prompt', () => ({ stopReason: 'end_turn' }));
app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
