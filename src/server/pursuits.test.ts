import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { migrations } from './db/migrations';
import { startApiServer } from './app';
import { seedTestBot } from './testFixtures';
import { PursuitRepository } from './repositories/pursuitRepository';
import {
  type Pursuit,
  type PursuitDetail,
  type PursuitRun,
  type PursuitInput,
  type WorkpadEntry,
  type WorkpadPage,
} from '../shared/pursuits';
import type { Bot, ChatMessage, ToolInfo } from '../shared/ai';
import type { ApprovalState } from '../shared/approvals';
import { pursuitActionSchema, pursuitDefinition } from './tools/pursuits/definition';
import { z } from 'zod';
import { pursuitReportProblem, pursuitReportSchema } from './tools/pursuits/report';
import { executePursuit } from './tools/pursuits/execute';
import { WorkspaceRepository } from './repositories/workspaceRepository';
import { BotRepository } from './repositories/botRepository';
import { scoutBot } from './services/botService';
import { isBotRuntimeContext } from '../shared/botSystemPrompt';

let api: Awaited<ReturnType<typeof startApiServer>>, fixture: Server, dir: string;
let mode:
  | 'create'
  | 'waiting'
  | 'completed'
  | 'blocked'
  | 'waiting_for_you'
  | 'no-report'
  | 'slow'
  | 'reminder'
  | 'report-fail'
  | 'workpad'
  | 'workpad-fail'
  | 'invalid-report' = 'create';
let calls: { messages: { role: string; content: unknown }[] }[] = [];
let nextWake: string,
  reportAttempts = 0;
let reportOverride: Record<string, unknown> = {};
let workpadPursuitId = '';
let createOwnerId: string | undefined;
let holdPursuitReply: Promise<void> | undefined;
const wakeReason = 'Allow time for the export to finish.';
const wakeInstructions =
  'Check the export status, then validate the output against the success criteria.';
