import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startApiServer } from './app';
import { seedTestWorkspace, seedTestBot } from './testFixtures';
import { BotRepository } from './repositories/botRepository';
import { MessageRepository } from './repositories/messageRepository';
import { AttachmentRepository } from './repositories/attachmentRepository';
import { FileChangeRepository } from './repositories/fileChangeRepository';
import { scoutBot } from './services/botService';
import { WorkspaceRepository } from './repositories/workspaceRepository';
import type { Bot, ProviderSettings } from '../shared/ai';
import type { AIActivity } from '../shared/aiActivity';

let api: Awaited<ReturnType<typeof startApiServer>>;
let dir: string;
async function request<T>(path: string, body?: unknown) {
  const response = await fetch(api.url + path, {
    method: body ? 'PUT' : 'GET',
    headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: (await response.json()) as T };
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mukai-global-ai-'));
  api = await startApiServer(0, { dataDir: dir, memoryExtractor: async () => ({ facts: [] }) });
  seedTestWorkspace(api.store);
});
afterEach(async () => {
  await api.shutdown();
  api.server.closeAllConnections();
  await new Promise<void>((done) => api.server.close(() => done()));
  api.dispose();
  rmSync(dir, { recursive: true, force: true });
});

it('defaults to four globally, validates and persists updates, and preserves the independent pursuit limit', async () => {
  expect((await request('/limits')).data).toEqual({
    aiConcurrency: 4,
    pursuitConcurrency: 5,
    modelSerialization: { enabled: false, models: [] },
  });
  for (const value of [0, -1, 1.5, 51, '4'])
    expect((await request('/limits', { aiConcurrency: value })).status).toBe(400);
  expect((await request('/limits', { aiConcurrency: 2 })).data).toEqual({
    aiConcurrency: 2,
    pursuitConcurrency: 5,
    modelSerialization: { enabled: false, models: [] },
  });
  expect((await request('/limits', { pursuitConcurrency: 3 })).data).toEqual({
    aiConcurrency: 2,
    pursuitConcurrency: 3,
    modelSerialization: { enabled: false, models: [] },
  });
  await api.shutdown();
  api.server.closeAllConnections();
  await new Promise<void>((done) => api.server.close(() => done()));
  api.dispose();
  api = await startApiServer(0, { dataDir: dir, memoryExtractor: async () => ({ facts: [] }) });
  expect((await request('/limits')).data).toEqual({
    aiConcurrency: 2,
    pursuitConcurrency: 3,
    modelSerialization: { enabled: false, models: [] },
  });
  expect((await request<AIActivity>('/ai-activity')).data).toMatchObject({
    limit: 2,
    running: [],
    queued: [],
  });
  expect((await fetch(api.url + '/ai-activity')).status).toBe(401);
});

it('validates model serialization, preserves it on partial updates and persists selections while disabled', async () => {
  for (const modelSerialization of [
    null,
    { enabled: true },
    { enabled: 'true', models: [] },
    { enabled: true, models: [{ providerId: '', modelId: 'qwen' }] },
    { enabled: true, models: [{ providerId: 'local', modelId: '  ' }] },
    { enabled: true, models: [{ providerId: 'local', modelId: 'qwen', extra: true }] },
    { enabled: true, models: [], extra: true },
  ])
    expect((await request('/limits', { modelSerialization })).status).toBe(400);
  const models = [
    { providerId: 'local', modelId: 'qwen' },
    { providerId: 'local', modelId: 'deepseek' },
  ];
  expect(
    (await request('/limits', { modelSerialization: { enabled: true, models } })).data,
  ).toMatchObject({ aiConcurrency: 4, modelSerialization: { enabled: true, models } });
  expect((await request('/limits', { aiConcurrency: 2 })).data).toMatchObject({
    aiConcurrency: 2,
    modelSerialization: { enabled: true, models },
  });
  await request('/limits', { modelSerialization: { enabled: false, models } });
  await api.shutdown();
  api.server.closeAllConnections();
  await new Promise<void>((done) => api.server.close(() => done()));
  api.dispose();
  api = await startApiServer(0, { dataDir: dir, memoryExtractor: async () => ({ facts: [] }) });
  expect((await request('/limits')).data).toMatchObject({
    aiConcurrency: 2,
    modelSerialization: { enabled: false, models },
  });
});

