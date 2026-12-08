import { afterEach, expect, it, vi } from 'vitest';
import { generateText, streamText, tool, wrapLanguageModel } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';
import { AIConcurrency } from './aiConcurrency';
import { MemoryRecoveryExhaustedError } from './memoryRecovery';
import type { ModelSerializationSettings } from '../../shared/limits';

afterEach(() => vi.useRealTimers());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const signal = () => new AbortController().signal;

it('lets one selected model use every global slot and queues additional requests only on the global limit', async () => {
  const pool = new AIConcurrency(
    () => 3,
    undefined,
    () => ({
      enabled: true,
      models: [{ providerId: 'local', modelId: 'qwen' }],
    }),
  );
  const gates = Array.from({ length: 5 }, deferred);
  const order: number[] = [];
  const jobs = gates.map((gate, i) =>
    pool.run(
      { kind: 'chat', providerId: 'local', modelId: 'qwen', workspaceId: String(i) },
      signal(),
      async () => {
        order.push(i);
        await gate.promise;
      },
    ),
  );
  await vi.waitFor(() => expect(order).toEqual([0, 1, 2]));
  expect(pool.snapshot().running).toHaveLength(3);
  expect(pool.snapshot().queued).toHaveLength(2);
  expect(pool.snapshot().queued.every((item) => item.queueReason === undefined)).toBe(true);
  gates[0].resolve();
  await vi.waitFor(() => expect(order).toEqual([0, 1, 2, 3]));
  gates.forEach((gate) => gate.resolve());
  await Promise.all(jobs);
});

it('recognizes the same model through compatible endpoint aliases while separating other endpoints', async () => {
  const pool = new AIConcurrency(
    () => 4,
    undefined,
    () => ({
      enabled: true,
      models: ['local', 'alias', 'other'].map((providerId) => ({ providerId, modelId: 'qwen' })),
    }),
  );
  const local = pool.provider({
    id: 'local',
    name: 'Local',
    kind: 'compatible',
    baseUrl: 'http://localhost:8000/v1',
  });
  const alias = pool.provider({
    id: 'alias',
    name: 'Alias',
    kind: 'compatible',
    baseUrl: 'http://127.0.0.1:8000/v1/',
  });
  const other = pool.provider({
    id: 'other',
    name: 'Other',
    kind: 'compatible',
    baseUrl: 'http://127.0.0.1:9000/v1',
  });
  const a = deferred(),
    b = deferred();
  const first = pool.run({ kind: 'chat', ...local, modelId: 'qwen' }, signal(), () => a.promise);
  const second = pool.run(
    { kind: 'pursuit', ...alias, modelId: 'qwen' },
    signal(),
    () => b.promise,
  );
  const waiting = pool.run(
    { kind: 'compaction', ...other, modelId: 'qwen' },
    signal(),
    async () => 'other',
  );
  expect(pool.snapshot().running).toHaveLength(2);
  expect(pool.snapshot().queued).toMatchObject([
    { providerId: 'other', queueReason: 'selected-model' },
  ]);
  a.resolve();
  await first;
  expect(pool.snapshot().queued).toHaveLength(1);
  b.resolve();
  await second;
  expect(await waiting).toBe('other');
});

it('serializes selected models across workspaces and kinds while unrestricted local and cloud work bypasses them', async () => {
  const pool = new AIConcurrency(
    () => 4,
    undefined,
    () => ({
      enabled: true,
      models: [
        { providerId: 'local', modelId: 'qwen' },
        { providerId: 'second-local', modelId: 'deepseek' },
      ],
    }),
  );
  const gates = Array.from({ length: 6 }, deferred);
  const order: number[] = [];
  const contexts = [
    { kind: 'chat', providerId: 'local', modelId: 'qwen', workspaceId: 'one' },
    { kind: 'compaction', providerId: 'second-local', modelId: 'deepseek', workspaceId: 'two' },
    { kind: 'memory', providerId: 'local', modelId: 'qwen', workspaceId: 'three' },
    { kind: 'chat', providerId: 'local', modelId: 'small' },
    { kind: 'connection', providerId: 'cloud', modelId: 'qwen' },
    { kind: 'pursuit', providerId: 'cloud', modelId: 'other' },
  ] as const;
  const jobs = contexts.map((context, i) =>
    pool.run(context, signal(), async () => {
      order.push(i);
      await gates[i].promise;
    }),
  );
  await vi.waitFor(() => expect(order).toEqual([0, 2, 3, 4]));
  expect(pool.snapshot().running).toHaveLength(4);
  expect(pool.snapshot().queued).toMatchObject([
    { modelId: 'deepseek', queueReason: 'selected-model' },
    { modelId: 'other' },
  ]);
  gates[0].resolve();
  await vi.waitFor(() => expect(order).toEqual([0, 2, 3, 4, 5]));
  expect(pool.snapshot().queued).toMatchObject([
    { modelId: 'deepseek', queueReason: 'selected-model' },
  ]);
  gates[2].resolve();
  await vi.waitFor(() => expect(order).toEqual([0, 2, 3, 4, 5, 1]));
  gates.forEach((gate) => gate.resolve());
  await Promise.all(jobs);
  expect(pool.snapshot()).toMatchObject({ running: [], queued: [] });
});