const input: PursuitInput = {
  name: 'Review the notes',
  objective: 'Read notes and identify a useful next step.',
  successCriteria: 'A verified next step with supporting evidence.',
  firstRunAt: new Date(Date.now() + 3600000).toISOString(),
  deadline: null,
};
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
async function request<T>(path: string, method = 'GET', value?: unknown) {
  const response = await fetch(api.url + path, {
    method,
    headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  return { response, data: (await response.json()) as T };
}
async function createWithAI() {
  mode = 'create';
  const response = await fetch(api.url + '/bots/scout/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: randomUUID(),
      text: 'Create a scheduled pursuit to review notes.',
      attachmentIds: [],
    }),
  });
  expect(response.status).toBe(200);
  await response.text();
  const list = (await request<Pursuit[]>('/pursuits')).data;
  expect(list).toHaveLength(1);
  return list[0];
}
async function settled(id: string) {
  await vi.waitFor(() => expect(api.pursuits.detail(id).runs[0].status).not.toBe('running'), {
    timeout: 5000,
  });
  return api.pursuits.detail(id);
}
beforeEach(async () => {
  mode = 'create';
  calls = [];
  nextWake = new Date(Date.now() + 2 * 3600000).toISOString();
  reportAttempts = 0;
  reportOverride = {};
  workpadPursuitId = '';
  createOwnerId = undefined;
  holdPursuitReply = undefined;
  dir = mkdtempSync(join(tmpdir(), 'mukai-pursuit-test-'));
  fixture = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'memory-fixture',
          object: 'chat.completion',
          created: 1,
          model: 'test',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify({ facts: [] }) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    calls.push(body);
    if (
      ['report-fail', 'workpad-fail'].includes(mode) &&
      body.messages.some((m: { role: string }) => m.role === 'tool')
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Fixture failed after reporting.', type: 'invalid_request_error' },
        }),
      );
      return;
    }
    // Exercise the provider's schema boundary, not only execution of tool calls.
    if (
      body.tools?.some(
        (entry: { function: { parameters: { type?: string; anyOf?: unknown } } }) =>
          entry.function.parameters.type !== 'object' || entry.function.parameters.anyOf,
      )
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'Tool parameters must have an object root.',
            type: 'invalid_request_error',
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: unknown, finish: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({ id: 'pursuit-test', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    if (holdPursuitReply) {
      if (
        body.tools?.some(
          (entry: { function: { name: string } }) => entry.function.name === 'report_pursuit',
        )
      ) {
        await holdPursuitReply;
      } else {
        send({ role: 'assistant', content: 'Here are the details from the review.' });
        send({}, 'stop');
        res.end('data: [DONE]\n\n');
        return;
      }
    }
    if (mode === 'slow') {
      send({ role: 'assistant', content: 'Working…' });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        res.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (res.destroyed) return;
    }
    const hasTool = body.messages.some((m: { role: string }) => m.role === 'tool');
    if (['workpad', 'workpad-fail'].includes(mode) && !hasTool) {
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call-' + randomUUID(),
            type: 'function',
            function: {
              name: 'manage_pursuit',
              arguments: JSON.stringify({
                action: 'add_entry',
                pursuitId: workpadPursuitId,
                entry: {
                  type: 'work_item',
                  title: 'Verify exported rows',
                  content: 'The export is saved; validate the row count next.',
                  status: 'in_progress',
                },
              }),
            },
          },
        ],
      });
      send({}, 'tool_calls');
      res.end('data: [DONE]\n\n');
      return;
    }
    const reminded = body.messages.some(
      (m: { role: string; content: unknown }) =>
        m.role === 'user' &&
        isBotRuntimeContext(m.content) &&
        String(m.content).includes('This run finished without reporting a valid pursuit outcome'),
    );
    if (
      (!hasTool ||
        (mode === 'invalid-report' && reportAttempts === 1) ||
        (mode === 'workpad' && reportAttempts === 0)) &&
      mode !== 'no-report' &&
      mode !== 'slow' &&
      (mode !== 'reminder' || reminded)
    ) {
      const name = mode === 'create' ? 'manage_pursuit' : 'report_pursuit';
      const outcome =
        mode === 'reminder' ||
        mode === 'invalid-report' ||
        mode === 'report-fail' ||
        mode === 'workpad'
          ? 'waiting'
          : mode;
      const args =
        mode === 'create'
          ? { action: 'create', ...input, ...(createOwnerId ? { ownerBotId: createOwnerId } : {}) }
          : {
              status: outcome,
              summary: 'Verified the notes. Recorded evidence and the next step.',
              ...(outcome === 'waiting'
                ? {
                    nextRunAt: nextWake,
                    nextRunReason: wakeReason,
                    nextRunInstructions: wakeInstructions,
                  }
                : {}),
              ...(mode === 'invalid-report' && reportAttempts === 0 ? reportOverride : {}),
            };
      if (name === 'report_pursuit') reportAttempts++;
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call-' + randomUUID(),
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: 'Reviewed the notes and saved the outcome.' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const address = fixture.address();
  if (!address || typeof address === 'string') throw new Error('Fixture failed');
  api = await startApiServer(0, { dataDir: dir });
  seedTestBot(api.store);
  await request('/providers', 'POST', {
    name: 'Fixture',
    kind: 'compatible',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    defaultModel: 'test',
    supportsImages: false,
    isDefault: true,
    apiKey: 'test-only',
  });
});
afterEach(async () => {
  if (api) {
    await api.shutdown();
    await close(api.server);
  }
  if (fixture) await close(fixture);
  if (dir) {
    expect(dir.startsWith(join(tmpdir(), 'mukai-pursuit-test-'))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
describe('AI-owned pursuits and scheduled runs', () => {
  it('pages run history beyond the default recent runs and validates page bounds', async () => {
    const repository = new PursuitRepository(api.store);
    const p = repository.create('default', 'scout', input, Date.now());
    const ids: string[] = [];
    for (let index = 0; index < 105; index++) {
      repository.setStatus(p.id, 'active', '', Date.now());
      const run = repository.claim(p.id, 'manual', Date.now())!;
      ids.unshift(run.id);
      repository.finish(run.id, 'complete', 'Recorded.', null, 'waiting_for_you', Date.now());
    }
    const defaults = (await request<PursuitDetail>(`/pursuits/${p.id}`)).data;
    expect(defaults.runs).toHaveLength(100);
    expect(defaults.runCount).toBe(105);
    const first = (await request<PursuitDetail>(`/pursuits/${p.id}?runLimit=6`)).data;
    expect(first.runs.map((run) => run.id)).toEqual(ids.slice(0, 6));
    const last = (await request<PursuitDetail>(`/pursuits/${p.id}?runLimit=6&runOffset=100`)).data;
    expect(last.runs.map((run) => run.id)).toEqual(ids.slice(100));
    expect(last.runCount).toBe(105);
    for (const query of ['runLimit=0', 'runLimit=101', 'runOffset=-1', 'runOffset=1.5']) {
      expect((await request(`/pursuits/${p.id}?${query}`)).response.status).toBe(400);
    }
  });
  it('queues a reply in the original run and links a notification follow-up back to it', async () => {
    const pursuit = await createWithAI();
    mode = 'completed';
    let releaseRun!: () => void;
    holdPursuitReply = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const run = api.pursuits.runNow(pursuit.id);
    const path = `/conversations/${run.conversationId}`;
    expect((await request(path)).data).toMatchObject({
      kind: 'pursuit_run',
      pursuitId: pursuit.id,
      runId: run.id,
    });
    const message = { text: 'Which notes were verified?', attachmentIds: [] };
    try {
      const direct = await request(`${path}/chat`, 'POST', { ...message, requestId: randomUUID() });
      expect(direct.response.status).toBe(409);
      const queued = await request(`${path}/followups`, 'POST', { ...message, id: randomUUID() });
      expect(queued.response.status).toBe(201);
      const history = (await request<ChatMessage[]>(`${path}/messages`)).data;
      expect(history.some((item) => item.content === message.text)).toBe(false);
    } finally {
      releaseRun();
    }

    const detail = await settled(pursuit.id);
    expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]).toMatchObject({
      status: 'complete',
      summary: 'Verified the notes. Recorded evidence and the next step.',
    });
    const history = await vi.waitFor(
      async () => {
        const { data } = await request<ChatMessage[]>(`${path}/messages`);
        expect(data.at(-1)).toMatchObject({
          role: 'assistant',
          status: 'complete',
          content: 'Here are the details from the review.',
        });
        return data;
      },
      { timeout: 5000 },
    );
    expect(history.at(-2)).toMatchObject({ role: 'user', content: message.text });
    expect(api.pursuits.detail(pursuit.id).runs).toEqual(detail.runs);

    const source = history.find((item) => item.role === 'assistant')!;
    const update = { title: 'Review is ready', message: 'I verified the notes.' };
    api.notifications.notify(scoutBot(), source.id, 'pursuit-update', update);
    const notification = api.notifications.list('default').items[0];
    const chat = api.notifications.continue('default', notification.id);
    const seeded = (await request<ChatMessage[]>(`/conversations/${chat.id}/messages`)).data;
    expect(seeded).toMatchObject([
      {
        role: 'assistant',
        content: update.message,
        notificationSource: {
          conversationId: run.conversationId,
          messageId: source.id,
          runId: run.id,
          pursuitId: pursuit.id,
          kind: 'pursuit_run',
        },
      },
    ]);
    const response = await fetch(`${api.url}/conversations/${chat.id}/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...message, requestId: randomUUID() }),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(calls.at(-1)?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: expect.stringMatching(new RegExp(`<notification-source>[\\s\\S]*${run.id}`)),
        }),
      ]),
    );
  });
  it('defaults to five shared slots, validates changes and persists limits across a restart', async () => {
    expect((await request('/limits')).data).toEqual({
      pursuitConcurrency: 5,
      aiConcurrency: 4,
      modelSerialization: { enabled: false, models: [] },
    });
    for (const value of [0, -1, 1.5, 51, '3']) {
      expect((await request('/limits', 'PUT', { pursuitConcurrency: value })).response.status).toBe(
        400,
      );
    }
    expect((await request('/limits', 'PUT', { pursuitConcurrency: 3 })).data).toEqual({
      pursuitConcurrency: 3,
      aiConcurrency: 4,
      modelSerialization: { enabled: false, models: [] },
    });
    await api.shutdown();
    await close(api.server);
    api = await startApiServer(0, { dataDir: dir });
    expect((await request('/limits')).data).toEqual({
      pursuitConcurrency: 3,
      aiConcurrency: 4,
      modelSerialization: { enabled: false, models: [] },
    });
  });
  it('shares capacity across bots and workspaces instead of allowing five per workspace', async () => {
    const bots = new BotRepository(api.store);
    new WorkspaceRepository(api.store).create({
      id: 'other',
      name: 'Other',
      folder: null,
      createdAt: new Date().toISOString(),
      computer: 'local',
    });
    bots.create(scoutBot('other', 'other-bot'));
    mode = 'slow';
    const pursuits = Array.from({ length: 6 }, (_, index) =>
      api.pursuits.create(bots.find(index % 2 ? 'other-bot' : 'scout')!, input),
    );
    for (const p of pursuits.slice(0, 5)) api.pursuits.runNow(p.id);
    expect(() => api.pursuits.runNow(pursuits[5].id)).toThrow('scheduler is busy');
    expect(pursuits.slice(0, 5).every((p) => api.pursuits.detail(p.id).runs.length === 1)).toBe(
      true,
    );
    for (const p of pursuits.slice(0, 5)) api.pursuits.control(p.id, 'paused');
    await Promise.all(pursuits.slice(0, 5).map((p) => settled(p.id)));
  });
  it.each([false, true])(
    'queues an approved continuation behind unrelated work (restart: %s)',
    async (restart) => {
      const first = await createWithAI();
      await request('/limits', 'PUT', { pursuitConcurrency: 1 });
      await request('/approvals', 'PUT', { mode: 'ask-for-approval' });
      workpadPursuitId = first.id;
      mode = 'workpad';
      api.pursuits.runNow(first.id);
      const pending = await vi.waitFor(async () => {
        const state = (await request<ApprovalState>('/approvals')).data;
        expect(state.pending).toHaveLength(1);
        return state.pending[0];
      });
      const other = api.pursuits.create(new BotRepository(api.store).find('scout')!, input);
      mode = 'slow';
      api.pursuits.runNow(other.id);
      expect(api.pursuits.detail(first.id).runs[0].status).toBe('running');
      await request(`/approvals/${pending.id}`, 'POST', { approved: true });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(api.pursuits.workpad(first.id).entries).toHaveLength(0);
      if (restart) {
        await api.shutdown();
        expect(api.pursuits.detail(first.id).runs[0].status).toBe('running');
        await close(api.server);
        mode = 'workpad';
        api = await startApiServer(0, { dataDir: dir });
      } else {
        api.pursuits.control(other.id, 'paused');
        mode = 'workpad';
        await settled(other.id);
      }
      const finished = await settled(first.id);
      expect(finished.runs[0]).toMatchObject({ status: 'complete', error: null });
      expect(api.pursuits.workpad(first.id).entries).toHaveLength(1);
      expect(api.pursuits.detail(first.id).runs).toHaveLength(1);
      expect((await request<ApprovalState>('/approvals')).data.pending).toEqual([]);
    },
  );
  it.each(['workpad-fail', 'report-fail'] as const)(
    'retries %s in the same run with saved tool results and no duplicate work',
    async (failure) => {
      const p = await createWithAI();
      workpadPursuitId = p.id;
      mode = failure;
      await request(`/pursuits/${p.id}/run`, 'POST');
      const failed = (await settled(p.id)).runs[0];
      expect(failed.status).toBe('failed');
      const history = (
        await request<ChatMessage[]>(`/conversations/${failed.conversationId}/messages`)
      ).data;
      const before = api.pursuits.workpad(p.id).entries;
      mode = failure === 'workpad-fail' ? 'workpad' : 'waiting';
      const callsBeforeRetry = calls.length;
      const retry = await request<PursuitRun>(`/pursuits/${p.id}/retry`, 'POST', {
        runId: failed.id,
      });
      expect(retry.response.status).toBe(200);
      expect(retry.data).toMatchObject({
        id: failed.id,
        conversationId: failed.conversationId,
        status: 'running',
      });
      const done = await settled(p.id);
      expect(done.runs).toHaveLength(1);
      expect(done.runs[0]).toMatchObject({ id: failed.id, status: 'complete', error: null });
      expect(done.pursuit.status).toBe('waiting');
      expect(calls[callsBeforeRetry].messages.some((m) => m.role === 'tool')).toBe(true);
      expect(api.pursuits.workpad(p.id).entries).toEqual(before);
      const after = (
        await request<ChatMessage[]>(`/conversations/${failed.conversationId}/messages`)
      ).data;
      expect(after.map((m) => [m.id, m.requestId])).toEqual(
        history.map((m) => [m.id, m.requestId]),
      );
      expect(
        (await request(`/pursuits/${p.id}/retry`, 'POST', { runId: failed.id })).response.status,
      ).toBe(409);
    },
  );
  it('rejects retries for a different pursuit, concurrent runs and expired deadlines', async () => {
    const p = await createWithAI();
    mode = 'report-fail';
    api.pursuits.runNow(p.id);
    const run = (await settled(p.id)).runs[0];
    const other = api.pursuits.create(new BotRepository(api.store).find('scout')!, input);
    expect(
      (await request(`/pursuits/${other.id}/retry`, 'POST', { runId: run.id })).response.status,
    ).toBe(404);
    api.store.run(
      'UPDATE pursuits SET deadline=? WHERE id=?',
      new Date(Date.now() - 1000).toISOString(),
      p.id,
    );
    expect(
      (await request(`/pursuits/${p.id}/retry`, 'POST', { runId: run.id })).response.status,
    ).toBe(409);
    api.store.run('UPDATE pursuits SET deadline=NULL WHERE id=?', p.id);
    api.pursuits.control(p.id, 'active');
    mode = 'slow';
    api.pursuits.runNow(p.id);
    expect(
      (await request(`/pursuits/${p.id}/retry`, 'POST', { runId: run.id })).response.status,
    ).toBe(409);
  });
  it.each(['workpad', 'workpad-fail'] as const)(
    'persists model-authored entries with run provenance when the run is %s',
    async (runMode) => {
      const p = await createWithAI();
      workpadPursuitId = p.id;
      mode = runMode;
      await request(`/pursuits/${p.id}/run`, 'POST');
      const result = await settled(p.id);
      const workpad = api.pursuits.workpad(p.id);
      expect(workpad.entries).toHaveLength(1);
      expect(workpad.entries[0]).toMatchObject({
        title: 'Verify exported rows',
        status: 'in_progress',
        authorBotId: 'scout',
        originRunId: result.runs[0].id,
        updatedRunId: result.runs[0].id,
      });
      expect(result.runs[0].status).toBe(runMode === 'workpad' ? 'complete' : 'failed');
      expect(result.pursuit.status).toBe(runMode === 'workpad' ? 'waiting' : 'waiting_for_you');
    },
  );
  async function workpadTool(
    value: Parameters<typeof executePursuit>[0],
    conversationId?: string,
    bot?: Bot,
  ) {
    return executePursuit(
      value,
      {
        bot: bot || (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!,
        pursuits: api.pursuits,
        onActivity() {},
        signal: new AbortController().signal,
        scheduledRun: Boolean(conversationId),
        conversationId,
      },
      randomUUID(),
    );
  }
  it('validates Workpad actions without changing the object provider schema', () => {
    const pursuitId = randomUUID();
    expect(
      pursuitActionSchema.safeParse({
        action: 'add_entry',
        pursuitId,
        entry: { type: 'blocker', title: 'Access', content: 'Need access', status: 'done' },
      }).success,
    ).toBe(false);
    expect(
      pursuitActionSchema.safeParse({
        action: 'add_entry',
        pursuitId,
        entry: {
          type: 'note',
          title: 'Source',
          content: 'Reviewed',
          links: [{ kind: 'url', label: 'Bad URL', target: 'javascript:alert(1)' }],
        },
      }).success,
    ).toBe(false);
    expect(
      pursuitActionSchema.safeParse({
        action: 'update_entry',
        pursuitId,
        entryId: randomUUID(),
        expectedRevision: 1,
        patch: {},
      }).success,
    ).toBe(false);
    expect(
      pursuitActionSchema.safeParse({
        action: 'update_entry',
        pursuitId,
        entryId: randomUUID(),
        patch: { content: 'Updated' },
      }).success,
    ).toBe(false);
    expect(z.toJSONSchema(pursuitDefinition.inputSchema).type).toBe('object');
  });
  it('adds and updates entries through the tool, preserves provenance and rejects stale overwrites', async () => {
    const p = await createWithAI(),
      repository = new PursuitRepository(api.store);
    const run = repository.claim(p.id, 'manual', Date.now())!;
    const added = await workpadTool(
      {
        action: 'add_entry',
        pursuitId: p.id,
        entry: {
          type: 'work_item',
          title: 'Validate export',
          content: 'Check row counts against the source.',
          links: [{ kind: 'file', target: 'exports/results.csv', label: 'Export' }],
        },
      },
      run.conversationId,
    );
    expect(added.ok).toBe(true);
    const entry = added.result as WorkpadEntry;
    expect(entry).toMatchObject({
      status: 'todo',
      authorBotId: 'scout',
      originRunId: run.id,
      updatedRunId: run.id,
      revision: 1,
    });
    const updated = await workpadTool(
      {
        action: 'update_entry',
        pursuitId: p.id,
        entryId: entry.id,
        expectedRevision: 1,
        patch: { status: 'done', content: 'Verified all 42 source rows are present.' },
      },
      run.conversationId,
    );
    expect(updated.result).toMatchObject({
      id: entry.id,
      status: 'done',
      revision: 2,
      links: entry.links,
    });
    expect(
      (
        await workpadTool({
          action: 'update_entry',
          pursuitId: p.id,
          entryId: entry.id,
          expectedRevision: 1,
          patch: { content: 'Stale edit' },
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await workpadTool({
          action: 'update_entry',
          pursuitId: p.id,
          entryId: entry.id,
          expectedRevision: 2,
          patch: { status: 'resolved' },
        })
      ).ok,
    ).toBe(false);
    const read = await workpadTool({ action: 'get_entry', pursuitId: p.id, entryId: entry.id });
    expect(read.result).toMatchObject({
      content: 'Verified all 42 source rows are present.',
      revision: 2,
    });
    repository.finish(
      run.id,
      'failed',
      'Provider failed after saving progress.',
      'Provider failure',
      'waiting_for_you',
      Date.now(),
    );
    expect(api.pursuits.workpad(p.id).entries).toHaveLength(1);
    await api.shutdown();
    await close(api.server);
    api = await startApiServer(0, { dataDir: dir });
    expect(api.pursuits.workpadEntry(p.id, entry.id)).toMatchObject({
      status: 'done',
      originRunId: run.id,
      revision: 2,
    });
    expect(api.store.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('filters, paginates, resolves and archives current state through tools and the read API', async () => {
    const p = await createWithAI(),
      bot = (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!;
    const blocker = api.pursuits.addEntryOwned(bot, p.id, {
      type: 'blocker',
      title: 'Needs access',
      content: 'Provide export access.',
    });
    for (let i = 0; i < 22; i++)
      api.pursuits.addEntryOwned(bot, p.id, {
        type: 'note',
        title: `Finding ${i}`,
        content: `Verified finding ${i}.`,
      });
    const first = await workpadTool({ action: 'list_entries', pursuitId: p.id, limit: 10 });
    expect(first.result).toMatchObject({ total: 23, nextOffset: 10 });
    expect((first.result as WorkpadPage).entries[0].id).toBe(blocker.id);
    const second = await workpadTool({
      action: 'list_entries',
      pursuitId: p.id,
      limit: 10,
      offset: 10,
    });
    expect(
      (second.result as WorkpadPage).entries.some((entry) =>
        (first.result as WorkpadPage).entries.some((old) => old.id === entry.id),
      ),
    ).toBe(false);
    api.pursuits.updateEntryOwned(bot, p.id, blocker.id, { status: 'resolved' }, 1);
    const filtered = await request<WorkpadPage>(
      `/pursuits/${p.id}/workpad?type=blocker&status=resolved`,
    );
    expect(filtered.data.entries).toHaveLength(1);
    api.pursuits.updateEntryOwned(bot, p.id, blocker.id, { status: 'archived' }, 2);
    expect(api.pursuits.workpad(p.id).total).toBe(22);
    expect(api.pursuits.workpad(p.id, { includeArchived: true }).total).toBe(23);
    expect(
      (await request<WorkpadPage>(`/pursuits/${p.id}/workpad?status=archived`)).data.entries[0].id,
    ).toBe(blocker.id);
    expect(
      (await request<WorkpadEntry>(`/pursuits/${p.id}/workpad?entryId=${blocker.id}`)).data.status,
    ).toBe('archived');
    expect((await request(`/pursuits/${p.id}/workpad?limit=0`)).response.status).toBe(400);
  });
  it('enforces pursuit ownership, run scope and reference scope', async () => {
    const p = await createWithAI(),
      bot = (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!;
    const other = (
      await request<Bot>('/bots', 'POST', {
        name: 'Other',
        role: 'Assistant',
        instructions: 'Help.',
        providerId: null,
        model: null,
        supportsImages: null,
        avatar: 'atlas',
      })
    ).data;
    const entry = api.pursuits.addEntryOwned(bot, p.id, {
      type: 'decision',
      title: 'Use CSV',
      content: 'CSV matches the receiving system.',
    });
    expect(
      (
        await workpadTool(
          { action: 'get_entry', pursuitId: p.id, entryId: entry.id },
          undefined,
          other,
        )
      ).ok,
    ).toBe(false);
    expect(
      (await workpadTool({ action: 'list_entries', pursuitId: p.id }, undefined, other)).ok,
    ).toBe(false);
    expect(
      (
        await workpadTool(
          {
            action: 'update_entry',
            pursuitId: p.id,
            entryId: entry.id,
            expectedRevision: 1,
            patch: { content: 'Unauthorized' },
          },
          undefined,
          other,
        )
      ).ok,
    ).toBe(false);
    const second = api.pursuits.create(bot, { ...input, name: 'Another pursuit' });
    const run = new PursuitRepository(api.store).claim(p.id, 'manual', Date.now())!;
    expect(() =>
      api.pursuits.addEntryOwned(
        bot,
        second.id,
        { type: 'note', title: 'Wrong run', content: 'Wrong pursuit.' },
        run.conversationId,
      ),
    ).toThrow('own Workpad');
    expect(() => api.pursuits.getEntryOwned(bot, second.id, entry.id)).toThrow('not found');
    expect(() =>
      api.pursuits.addEntryOwned(bot, second.id, {
        type: 'reference',
        title: 'Wrong entry',
        content: 'Linked entry',
        links: [{ kind: 'entry', target: entry.id, label: 'Decision' }],
      }),
    ).toThrow('not found');
    expect(() =>
      api.pursuits.addEntryOwned(bot, p.id, {
        type: 'reference',
        title: 'Missing conversation',
        content: 'Link',
        links: [{ kind: 'conversation', target: 'missing', label: 'Conversation' }],
      }),
    ).toThrow('workspace');
    expect(() =>
      api.pursuits.addEntryOwned(bot, p.id, {
        type: 'reference',
        title: 'Missing artifact',
        content: 'Link',
        links: [{ kind: 'artifact', target: 'missing', label: 'Artifact' }],
      }),
    ).toThrow('workspace');
    new WorkspaceRepository(api.store).create({
      id: 'other-workspace',
      name: 'Other workspace',
      folder: null,
      createdAt: new Date().toISOString(),
    });
    const foreignBot = scoutBot('other-workspace', 'foreign-bot');
    new BotRepository(api.store).create(foreignBot);
    expect(() =>
      api.pursuits.addEntryOwned(bot, p.id, {
        type: 'reference',
        title: 'Foreign conversation',
        content: 'Link',
        links: [{ kind: 'conversation', target: 'bot-foreign-bot', label: 'Foreign conversation' }],
      }),
    ).toThrow('workspace');
    const linked = api.pursuits.addEntryOwned(
      bot,
      p.id,
      {
        type: 'reference',
        title: 'Supporting context',
        content: 'Why CSV was selected.',
        links: [
          { kind: 'entry', target: entry.id, label: 'Decision' },
          { kind: 'conversation', target: run.conversationId, label: 'Run' },
        ],
      },
      run.conversationId,
    );
    expect(linked.links).toHaveLength(2);
    new PursuitRepository(api.store).finish(
      run.id,
      'complete',
      'Recorded context.',
      null,
      'completed',
      Date.now(),
    );
  });
  it('lets main create through the SDK for another bot and schedules the assigned owner', async () => {
    const main = (await request<Bot[]>('/bots')).data.find((bot) => bot.id === 'scout')!;
    const owner = { ...scoutBot('default', 'ivy'), name: 'Ivy', isMain: false, createdBy: main.id };
    new BotRepository(api.store).create(owner);
    createOwnerId = owner.id;
    const pursuit = await createWithAI();
    expect(pursuit.ownerBotId).toBe(owner.id);
    expect(api.pursuits.forBot(owner).map((item) => item.id)).toContain(pursuit.id);
    const entry = api.pursuits.addEntryOwned(main, pursuit.id, {
      type: 'note',
      title: 'Setup',
      content: 'Created by main for Ivy.',
    });
    expect(api.pursuits.getEntryOwned(owner, pursuit.id, entry.id).authorBotId).toBe(main.id);
    mode = 'waiting';
    await request(`/pursuits/${pursuit.id}/run`, 'POST');
    const result = await settled(pursuit.id);
    expect(result.runs[0]).toMatchObject({
      status: 'complete',
      snapshot: { ownerBotId: owner.id },
    });
    const messages = (
      await request<ChatMessage[]>(`/conversations/${result.runs[0].conversationId}/messages`)
    ).data;
    expect(messages.find((message) => message.role === 'assistant')).toMatchObject({
      botId: owner.id,
      status: 'complete',
    });
    expect(api.pursuits.require(pursuit.id).ownerBotId).toBe(owner.id);
  });
  it('restricts assigning pursuit owners to saved main roles and the current workspace, on create only', async () => {
    const main = (await request<Bot[]>('/bots')).data.find((bot) => bot.id === 'scout')!;
    const peer = { ...scoutBot('default', 'peer'), isMain: false, createdBy: main.id };
    const bots = new BotRepository(api.store);
    bots.create(peer);
    new WorkspaceRepository(api.store).create({
      id: 'elsewhere',
      name: 'Other',
      folder: null,
      createdAt: new Date().toISOString(),
    });
    const foreign = scoutBot('elsewhere', 'foreign');
    bots.create(foreign);
    for (const caller of [peer, { ...peer, isMain: true }]) {
      expect(
        await workpadTool({ action: 'create', ...input, ownerBotId: main.id }, undefined, caller),
      ).toMatchObject({ ok: false, error: expect.stringContaining('Only the workspace main bot') });
    }
    for (const ownerBotId of [foreign.id, 'missing'])
      expect(await workpadTool({ action: 'create', ...input, ownerBotId })).toMatchObject({
        ok: false,
      });
    expect(api.pursuits.list(main.workspaceId)).toEqual([]);
    const pursuit = api.pursuits.create(
      { ...main, isMain: false },
      { ...input, ownerBotId: peer.id },
    );
    expect(
      await workpadTool({ action: 'update', pursuitId: pursuit.id, ...input, ownerBotId: main.id }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('cannot be transferred') });
    expect(api.pursuits.require(pursuit.id).ownerBotId).toBe(peer.id);
    expect(
      await workpadTool({ action: 'create', ...input, ownerBotId: peer.id }, 'scheduled-run'),
    ).toMatchObject({ ok: false, error: expect.stringContaining('Scheduled runs cannot create') });
    expect(api.pursuits.create(peer, { ...input, ownerBotId: peer.id }).ownerBotId).toBe(peer.id);
  });
  it('lets the workspace main bot list and manage a sub-bot pursuit and its Workpad without taking ownership', async () => {
    const main = (await request<Bot[]>('/bots')).data.find((bot) => bot.id === 'scout')!;
    const owner = { ...scoutBot('default', 'pursuit-owner'), isMain: false, createdBy: main.id };
    new BotRepository(api.store).create(owner);
    const pursuit = api.pursuits.create(owner, input);
    expect(await workpadTool({ action: 'list' })).toMatchObject({
      ok: true,
      result: [{ id: pursuit.id, ownerBotId: owner.id }],
    });
    expect(api.pursuits.forBot(owner).map((item) => item.id)).toEqual([pursuit.id]);
    expect(
      await workpadTool({
        action: 'update',
        pursuitId: pursuit.id,
        ...input,
        name: 'Main reviewed',
      }),
    ).toMatchObject({
      ok: true,
      result: { name: 'Main reviewed', ownerBotId: owner.id },
    });
    const entry = api.pursuits.addEntryOwned(main, pursuit.id, {
      type: 'note',
      title: 'Main review',
      content: 'Reviewed the next step.',
    });
    expect(await workpadTool({ action: 'list_entries', pursuitId: pursuit.id })).toMatchObject({
      ok: true,
      result: { entries: [{ id: entry.id }] },
    });
    expect(
      await workpadTool({ action: 'get_entry', pursuitId: pursuit.id, entryId: entry.id }),
    ).toMatchObject({
      ok: true,
      result: { id: entry.id, authorBotId: main.id },
    });
    expect(
      await workpadTool({
        action: 'update_entry',
        pursuitId: pursuit.id,
        entryId: entry.id,
        expectedRevision: entry.revision,
        patch: { content: 'Updated by main.' },
      }),
    ).toMatchObject({ ok: true, result: { content: 'Updated by main.' } });
    for (const action of ['pause', 'resume', 'complete'] as const)
      expect(await workpadTool({ action, pursuitId: pursuit.id })).toMatchObject({
        ok: true,
        result: { ownerBotId: owner.id },
      });
    expect(await workpadTool({ action: 'delete', pursuitId: pursuit.id })).toMatchObject({
      ok: true,
    });
    expect(() => api.pursuits.require(pursuit.id)).toThrow('Pursuit not found');
  });

  it('keeps main-bot pursuit management inside its workspace and checks the saved bot role', async () => {
    const main = (await request<Bot[]>('/bots')).data.find((bot) => bot.id === 'scout')!;
    const owner = { ...scoutBot('default', 'pursuit-owner'), isMain: false, createdBy: main.id };
    const peer = { ...owner, id: 'pursuit-peer' };
    const bots = new BotRepository(api.store);
    bots.create(owner);
    bots.create(peer);
    const pursuit = api.pursuits.create(owner, input);
    const own = api.pursuits.create(main, { ...input, name: 'Main pursuit' });
    expect(api.pursuits.forBot(main).map((item) => item.id)).toEqual(
      expect.arrayContaining([pursuit.id, own.id]),
    );
    expect(api.pursuits.forBot({ ...peer, isMain: true })).toEqual([]);
    for (const caller of [peer, { ...peer, isMain: true }]) {
      expect(() => api.pursuits.controlOwned(caller, pursuit.id, 'paused')).toThrow(
        'workspace main bot',
      );
      expect(() => api.pursuits.removeOwned(caller, pursuit.id)).toThrow('workspace main bot');
      expect(() => api.pursuits.listEntriesOwned(caller, pursuit.id, {})).toThrow(
        'workspace main bot',
      );
    }
    new WorkspaceRepository(api.store).create({
      id: 'foreign-pursuits',
      name: 'Foreign',
      folder: null,
      createdAt: new Date().toISOString(),
    });
    const foreignMain = scoutBot('foreign-pursuits', 'foreign-main');
    bots.create(foreignMain);
    const foreign = api.pursuits.create(foreignMain, input);
    expect(api.pursuits.forBot(main).map((item) => item.id)).not.toContain(foreign.id);
    for (const [caller, target] of [
      [main, foreign],
      [foreignMain, pursuit],
    ] as const) {
      expect(() => api.pursuits.updateOwned(caller, target.id, input)).toThrow(
        'workspace main bot',
      );
      expect(() => api.pursuits.controlOwned(caller, target.id, 'paused')).toThrow(
        'workspace main bot',
      );
      expect(() => api.pursuits.removeOwned(caller, target.id)).toThrow('workspace main bot');
      expect(() => api.pursuits.listEntriesOwned(caller, target.id, {})).toThrow(
        'workspace main bot',
      );
    }
    expect(
      api.pursuits.controlOwned({ ...main, isMain: false }, pursuit.id, 'paused').ownerBotId,
    ).toBe(owner.id);
  });
  it('retrieves provenance runs older than the recent run list and scopes them to their pursuit', async () => {
    const p = await createWithAI(),
      bot = (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!,
      repository = new PursuitRepository(api.store);
    const report = pursuitReportSchema.parse({
      status: 'waiting',
      summary: 'Work saved.',
      nextRunAt: nextWake,
      nextRunReason: wakeReason,
      nextRunInstructions: wakeInstructions,
    });
    const first = repository.claim(p.id, 'manual', Date.now())!;
    const entry = api.pursuits.addEntryOwned(
      bot,
      p.id,
      { type: 'decision', title: 'Initial decision', content: 'Preserve this context.' },
      first.conversationId,
    );
    repository.finish(first.id, 'complete', report.summary, null, 'waiting', Date.now(), report);
    for (let i = 0; i < 100; i++) {
      const run = repository.claim(p.id, 'manual', Date.now())!;
      repository.finish(run.id, 'complete', report.summary, null, 'waiting', Date.now(), report);
    }
    expect(repository.runs(p.id)).toHaveLength(100);
    expect(repository.runs(p.id).some((run) => run.id === first.id)).toBe(false);
    expect(
      (await request<PursuitRun>(`/pursuits/${p.id}/run?runId=${entry.originRunId}`)).data.id,
    ).toBe(first.id);
    const other = api.pursuits.create(bot, { ...input, name: 'Other pursuit' });
    expect((await request(`/pursuits/${other.id}/run?runId=${first.id}`)).response.status).toBe(
      404,
    );
  });
  it('bounds the automatic digest, prioritizes blockers, and includes it in fresh run context', async () => {
    const p = await createWithAI(),
      bot = (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!,
      repository = new PursuitRepository(api.store);
    for (let i = 0; i < 35; i++)
      api.pursuits.addEntryOwned(bot, p.id, {
        type: 'note',
        title: `Finding ${i}`,
        content: 'Evidence. '.repeat(600),
      });
    for (let i = 0; i < 24; i++)
      api.pursuits.addEntryOwned(bot, p.id, {
        type: 'blocker',
        title: `Obstacle ${i}`,
        content: 'Resolve before final delivery.',
      });
    const decision = api.pursuits.addEntryOwned(bot, p.id, {
      type: 'decision',
      title: 'Use CSV',
      content: 'CSV matches the receiving system.',
      links: [
        { kind: 'url', target: 'https://example.com/' + 'a'.repeat(600), label: 'Long source' },
        { kind: 'url', target: 'https://example.com/evidence', label: 'Evidence' },
      ],
    });
    const completed = api.pursuits.addEntryOwned(bot, p.id, {
      type: 'work_item',
      title: 'Export rows',
      content: 'All source rows exported.',
      status: 'done',
    });
    const blocker = api.pursuits.addEntryOwned(bot, p.id, {
      type: 'blocker',
      title: 'Export approval',
      content: 'Need approval to publish the completed export.',
    });
    const archived = api.pursuits.addEntryOwned(bot, p.id, {
      type: 'note',
      title: 'Stale finding',
      content: 'Superseded.',
      status: 'archived',
    });
    const digest = repository.workpad.digest(p.id);
    expect(JSON.stringify(digest).length).toBeLessThan(11000);
    expect(digest.entries.length).toBeLessThanOrEqual(16);
    expect(digest.entries[0]).toMatchObject({ id: blocker.id });
    expect(digest.entries.some((entry) => 'id' in entry && entry.id === decision.id)).toBe(true);
    expect(digest.entries.some((entry) => 'id' in entry && entry.id === completed.id)).toBe(true);
    expect(digest.entries.find((entry) => 'id' in entry && entry.id === decision.id)).toMatchObject(
      {
        linksTruncated: true,
        links: [{ kind: 'url', target: 'https://example.com/evidence', label: 'Evidence' }],
      },
    );
    expect(digest.entries.some((entry) => 'id' in entry && entry.id === archived.id)).toBe(false);
    expect(digest.omittedCount).toBeGreaterThan(0);
    mode = 'waiting';
    await request(`/pursuits/${p.id}/run`, 'POST');
    const result = await settled(p.id);
    expect(result.pursuit.status).toBe('waiting');
    expect(
      calls
        .at(-1)!
        .messages.some(
          (message) => message.role === 'user' && String(message.content).includes(blocker.id),
        ),
    ).toBe(true);
    expect(
      calls
        .at(-1)!
        .messages.some(
          (message) =>
            message.role === 'system' &&
            String(message.content).includes('Entry creation is optional'),
        ),
    ).toBe(true);
  });
  it('publishes an object tool schema while validating required fields for each action', () => {
    const schema = z.toJSONSchema(pursuitDefinition.inputSchema);
    expect(schema.type).toBe('object');
    expect(schema.anyOf).toBeUndefined();
    expect(pursuitActionSchema.safeParse({ action: 'create' }).success).toBe(false);
    expect(pursuitActionSchema.safeParse({ action: 'update', ...input }).success).toBe(false);
    for (const action of ['pause', 'resume', 'complete', 'delete']) {
      expect(pursuitActionSchema.safeParse({ action }).success).toBe(false);
    }
    expect(pursuitActionSchema.parse({ action: 'list' })).toEqual({ action: 'list' });
    const required = {
      name: input.name,
      objective: input.objective,
      successCriteria: input.successCriteria,
    };
    expect(pursuitActionSchema.parse({ action: 'create', ...required })).toMatchObject({
      firstRunAt: null,
      deadline: null,
    });
  });
  it('deletes an owned pursuit through the AI tool and rejects another owner', async () => {
    const bot = (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!;
    const pursuit = api.pursuits.create(bot, input);
    const other = { ...bot, id: 'another-bot' };
    expect(
      await workpadTool({ action: 'delete', pursuitId: pursuit.id }, undefined, other),
    ).toMatchObject({ ok: false });
    expect(api.pursuits.require(pursuit.id)).toBeDefined();
    expect(await workpadTool({ action: 'delete', pursuitId: pursuit.id })).toMatchObject({
      ok: true,
      result: { deleted: true, id: pursuit.id },
    });
    expect(() => api.pursuits.require(pursuit.id)).toThrow('Pursuit not found');
  });
  it('deletes all run chats and Workpad entries through HTTP, including history beyond the page limit', async () => {
    const bot = (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!;
    const pursuit = api.pursuits.create(bot, input);
    const repository = new PursuitRepository(api.store);
    const conversations: string[] = [];
    for (let index = 0; index < 101; index++) {
      const run = repository.claim(pursuit.id, 'manual', Date.now())!;
      conversations.push(run.conversationId);
      if (!index)
        api.pursuits.addEntryOwned(
          bot,
          pursuit.id,
          {
            type: 'note',
            title: 'Run note',
            content: 'Saved context.',
          },
          run.conversationId,
        );
      repository.finish(run.id, 'complete', 'Done', null, 'completed', Date.now());
      if (index < 100) repository.setStatus(pursuit.id, 'active', 'Next run', Date.now());
    }
    expect((await request(`/pursuits/${pursuit.id}`, 'DELETE')).data).toEqual({
      deleted: true,
      id: pursuit.id,
    });
    expect((await request(`/pursuits/${pursuit.id}`)).response.status).toBe(404);
    expect(api.store.all('SELECT id FROM pursuit_runs WHERE pursuit_id=?', pursuit.id)).toEqual([]);
    expect(
      api.store.all('SELECT id FROM pursuit_workpad_entries WHERE pursuit_id=?', pursuit.id),
    ).toEqual([]);
    for (const id of conversations)
      expect(api.store.get('SELECT id FROM conversations WHERE id=?', id)).toBeUndefined();
    expect(api.store.all('PRAGMA foreign_key_check')).toEqual([]);
    api.pursuits.tick();
    expect(api.pursuits.list(bot.workspaceId)).toEqual([]);
  });
  it('rejects deletion during a run and permits it after the run stops', async () => {
    const bot = (await request<Bot[]>('/bots')).data.find((item) => item.id === 'scout')!;
    const pursuit = api.pursuits.create(bot, input);
    const repository = new PursuitRepository(api.store);
    const run = repository.claim(pursuit.id, 'manual', Date.now())!;
    expect((await request(`/pursuits/${pursuit.id}`, 'DELETE')).response.status).toBe(409);
    expect(
      await workpadTool({ action: 'delete', pursuitId: pursuit.id }, run.conversationId),
    ).toMatchObject({ ok: false });
    expect(api.pursuits.detail(pursuit.id).runs).toHaveLength(1);
    repository.finish(run.id, 'stopped', 'Stopped', null, 'waiting_for_you', Date.now());
    expect((await request(`/pursuits/${pursuit.id}`, 'DELETE')).response.status).toBe(200);
  });
  it('creates only through an AI tool, binds ownership, and blocks another bot from managing it', async () => {
    const p = await createWithAI();
    expect(String(calls[0].messages.at(-1)?.content)).toContain('No current pursuits');
    expect(calls.at(-1)!.messages[0]).toEqual(calls[0].messages[0]);
    const updatedContext = String(calls.at(-1)!.messages.at(-1)?.content);
    expect(
      JSON.parse(
        updatedContext.split('Current pursuits (names only; context data):\n')[1].split('\n')[0],
      ),
    ).toEqual([p.name]);
    expect(p).toMatchObject({
      ownerBotId: 'scout',
      status: 'active',
      objective: input.objective,
      successCriteria: input.successCriteria,
    });
    expect((await request('/pursuits', 'POST', input)).response.status).toBe(405);
    const tools = (await request<ToolInfo[]>('/tools')).data;
    expect(tools.find((tool) => tool.id === 'manage_pursuit')).toMatchObject({
      available: true,
      counts: { create: 1 },
    });
    const other = (
      await request<Bot>('/bots', 'POST', {
        name: 'Other',
        role: 'Assistant',
        instructions: 'Help.',
        providerId: null,
        model: null,
        supportsImages: null,
        avatar: 'atlas',
      })
    ).data;
    expect(() => api.pursuits.controlOwned(other, p.id, 'paused')).toThrow(
      'Only the pursuit owner',
    );
    expect((await request<Pursuit[]>('/pursuits?workspaceId=missing')).response.status).toBe(404);
    expect(api.store.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('claims one overdue schedule, uses isolated conversation context, and continues at the next future wake', async () => {
    const p = await createWithAI();
    mode = 'waiting';
    api.store.run(
      'UPDATE pursuits SET next_run_at=? WHERE id=?',
      new Date(Date.now() - 5 * 60000).toISOString(),
      p.id,
    );
    api.pursuits.tick();
    api.pursuits.tick();
    const result = await settled(p.id);
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]).toMatchObject({ status: 'complete', trigger: 'schedule' });
    expect(result.pursuit.status).toBe('waiting');
    expect(result.pursuit).toMatchObject({
      nextRunAt: nextWake,
      nextRunReason: wakeReason,
      nextRunInstructions: wakeInstructions,
    });
    const conversation = api.store.get(
      'SELECT * FROM conversations WHERE id=?',
      result.runs[0].conversationId,
    );
    expect(conversation?.kind).toBe('pursuit_run');
    const messages = (
      await request<ChatMessage[]>(`/conversations/${result.runs[0].conversationId}/messages`)
    ).data;
    expect(messages[0].content).toContain('Run this pursuit');
    expect(messages[0].content).toContain(input.successCriteria);
    expect(messages[1].content).toContain('Reviewed the notes');
    expect(messages[1].status).toBe('complete');
    expect(
      calls.at(-1)?.messages.some((m) => String(m.content).includes('Create a scheduled pursuit')),
    ).toBe(false);
    expect((await request<ChatMessage[]>('/bots/scout/messages')).data).toHaveLength(2);
    const saved = await request<ChatMessage>(
      `/conversations/${result.runs[0].conversationId}/saved`,
      'PUT',
      { messageId: messages[1].id, saved: true },
    );
    expect(saved.data.saved).toBe(true);
  });
  it.each(['completed', 'blocked', 'waiting_for_you'] as const)(
    'honors a %s report and disables future wakes',
    async (status) => {
      const p = await createWithAI();
      mode = status;
      await request(`/pursuits/${p.id}/run`, 'POST');
      const result = await settled(p.id);
      expect(result.pursuit.status).toBe(status);
      expect(result.pursuit.nextRunAt).toBeNull();
      api.pursuits.tick();
      expect(api.pursuits.detail(p.id).runs).toHaveLength(1);
    },
  );
  it('keeps pause authoritative during a run and never starts a duplicate manual run', async () => {
    const p = await createWithAI();
    mode = 'slow';
    const run = (await request<PursuitRun>(`/pursuits/${p.id}/run`, 'POST')).data;
    expect((await request(`/pursuits/${p.id}/run`, 'POST')).response.status).toBe(409);
    await request(`/pursuits/${p.id}/status`, 'PUT', { status: 'paused' });
    const result = await settled(p.id);
    expect(result.pursuit.status).toBe('paused');
    expect(result.pursuit.nextRunAt).toBeNull();
    expect(result.runs[0].id).toBe(run.id);
    expect(result.runs[0].status).toBe('stopped');
    api.pursuits.tick();
    expect(api.pursuits.detail(p.id).runs).toHaveLength(1);
    await request(`/pursuits/${p.id}/status`, 'PUT', { status: 'active' });
    expect(api.pursuits.require(p.id).nextRunAt).not.toBeNull();
  });
  it('requires review when the bot omits a report instead of silently completing or looping', async () => {
    const p = await createWithAI();
    mode = 'no-report';
    await request(`/pursuits/${p.id}/run`, 'POST');
    const result = await settled(p.id);
    expect(result.runs[0].error).toContain('without reporting');
    expect(result.runs[0].status).toBe('failed');
    const runCalls = calls.filter((call) =>
      call.messages.some((m) => String(m.content).includes('Run this pursuit')),
    );
    expect(runCalls).toHaveLength(3);
    expect(
      runCalls.at(-1)?.messages.filter((m) => m.role === 'user' && !isBotRuntimeContext(m.content)),
    ).toHaveLength(1);
    expect(result.pursuit.status).toBe('waiting_for_you');
    expect(result.pursuit.nextRunAt).toBeNull();
  });
  it('recovers an interrupted run without replaying writes, preserves run snapshots and enforces deadline expiry', async () => {
    const p = await createWithAI();
    const repository = new PursuitRepository(api.store);
    const run = repository.claim(p.id, 'manual', Date.now())!;
    await api.shutdown();
    await close(api.server);
    api = await startApiServer(0, { dataDir: dir });
    const result = (await request<PursuitDetail>(`/pursuits/${p.id}`)).data;
    expect(result.runs[0]).toMatchObject({ id: run.id, status: 'interrupted' });
    expect(result.runs[0].snapshot.objective).toBe(input.objective);
    expect(result.pursuit.status).toBe('waiting_for_you');
    await request(`/pursuits/${p.id}/status`, 'PUT', { status: 'active' });
    api.store.run(
      'UPDATE pursuits SET deadline=? WHERE id=?',
      new Date(Date.now() - 1000).toISOString(),
      p.id,
    );
    api.pursuits.tick();
    expect(api.pursuits.require(p.id).status).toBe('blocked');
    expect(api.pursuits.detail(p.id).runs).toHaveLength(1);
  });
  it('repairs a missing report in the same run without creating a user message', async () => {
    const p = await createWithAI();
    mode = 'reminder';
    await request(`/pursuits/${p.id}/run`, 'POST');
    const result = await settled(p.id);
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].status).toBe('complete');
    expect(result.pursuit.nextRunAt).toBe(nextWake);
    expect(
      api.store
        .all(
          'SELECT role FROM messages WHERE conversation_id=? ORDER BY sequence',
          result.runs[0].conversationId,
        )
        .map((m) => m.role),
    ).toEqual(['user', 'assistant']);
    expect(reportAttempts).toBe(1);
  });
  it.each([
    { nextRunAt: null },
    { nextRunReason: null },
    { nextRunInstructions: null },
    { nextRunAt: '2020-01-01T00:00:00Z' },
    { nextRunInstructions: '   ' },
  ])('rejects an invalid continuation and lets the AI correct it: %j', async (invalid) => {
    const p = await createWithAI();
    mode = 'invalid-report';
    reportOverride = invalid;
    await request(`/pursuits/${p.id}/run`, 'POST');
    const result = await settled(p.id);
    expect(reportAttempts).toBe(2);
    expect(result.runs[0].status).toBe('complete');
    expect(result.pursuit).toMatchObject({
      nextRunAt: nextWake,
      nextRunReason: wakeReason,
      nextRunInstructions: wakeInstructions,
    });
  });
  it('passes continuation instructions and recommends optional workspace memory on the next run', async () => {
    const p = await createWithAI();
    mode = 'waiting';
    await request(`/pursuits/${p.id}/run`, 'POST');
    await settled(p.id);
    mode = 'completed';
    api.store.run(
      'UPDATE pursuits SET next_run_at=? WHERE id=?',
      new Date(Date.now() - 1000).toISOString(),
      p.id,
    );
    api.pursuits.tick();
    const result = await settled(p.id);
    expect(result.runs).toHaveLength(2);
    const latest = calls.at(-1)!.messages;
    expect(
      latest.some(
        (m) =>
          m.role === 'user' &&
          String(m.content).includes(wakeInstructions) &&
          String(m.content).includes(wakeReason),
      ),
    ).toBe(true);
    expect(
      latest.some(
        (m) =>
          m.role === 'system' &&
          String(m.content).includes('scope workspace') &&
          String(m.content).includes('this is optional'),
      ),
    ).toBe(true);
  });
  it('normalizes the AI wake timestamp with a timezone offset', async () => {
    const p = await createWithAI();
    mode = 'waiting';
    nextWake = new Date(Date.now() + 3600000).toISOString().replace('Z', '+00:00');
    await request(`/pursuits/${p.id}/run`, 'POST');
    const result = await settled(p.id);
    expect(result.pursuit.nextRunAt).toBe(new Date(nextWake).toISOString());
  });
  it('requires wakes before the deadline and explicit null scheduling on terminal outcomes', () => {
    const now = Date.now();
    const report = pursuitReportSchema.parse({
      status: 'waiting',
      summary: 'Work saved.',
      nextRunAt: nextWake,
      nextRunReason: wakeReason,
      nextRunInstructions: wakeInstructions,
    });
    expect(pursuitReportProblem(report, now, new Date(now + 60000).toISOString())).toContain(
      'before the pursuit deadline',
    );
    expect(pursuitReportProblem({ ...report, status: 'completed' }, now, null)).toContain(
      'Set nextRunAt',
    );
    expect(
      pursuitReportProblem(
        pursuitReportSchema.parse({ status: 'completed', summary: 'Verified.' }),
        now,
        null,
      ),
    ).toBeUndefined();
  });
  it('schedules an immediate first run without an interval or firstRunAt', () => {
    const repository = new PursuitRepository(api.store);
    const now = Date.now();
    const pursuit = repository.create('default', 'scout', { ...input, firstRunAt: null }, now);
    expect(pursuit.nextRunAt).toBe(new Date(now).toISOString());
    expect(pursuit.nextRunInstructions).toBe(input.objective);
    expect(pursuit).not.toHaveProperty('intervalMinutes');
    const run = repository.claim(pursuit.id, 'schedule', now)!;
    expect(repository.find(pursuit.id)!.nextRunAt).toBeNull();
    repository.finish(run.id, 'complete', 'Verified.', null, 'completed', now);
  });
  it('preserves the live schedule and instructions when an update omits or nulls firstRunAt', () => {
    const repository = new PursuitRepository(api.store);
    const now = Date.now();
    const pursuit = repository.create('default', 'scout', input, now);
    // A prose-only update with the schema default null must neither move nor fire the wake.
    const edited = repository.update(pursuit.id, {
      ...input,
      objective: 'Revised objective with different prose.',
      firstRunAt: null,
    });
    expect(edited).toMatchObject({
      objective: 'Revised objective with different prose.',
      nextRunAt: pursuit.nextRunAt,
      nextRunReason: 'First pursuit run',
      nextRunInstructions: input.objective,
    });
    expect(repository.due(now)).not.toContain(pursuit.id);
    // Only an explicit future firstRunAt reschedules, and instructions stay run-owned.
    const later = new Date(now + 172800000).toISOString();
    const rescheduled = repository.update(pursuit.id, {
      ...input,
      objective: 'Third revision.',
      firstRunAt: later,
    });
    expect(rescheduled).toMatchObject({
      nextRunAt: later,
      nextRunReason: 'Schedule updated',
      nextRunInstructions: input.objective,
    });
    expect(repository.due(now)).not.toContain(pursuit.id);
    repository.remove(pursuit.id);
  });
  it('preserves existing schedules and legacy interval data during the upgrade', () => {
    const legacy = new DatabaseSync(':memory:');
    try {
      legacy.exec(`CREATE TABLE pursuits(id TEXT PRIMARY KEY, objective TEXT NOT NULL, interval_minutes INTEGER NOT NULL, next_run_at TEXT, next_run_reason TEXT NOT NULL);
        INSERT INTO pursuits VALUES('legacy','Validate the export',90,'2026-11-01T09:00:00.000Z','Scheduled wake-up');`);
      legacy.exec(
        migrations.find((sql) =>
          sql.includes('ALTER TABLE pursuits ADD COLUMN next_run_instructions'),
        )!,
      );
      expect(legacy.prepare('SELECT * FROM pursuits').get()).toMatchObject({
        id: 'legacy',
        interval_minutes: 90,
        next_run_at: '2026-11-01T09:00:00.000Z',
        next_run_reason: 'Scheduled wake-up',
        next_run_instructions: 'Validate the export',
      });
    } finally {
      legacy.close();
    }
  });
  it('does not schedule a reported continuation if the response subsequently fails', async () => {
    const p = await createWithAI();
    mode = 'report-fail';
    await request(`/pursuits/${p.id}/run`, 'POST');
    const result = await settled(p.id);
    expect(reportAttempts).toBe(1);
    expect(result.runs[0].status).toBe('failed');
    expect(result.pursuit.status).toBe('waiting_for_you');
    expect(result.pursuit.nextRunAt).toBeNull();
  });
  it.each(['waiting', 'completed', 'blocked', 'waiting_for_you'] as const)(
    'automatically reports %s in ask-for-approval mode',
    async (outcome) => {
      const pursuit = await createWithAI();
      await request('/approvals', 'PUT', { mode: 'ask-for-approval' });
      mode = outcome;
      api.pursuits.runNow(pursuit.id);
      const detail = await settled(pursuit.id);
      expect(detail.runs[0]).toMatchObject({ status: 'complete', error: null });
      expect(detail.pursuit.status).toBe(outcome);
      expect(detail.pursuit.nextRunAt).toBe(outcome === 'waiting' ? nextWake : null);
      expect((await request<ApprovalState>('/approvals')).data.pending).toEqual([]);
    },
  );
  it('still validates automatic reports and lets the bot repair invalid scheduling', async () => {
    const pursuit = await createWithAI();
    await request('/approvals', 'PUT', { mode: 'ask-for-approval' });
    mode = 'invalid-report';
    reportOverride = { nextRunAt: null };
    api.pursuits.runNow(pursuit.id);
    const detail = await settled(pursuit.id);
    expect(reportAttempts).toBe(2);
    expect(detail.pursuit).toMatchObject({ status: 'waiting', nextRunAt: nextWake });
    expect((await request<ApprovalState>('/approvals')).data.pending).toEqual([]);
  });
  it('restores the exact run and Workpad approval after shutdown, then reports automatically', async () => {
    const pursuit = await createWithAI();
    await request('/approvals', 'PUT', { mode: 'ask-for-approval' });
    workpadPursuitId = pursuit.id;
    mode = 'workpad';
    const run = api.pursuits.runNow(pursuit.id);
    const pending = await vi.waitFor(async () => {
      const value = (await request<ApprovalState>('/approvals')).data.pending;
      expect(value).toHaveLength(1);
      return value[0];
    });
    expect(pending.conversationId).toBe(run.conversationId);
    expect(pending.toolName).toBe('manage_pursuit');
    expect(pending.input).toMatchObject({ action: 'add_entry' });
    await api.shutdown();
    expect(api.pursuits.detail(pursuit.id).runs[0].status).toBe('running');
    await close(api.server);
    api = await startApiServer(0, { dataDir: dir });
    expect((await request<ApprovalState>('/approvals')).data.pending).toEqual([pending]);
    expect(
      (await request<ChatMessage[]>(`/conversations/${run.conversationId}/messages`)).data[1]
        .status,
    ).toBe('streaming');
    await vi.waitFor(async () =>
      expect(
        (await request(`/approvals/${pending.id}`, 'POST', { approved: true })).response.status,
      ).toBe(200),
    );
    const detail = await settled(pursuit.id);
    expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]).toMatchObject({
      id: run.id,
      conversationId: run.conversationId,
      status: 'complete',
      error: null,
    });
    expect(detail.pursuit.status).toBe('waiting');
    expect(reportAttempts).toBe(1);
    expect((await request<ApprovalState>('/approvals')).data.pending).toEqual([]);
  });

  it('preserves the AI-selected continuation across a restart', async () => {
    const p = await createWithAI();
    mode = 'waiting';
    await request(`/pursuits/${p.id}/run`, 'POST');
    await settled(p.id);
    await api.shutdown();
    await close(api.server);
    api = await startApiServer(0, { dataDir: dir });
    expect(api.pursuits.require(p.id)).toMatchObject({
      status: 'waiting',
      nextRunAt: nextWake,
      nextRunReason: wakeReason,
      nextRunInstructions: wakeInstructions,
    });
    api.pursuits.tick();
    expect(api.pursuits.detail(p.id).runs).toHaveLength(1);
  });
  it('shows only this bot’s unfinished pursuits in normal chats, including paused and blocked work', async () => {
    const scout = (await request<Bot[]>('/bots')).data.find((bot) => bot.id === 'scout')!;
    const mine = api.pursuits.create(scout, { ...input, name: 'My paused pursuit' });
    api.pursuits.control(mine.id, 'paused');
    const blocked = api.pursuits.create(scout, { ...input, name: 'My blocked pursuit' });
    new PursuitRepository(api.store).setStatus(blocked.id, 'blocked', 'Needs access', Date.now());
    const done = api.pursuits.create(scout, { ...input, name: 'My completed pursuit' });
    api.pursuits.control(done.id, 'completed');
    const other = (
      await request<Bot>('/bots', 'POST', {
        name: 'Other',
        role: 'Assistant',
        instructions: 'Help.',
        providerId: null,
        model: null,
        supportsImages: null,
        avatar: 'atlas',
      })
    ).data;
    api.pursuits.create(other, { ...input, name: 'Other bot pursuit' });
    mode = 'no-report';
    const chat = async () => {
      const response = await fetch(api.url + '/bots/scout/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: randomUUID(),
          text: 'What am I pursuing?',
          attachmentIds: [],
        }),
      });
      expect(response.status).toBe(200);
      await response.text();
      return String(calls.at(-1)!.messages.at(-1)?.content);
    };
    const runtime = await chat();
    const current = JSON.parse(
      runtime.split('Current pursuits (names only; context data):\n')[1].split('\n')[0],
    );
    expect(current).toHaveLength(2);
    expect(current).toEqual(expect.arrayContaining([mine.name, blocked.name]));
    api.pursuits.control(mine.id, 'completed');
    api.pursuits.control(blocked.id, 'completed');
    expect(await chat()).toContain('No current pursuits');
  });
});