it('reports working workspaces during tool calls without a provider request and clears finished responses', async () => {
  seedTestBot(api.store);
  new WorkspaceRepository(api.store).create({
    id: 'second',
    name: 'Second workspace',
    folder: null,
    computer: 'local',
    createdAt: new Date().toISOString(),
  });
  new BotRepository(api.store).create(scoutBot('second', 'other-bot'));
  const messages = new MessageRepository(
    api.store,
    new AttachmentRepository(api.store),
    new FileChangeRepository(api.store),
  );
  const turn = (botId: string) => {
    const assistantId = randomUUID();
    messages.createTurn({
      botId,
      conversationId: `bot-${botId}`,
      authorName: 'Scout',
      requestId: randomUUID(),
      userId: randomUUID(),
      assistantId,
      text: 'Use tools',
      attachmentIds: [],
    });
    return assistantId;
  };
  const first = turn('scout'),
    second = turn('scout'),
    other = turn('other-bot');
  const activity = (await request<AIActivity>('/ai-activity')).data;
  expect(activity.running).toEqual([]);
  expect(activity.workingWorkspaceIds).toEqual(['default', 'second']);
  messages.finish(first, 'Done', 'complete', null, '', []);
  expect((await request<AIActivity>('/ai-activity')).data.workingWorkspaceIds).toEqual([
    'default',
    'second',
  ]);
  messages.finish(second, 'Done', 'complete', null, '', []);
  expect((await request<AIActivity>('/ai-activity')).data.workingWorkspaceIds).toEqual(['second']);
  messages.finish(other, 'Stopped', 'stopped', null, '', []);
  expect((await request<AIActivity>('/ai-activity')).data.workingWorkspaceIds).toEqual([]);
});

