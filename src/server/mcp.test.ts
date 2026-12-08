import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startApiServer } from './app';
import { seedTestBot } from './testFixtures';

let fixture: Server;
let api: Awaited<ReturnType<typeof startApiServer>>;
let dir: string;
let client: Client;

const REPLY = 'Hello from the MCP fixture.';

function fixtureServer() {
  return createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      model: string;
      stream?: boolean;
    };
    if (!body.stream) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          id: 'mcp-fixture',
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [
            { index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: unknown, finish: string | null) =>
      response.write(
        `data: ${JSON.stringify({
          id: 'mcp-fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    chunk({ content: REPLY }, null);
    chunk({}, 'stop');
    response.end('data: [DONE]\n\n');
  });
}

async function configure() {
  const models = [
    {
      id: 'test-chat',
      name: 'Test chat',
      contextWindowTokens: 65536,
      maxOutputTokens: 8192,
      supportsImages: false,
    },
  ];
  const response = await fetch(api.url + '/providers', {
    method: 'POST',
    headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Local MCP fixture',
      kind: 'compatible',
      baseUrl: `http://127.0.0.1:${(fixture.address() as { port: number }).port}/v1`,
      defaultModel: 'test-chat',
      models,
      supportsImages: false,
      isDefault: true,
      apiKey: 'private-test-key',
    }),
  });
  expect(response.status).toBe(201);
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0];
  if (result.isError) throw new Error(text.text);
  return JSON.parse(text.text) as Record<string, unknown>;
}

function rawRequest(headers: Record<string, string>, body: unknown) {
  const url = new URL(api.url + '/mcp');
  return new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>(
    (resolve, reject) => {
      const request = httpRequest(
        url,
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode || 0,
              headers: response.headers,
              text: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      request.once('error', reject);
      request.end(JSON.stringify(body));
    },
  );
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), 'mukai-mcp-test-'));
  fixture = fixtureServer();
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  api = await startApiServer(0, {
    dataDir: dir,
    memoryExtractor: async () => ({ facts: [] }),
  });
  seedTestBot(api.store);
  await configure();
  client = new Client({ name: 'mukai-mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(api.url + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${api.token}` } },
  });
  await client.connect(transport);
});

afterEach(async () => {
  await client.close().catch(() => {});
  await api.shutdown();
  api.server.closeAllConnections();
  await new Promise<void>((resolve) => api.server.close(() => resolve()));
  fixture.closeAllConnections();
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe('Mukai MCP endpoint', () => {
  it('requires the owner bearer token', async () => {
    const result = await rawRequest(
      {},
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    );
    expect(result.status).toBe(401);
    expect(String(result.headers['www-authenticate'])).toContain('Bearer');
  });

  it('rejects an unconfigured host', async () => {
    const result = await rawRequest(
      { Host: 'mcp.example.test', Authorization: `Bearer ${api.token}` },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    );
    expect(result.status).toBe(403);
  });

  it('exposes only the curated control tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'list_approvals',
      'list_artifacts',
      'list_bots',
      'list_conversations',
      'list_tools',
      'list_workspaces',
      'read_conversation',
      'respond_to_approval',
      'send_message',
      'stop_response',
    ]);
  });

  it('discovers workspaces and bots', async () => {
    const workspaces = await call('list_workspaces');
    expect(workspaces.workspaces).toEqual([
      expect.objectContaining({ id: 'default', name: 'Test workspace' }),
    ]);
    const bots = await call('list_bots', { workspaceId: 'default' });
    expect(bots.bots).toEqual([expect.objectContaining({ id: 'scout', name: 'Scout' })]);
  });

  it('sends a message and reads the conversation back', async () => {
    const sent = await call('send_message', { botId: 'scout', text: 'Hello from MCP' });
    expect(sent.status).toBe('complete');
    expect(sent.conversationId).toBe('bot-scout');
    expect(sent.message).toMatchObject({ role: 'assistant', content: REPLY });

    const read = await call('read_conversation', { conversationId: 'bot-scout' });
    const messages = read.messages as { role: string; content: string }[];
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: REPLY });
    expect(messages.some((message) => message.content.includes('Hello from MCP'))).toBe(true);
    const byBot = await call('read_conversation', { botId: 'scout' });
    expect((byBot.messages as { content: string }[]).at(-1)?.content).toBe(REPLY);
  });

  it('lists artifacts and approvals without exposing execution tools', async () => {
    const artifacts = await call('list_artifacts', { botId: 'scout' });
    expect(artifacts.artifacts).toEqual([]);
    const approvals = await call('list_approvals', { workspaceId: 'default' });
    expect(approvals.pending).toEqual([]);
    expect(['ask-for-approval', 'full-access']).toContain(approvals.mode);
  });
});