it('applies model selection changes live without interrupting active requests and keeps the overall limit', async () => {
  let settings: ModelSerializationSettings = {
    enabled: false,
    models: [
      { providerId: 'local', modelId: 'qwen' },
      { providerId: 'local', modelId: 'deepseek' },
    ],
  };
  const pool = new AIConcurrency(
    () => 3,
    undefined,
    () => settings,
  );
  const gates = Array.from({ length: 5 }, deferred);
  const order: number[] = [];
  const start = (i: number) =>
    pool.run(
      { kind: 'chat', providerId: 'local', modelId: i === 0 || i > 2 ? 'qwen' : 'deepseek' },
      signal(),
      async () => {
        order.push(i);
        await gates[i].promise;
      },
    );
  const jobs = [start(0), start(1)];
  settings = { ...settings, enabled: true };
  pool.drain();
  jobs.push(start(2));
  await vi.waitFor(() => expect(order).toEqual([0, 1]));
  gates[0].resolve();
  await jobs[0];
  await vi.waitFor(() => expect(order).toEqual([0, 1, 2]));
  expect(pool.snapshot().running.map((item) => item.modelId)).toEqual(['deepseek', 'deepseek']);
  jobs.push(start(3));
  expect(pool.snapshot().queued).toMatchObject([
    { modelId: 'qwen', queueReason: 'selected-model' },
  ]);
  settings = { ...settings, models: [] };
  pool.drain();
  await vi.waitFor(() => expect(order).toEqual([0, 1, 2, 3]));
  settings = { enabled: false, models: [{ providerId: 'local', modelId: 'qwen' }] };
  pool.drain();
  jobs.push(start(4));
  await vi.waitFor(() => expect(order).toEqual([0, 1, 2, 3]));
  expect(pool.snapshot().running).toHaveLength(3);
  expect(pool.snapshot().queued[0].queueReason).toBeUndefined();
  gates.forEach((gate) => gate.resolve());
  await Promise.all(jobs);
});

it('removes canceled selected waiters, releases failed work and wakes queued models when switched off', async () => {
  let enabled = true;
  const pool = new AIConcurrency(
    () => 4,
    undefined,
    () => ({
      enabled,
      models: [
        { providerId: 'local', modelId: 'qwen' },
        { providerId: 'local', modelId: 'deepseek' },
      ],
    }),
  );
  const context = { kind: 'memory' as const, providerId: 'local', modelId: 'qwen' };
  const firstGate = deferred(),
    secondGate = deferred();
  const first = pool
    .run(context, signal(), async () => {
      await firstGate.promise;
      throw new Error('Failed');
    })
    .catch((error) => error);
  const controller = new AbortController();
  const canceled = pool
    .run({ ...context, modelId: 'deepseek' }, controller.signal, async () => {
      throw new Error('Must not start');
    })
    .catch((error) => error);
  const next = pool.run({ ...context, modelId: 'deepseek' }, signal(), () => secondGate.promise);
  controller.abort(new Error('Canceled'));
  expect(await canceled).toMatchObject({ message: 'Canceled' });
  expect(pool.snapshot().queued).toHaveLength(1);
  firstGate.resolve();
  expect(await first).toMatchObject({ message: 'Failed' });
  await vi.waitFor(() => expect(pool.snapshot().running).toHaveLength(1));
  const third = pool.run(context, signal(), async () => 'unblocked');
  expect(pool.snapshot().queued).toHaveLength(1);
  enabled = false;
  pool.drain();
  expect(await third).toBe('unblocked');
  secondGate.resolve();
  await next;
});