it('queues selected models in real streamed chats, admits unrestricted models and applies a live switch-off', async () => {
  const responses: { model: string; response: ServerResponse }[] = [];
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    responses.push({ model: JSON.parse(body).model, response: res });
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const post = async <T>(path: string, body: unknown) => {
    const response = await fetch(api.url + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return (await response.json()) as T;
  };
  const work: Promise<string>[] = [];
  try {
    const models = ['qwen', 'deepseek', 'small'].map((id) => ({
      id,
      name: id,
      contextWindowTokens: 262144,
      maxOutputTokens: 4096,
      supportsImages: false,
    }));
    const config = {
      name: 'Local fixture',
      kind: 'compatible',
      baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`,
      defaultModel: 'qwen',
      isDefault: true,
      supportsImages: false,
      apiKey: 'fixture',
      models,
    };
    const local = await post<ProviderSettings>('/providers', config);
    const cloud = await post<ProviderSettings>('/providers', {
      ...config,
      name: 'Cloud fixture',
      isDefault: false,
    });
    const modelSerialization = {
      enabled: true,
      models: [
        { providerId: local.id, modelId: 'qwen' },
        { providerId: local.id, modelId: 'deepseek' },
      ],
    };
    expect((await request('/limits', { modelSerialization })).status).toBe(200);
    const bots: Bot[] = [];
    for (const [providerId, model] of [
      [local.id, 'qwen'],
      [local.id, 'deepseek'],
      [local.id, 'small'],
      [cloud.id, 'qwen'],
      [local.id, 'qwen'],
    ]) {
      bots.push(
        await post<Bot>('/bots', {
          name: `Bot ${bots.length}`,
          role: 'Assistant',
          instructions: 'Answer.',
          providerId,
          model,
          supportsImages: null,
          avatar: 'nova',
          workspaceId: 'default',
        }),
      );
    }
    const start = (index: number) =>
      work.push(
        fetch(api.url + `/bots/${bots[index].id}/chat`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: randomUUID(), text: 'Check', attachmentIds: [] }),
        }).then((response) => response.text()),
      );
    start(0);
    await vi.waitFor(() => expect(responses.map((item) => item.model)).toEqual(['qwen']));
    start(4);
    await vi.waitFor(() => expect(responses.map((item) => item.model)).toEqual(['qwen', 'qwen']));
    start(1);
    await vi.waitFor(async () =>
      expect((await request<AIActivity>('/ai-activity')).data.queued).toMatchObject([
        { modelId: 'deepseek', queueReason: 'selected-model' },
      ]),
    );
    start(2);
    await vi.waitFor(() =>
      expect(responses.map((item) => item.model)).toEqual(['qwen', 'qwen', 'small']),
    );
    start(3);
    await vi.waitFor(() =>
      expect(responses.map((item) => item.model)).toEqual(['qwen', 'qwen', 'small', 'qwen']),
    );
    expect((await request<AIActivity>('/ai-activity')).data).toMatchObject({
      limit: 4,
      queued: [{ modelId: 'deepseek', queueReason: 'selected-model' }],
    });
    expect((await request<AIActivity>('/ai-activity')).data.running).toHaveLength(4);
    const finish = ({ model, response }: (typeof responses)[number]) => {
      if (response.writableEnded) return;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ id: 'done', model, choices: [{ index: 0, delta: { content: 'Finished.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    };
    finish(responses[0]);
    await vi.waitFor(async () =>
      expect((await request<AIActivity>('/ai-activity')).data.running).toHaveLength(3),
    );
    // One Qwen is still generating, so DeepSeek must keep waiting despite a free slot.
    expect((await request<AIActivity>('/ai-activity')).data.queued).toMatchObject([
      { modelId: 'deepseek', queueReason: 'selected-model' },
    ]);
    await request('/limits', { modelSerialization: { ...modelSerialization, enabled: false } });
    await vi.waitFor(() =>
      expect(responses.map((item) => item.model)).toEqual([
        'qwen',
        'qwen',
        'small',
        'qwen',
        'deepseek',
      ]),
    );
    expect((await request<AIActivity>('/ai-activity')).data.queued).toEqual([]);
    responses.forEach(finish);
    await Promise.all(work);
    expect((await request<AIActivity>('/ai-activity')).data).toMatchObject({
      running: [],
      queued: [],
    });
  } finally {
    await api.shutdown();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    await Promise.allSettled(work);
  }
}, 20000);

it('queues actual chats across workspaces, shows their owners, cancels a queued chat, and admits the next one', async () => {
  const responses: ServerResponse[] = [];
  const provider = createServer(async (req, res) => {
    for await (const chunk of req) {
      void chunk;
    }
    responses.push(res);
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const finish = (res: ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({ id: 'done', model: 'fixture', choices: [{ index: 0, delta: { content: 'Finished.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    );
  };
  const posts = async <T>(path: string, body: unknown) => {
    const response = await fetch(api.url + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await response.json()) as T;
  };
  const work: Promise<string>[] = [];
  try {
    await posts<ProviderSettings>('/providers', {
      name: 'Global fixture',
      kind: 'compatible',
      baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`,
      defaultModel: 'fixture',
      isDefault: true,
      supportsImages: false,
      apiKey: 'fixture',
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          contextWindowTokens: 262144,
          maxOutputTokens: 4096,
          supportsImages: false,
        },
      ],
    });
    new WorkspaceRepository(api.store).create({
      id: 'second',
      name: 'Second workspace',
      folder: null,
      computer: 'local',
      createdAt: new Date().toISOString(),
    });
    const bots: Bot[] = [];
    for (let index = 0; index < 6; index++)
      bots.push(
        await posts<Bot>('/bots', {
          name: `Bot ${index}`,
          role: 'Assistant',
          instructions: 'Answer.',
          providerId: null,
          model: null,
          supportsImages: null,
          avatar: 'nova',
          workspaceId: index % 2 ? 'second' : 'default',
        }),
      );
    for (const bot of bots)
      work.push(
        fetch(api.url + `/bots/${bot.id}/chat`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: randomUUID(), text: 'Check', attachmentIds: [] }),
        }).then((response) => response.text()),
      );
    await vi.waitFor(() => expect(responses).toHaveLength(4));
    await vi.waitFor(async () =>
      expect((await request<AIActivity>('/ai-activity')).data.queued).toHaveLength(2),
    );
    const activity = (await request<AIActivity>('/ai-activity')).data;
    expect(
      [...activity.running, ...activity.queued].every(
        (item) => item.conversationId && item.messageId,
      ),
    ).toBe(true);
    expect(new Set(activity.running.map((item) => item.workspaceId))).toEqual(
      new Set(['default', 'second']),
    );
    expect(activity.running.some((item) => item.workspaceName === 'Second workspace')).toBe(true);
    const canceled = activity.queued[1];
    await posts(`/bots/${canceled.botId}/stop`, {});
    await vi.waitFor(async () =>
      expect((await request<AIActivity>('/ai-activity')).data.queued).toHaveLength(1),
    );
    expect(responses).toHaveLength(4);
    finish(responses[0]);
    await vi.waitFor(() => expect(responses).toHaveLength(5));
    expect((await request<AIActivity>('/ai-activity')).data.running).toHaveLength(4);
    responses.slice(1).forEach(finish);
    await Promise.all(work);
    expect((await request<AIActivity>('/ai-activity')).data).toMatchObject({
      running: [],
      queued: [],
    });
  } finally {
    await api.shutdown();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    await Promise.allSettled(work);
  }
}, 20000);