it('cools a shared provider, leaves saved limits intact, admits other providers and restores capacity gradually', async () => {
  vi.useFakeTimers();
  const pool = new AIConcurrency(() => 4);
  const provider = pool.provider({
    id: 'one',
    name: 'oMLX',
    kind: 'compatible',
    baseUrl: 'http://localhost:8000/v1',
  });
  const alias = pool.provider({
    id: 'alias',
    name: 'Same server',
    kind: 'compatible',
    baseUrl: 'http://127.0.0.1:8000/v1/',
  });
  const cloud = pool.provider({ id: 'cloud', name: 'Other provider' });
  let attempts = 0;
  const recovered = pool.run(
    { kind: 'chat', ...provider, messageId: 'failed' },
    signal(),
    async () => {
      if (++attempts === 1) throw { code: 'prefill_memory_exceeded' };
      return 'recovered';
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(pool.snapshot()).toMatchObject({
    limit: 4,
    running: [],
    queued: [
      {
        memoryRetry: { attempt: 1, maxAttempts: 3 },
        memoryPressure: { effectiveLimit: 2, configuredLimit: 4 },
      },
    ],
  });
  const gate = deferred();
  const queued = pool.run({ kind: 'chat', ...alias }, signal(), () => gate.promise);
  expect(await pool.run({ kind: 'chat', ...cloud }, signal(), async () => 'cloud')).toBe('cloud');
  await vi.advanceTimersByTimeAsync(59999);
  expect(attempts).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await recovered).toBe('recovered');
  expect(pool.snapshot().running).toHaveLength(1);
  const extra = deferred();
  const second = pool.run({ kind: 'chat', ...alias }, signal(), () => extra.promise);
  const third = pool.run({ kind: 'chat', ...provider }, signal(), () => extra.promise);
  expect(pool.snapshot().running).toHaveLength(2);
  expect(pool.snapshot().queued).toHaveLength(1);
  gate.resolve();
  await queued;
  await vi.advanceTimersByTimeAsync(0);
  expect(pool.snapshot().running).toHaveLength(2);
  extra.resolve();
  await Promise.all([second, third]);
  await vi.advanceTimersByTimeAsync(120000);
  for (let i = 0; i < 3; i++)
    await pool.run({ kind: 'chat', ...provider }, signal(), async () => {});
  expect(pool.snapshot().memoryPressure?.[0].effectiveLimit).toBe(3);
  for (let i = 0; i < 3; i++)
    await pool.run({ kind: 'chat', ...provider }, signal(), async () => {});
  expect(pool.snapshot().memoryPressure).toBeUndefined();
  expect(pool.snapshot().limit).toBe(4);
  pool.close();
});

it('bounds repeated memory failures to three delayed retries and cancels cooldowns on stop/shutdown', async () => {
  vi.useFakeTimers();
  const pool = new AIConcurrency(() => 4);
  const provider = pool.provider({ id: 'local', name: 'oMLX' });
  let attempts = 0;
  const result = pool
    .run({ kind: 'memory', ...provider }, signal(), async () => {
      attempts++;
      throw { code: 'prefill_memory_exceeded' };
    })
    .catch((error) => error);
  await vi.advanceTimersByTimeAsync(0);
  for (const delay of [60000, 120000, 180000]) await vi.advanceTimersByTimeAsync(delay);
  expect(attempts).toBe(4);
  expect(await result).toBeInstanceOf(MemoryRecoveryExhaustedError);
  expect(pool.snapshot()).toMatchObject({
    limit: 4,
    running: [],
    queued: [],
    memoryPressure: [{ effectiveLimit: 1 }],
  });
  const controller = new AbortController();
  const canceled = pool
    .run({ kind: 'chat', ...provider }, controller.signal, async () => {
      attempts++;
    })
    .catch((error) => error);
  controller.abort(new Error('Stopped'));
  expect(await canceled).toMatchObject({ message: 'Stopped' });
  const closed = pool
    .run({ kind: 'chat', ...provider }, signal(), async () => {
      attempts++;
    })
    .catch((error) => error);
  pool.close();
  expect(await closed).toMatchObject({ message: 'AI scheduler is shutting down.' });
  await vi.advanceTimersByTimeAsync(120000);
  expect(attempts).toBe(4);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not multiply non-streamed memory retries through the SDK retry budget', async () => {
  vi.useFakeTimers();
  const pool = new AIConcurrency();
  const owner = pool.provider({ id: 'local', name: 'oMLX' });
  let calls = 0;
  const model = wrapLanguageModel({
    model: createOpenAICompatible({
      name: 'fixture',
      baseURL: 'https://fixture.invalid/v1',
      fetch: async () => {
        calls++;
        return Response.json(
          {
            error: {
              code: 'prefill_memory_exceeded',
              message: 'oMLX prefill memory guard rejected this prompt.',
            },
          },
          { status: 503 },
        );
      },
    })('fixture'),
    middleware: pool.middleware(owner),
  });
  const result = pool
    .run({ kind: 'compaction', ...owner }, signal(), () =>
      generateText({ model, prompt: 'Summarize', maxRetries: 5 }),
    )
    .catch((error) => error);
  await vi.advanceTimersByTimeAsync(0);
  for (const delay of [60000, 120000, 180000]) await vi.advanceTimersByTimeAsync(delay);
  expect(await result).toBeInstanceOf(MemoryRecoveryExhaustedError);
  expect(calls).toBe(4);
  pool.close();
});

it('shares FIFO capacity across workspaces and kinds, supports live limits, and removes canceled waiters', async () => {
  let limit = 2;
  const pool = new AIConcurrency(
    () => limit,
    (id) => `Workspace ${id}`,
  );
  const gates = Array.from({ length: 6 }, deferred);
  const order: number[] = [];
  const controller = new AbortController();
  const tasks = gates.map((gate, index) =>
    pool
      .run(
        {
          kind: index % 2 ? 'memory' : 'chat',
          workspaceId: String(index),
          messageId: String(index),
        },
        index === 4 ? controller.signal : signal(),
        async () => {
          order.push(index);
          await gate.promise;
        },
      )
      .catch((error) => error),
  );
  await vi.waitFor(() => expect(order).toEqual([0, 1]));
  expect(pool.snapshot().running.map((work) => work.workspaceName)).toEqual([
    'Workspace 0',
    'Workspace 1',
  ]);
  expect(pool.waiting('4')).toBe(true);
  controller.abort(new Error('Canceled queued chat'));
  expect(await tasks[4]).toMatchObject({ message: 'Canceled queued chat' });
  expect(pool.waiting('4')).toBe(false);
  limit = 3;
  pool.drain();
  await vi.waitFor(() => expect(order).toEqual([0, 1, 2]));
  limit = 1;
  pool.drain();
  gates[0].resolve();
  gates[1].resolve();
  await Promise.all(tasks.slice(0, 2));
  expect(order).toEqual([0, 1, 2]);
  gates[2].resolve();
  await vi.waitFor(() => expect(order).toEqual([0, 1, 2, 3]));
  gates.forEach((gate) => gate.resolve());
  await Promise.all(tasks);
  expect(order).toEqual([0, 1, 2, 3, 5]);
  expect(pool.snapshot()).toMatchObject({ running: [], queued: [] });
});

it('reuses the same permit for nested memory work and releases failures and shutdown waiters', async () => {
  const pool = new AIConcurrency(() => 1);
  await pool.run({ kind: 'memory', workspaceId: 'one' }, signal(), () =>
    pool.run({ kind: 'memory' }, signal(), async () => {
      expect(pool.snapshot().running).toHaveLength(1);
    }),
  );
  await expect(
    pool.run({ kind: 'compaction' }, signal(), async () => {
      throw new Error('Failed');
    }),
  ).rejects.toThrow('Failed');
  expect(pool.snapshot().running).toEqual([]);
  const gate = deferred();
  const first = pool.run({ kind: 'chat' }, signal(), () => gate.promise);
  const next = pool.run({ kind: 'chat' }, signal(), async () => {}).catch((error) => error);
  pool.close();
  expect(await next).toMatchObject({ message: 'AI scheduler is shutting down.' });
  gate.resolve();
  await first;
});

it('releases a streamed parent before delegated tool inference so a limit of one cannot deadlock', async () => {
  const pool = new AIConcurrency(() => 1);
  let maximum = 0;
  const model = (workspaceId: string) =>
    wrapLanguageModel({
      model: createOpenAICompatible({
        name: 'fixture',
        baseURL: 'https://fixture.invalid/v1',
        fetch: async (_url, init) => {
          maximum = Math.max(maximum, pool.snapshot().running.length);
          const input = JSON.parse(String(init?.body));
          if (!input.stream)
            return Response.json({
              id: 'child',
              model: 'fixture',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'Child result' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            });
          const event = {
            id: 'parent',
            model: 'fixture',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call-child',
                      type: 'function',
                      function: { name: 'delegate', arguments: '{}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          };
          return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      })('fixture'),
      middleware: pool.middleware({ workspaceId }),
    });
  const result = streamText({
    model: model('parent'),
    prompt: 'Delegate',
    tools: {
      delegate: tool({
        inputSchema: z.object({}),
        execute: async () => {
          expect(pool.snapshot().running).toHaveLength(0);
          return (await generateText({ model: model('child'), prompt: 'Check', maxRetries: 0 }))
            .text;
        },
      }),
    },
    maxRetries: 0,
  });
  const steps = await result.steps;
  expect(steps[0].toolResults[0].output).toBe('Child result');
  expect(maximum).toBe(1);
  expect(pool.snapshot()).toMatchObject({ running: [], queued: [] });
});
