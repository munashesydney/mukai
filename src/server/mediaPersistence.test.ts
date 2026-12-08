import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startApiServer } from './app';
import { seedTestBot } from './testFixtures';
import { mp4Fixture } from './testMediaFixtures';
import type { Attachment, ProviderSettings, ChatMessage } from '../shared/ai';
import { toolMediaMiddleware } from './services/toolMediaMiddleware';
import { generateText, wrapLanguageModel, type ModelMessage } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { mediaModelOutput } from './tools/media/execute';

it.each([false, true])(
  'delivers a large video and answers follow-ups, including provider overflow recovery=%s',
  async (overflow) => {
    const dir = await mkdtemp(join(tmpdir(), 'mukai-media-persistence-'));
    let api: Awaited<ReturnType<typeof startApiServer>> | undefined;
    let attachmentId = '';
    const received: Record<string, unknown>[] = [];
    const checkpointSizes: number[] = [];
    const video = Buffer.alloc(27 * 1024 * 1024);
    const header = mp4Fixture();
    header.copy(video);
    video.writeUInt32BE(video.length - header.length, header.length);
    video.write('free', header.length + 4);
    const provider = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      received.push(body);
      const saved = api!.store.get('SELECT length(checkpoint_json) size FROM chat_jobs');
      checkpointSizes.push(Number(saved?.size));
      expect(
        Number(api!.store.get('SELECT count(*) count FROM chat_job_media')?.count),
      ).toBeLessThanOrEqual(1);
      if (body.stream) expect(body.stream_options).toEqual({ include_usage: true });
      if (overflow && received.length === 3) {
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Maximum context length exceeded' } }));
        return;
      }
      if (!body.stream) {
        expect(JSON.stringify(body.messages)).not.toContain(video.toString('base64').slice(0, 100));
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'summary',
            model: 'video-model',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content:
                    'The earlier task concerned an attached video. Its original upload is retained. Continue answering the current follow-up.',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        );
        return;
      }
      const delta =
        received.length === 1
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: 'view-video',
                  type: 'function',
                  function: {
                    name: 'media',
                    arguments: JSON.stringify({ action: 'view_video', attachmentId }),
                  },
                },
              ],
            }
          : { content: 'Video request completed.' };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ id: 'fixture', model: 'video-model', choices: [{ index: 0, delta, finish_reason: received.length === 1 ? 'tool_calls' : 'stop' }] })}\n\n` +
          `data: ${JSON.stringify({ id: 'usage', choices: [], usage: { prompt_tokens: 20000, completion_tokens: 12, total_tokens: 20012 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    try {
      api = await startApiServer(0, { dataDir: dir, memoryExtractor: async () => ({ facts: [] }) });
      seedTestBot(api.store);
      api.store.run('UPDATE workspaces SET memory_enabled=0');
      const post = async <T>(path: string, body: unknown) => {
        const response = await fetch(api!.url + path, {
          method: 'POST',
          headers: { Authorization: `Bearer ${api!.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.ok).toBe(true);
        return (await response.json()) as T;
      };
      await post<ProviderSettings>('/providers', {
        name: 'Any compatible video engine',
        kind: 'compatible',
        baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`,
        defaultModel: 'video-model',
        isDefault: true,
        supportsImages: false,
        supportsVideo: true,
        models: [
          {
            id: 'video-model',
            name: 'Video',
            supportsImages: false,
            supportsVideo: true,
            contextWindowTokens: 256000,
            maxOutputTokens: 40000,
          },
        ],
      });
      const upload = await fetch(api.url + '/bots/scout/attachments', {
        method: 'POST',
        headers: { Authorization: `Bearer ${api.token}`, 'X-Filename': 'large.mp4' },
        body: video,
      });
      expect(upload.status).toBe(201);
      attachmentId = ((await upload.json()) as Attachment).id;
      for (const [index, text] of [
        'Understand this video.',
        'Tell me more about that video.',
      ].entries()) {
        const response = await fetch(api.url + '/bots/scout/chat', {
          method: 'POST',
          headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: randomUUID(),
            text,
            attachmentIds: index ? [] : [attachmentId],
          }),
        });
        await response.text();
        const history = await fetch(api.url + '/bots/scout/messages', {
          headers: { Authorization: `Bearer ${api.token}` },
        });
        const last = ((await history.json()) as ChatMessage[]).at(-1)!;
        expect(last.status).toBe('complete');
        expect(last.error).toBeNull();
        expect(last.contextUsage?.inputTokens).toBe(20000);
        if (index && overflow) expect(last.contextUsage?.compactions).toBeGreaterThan(0);
      }
      expect(received.length).toBe(overflow ? 5 : 3);
      expect(checkpointSizes.every((size) => size > 0 && size < 100000)).toBe(true);
      const toolMessages = (received[1].messages as { role: string; content: unknown }[]).filter(
        (message) => message.role === 'tool',
      );
      const blocks = JSON.parse(String(toolMessages[0].content)) as {
        type: string;
        text?: string;
      }[];
      expect(JSON.parse(blocks[0].text!)).toMatchObject({
        result: { mediaIncluded: true, mediaDelivery: 'included' },
      });
      expect(JSON.stringify(toolMessages)).not.toContain('was truncated');
      for (const request of received.slice(0, 3)) {
        const text = JSON.stringify(request.messages);
        expect(text).toContain('video_url');
        expect(text).toContain(video.toString('base64').slice(0, 100));
      }
      expect(api.store.all('SELECT * FROM chat_jobs')).toEqual([]);
      expect(api.store.all('SELECT * FROM chat_job_media')).toEqual([]);
    } finally {
      if (api) {
        await api.shutdown();
        api.server.closeAllConnections();
        await new Promise<void>((done) => api!.server.close(() => done()));
        api.dispose();
      }
      provider.closeAllConnections();
      await new Promise<void>((done) => provider.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  20000,
);

it.each(['compatible', 'google'] as const)(
  'uses structured video input with the %s adapter instead of base64 text',
  async (provider) => {
    let body: Record<string, unknown> = {};
    const data = mp4Fixture().toString('base64');
    const model =
      provider === 'compatible'
        ? createOpenAICompatible({
            name: 'fixture',
            baseURL: 'https://fixture.invalid/v1',
            fetch: async (_url, init) => {
              body = JSON.parse(String(init?.body));
              return Response.json({
                id: 'done',
                model: 'video',
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: 'Observed.' },
                    finish_reason: 'stop',
                  },
                ],
                usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 },
              });
            },
          })('video')
        : createGoogleGenerativeAI({
            apiKey: 'fixture',
            fetch: async (_url, init) => {
              body = JSON.parse(String(init?.body));
              return Response.json({
                candidates: [
                  {
                    content: { role: 'model', parts: [{ text: 'Observed.' }] },
                    finishReason: 'STOP',
                  },
                ],
                usageMetadata: {
                  promptTokenCount: 100,
                  candidatesTokenCount: 1,
                  totalTokenCount: 101,
                },
              });
            },
          })('gemini-2.5-flash');
    const output = mediaModelOutput({
      ok: true,
      result: {
        mediaType: 'video/mp4',
        media: data,
        mediaIncluded: false,
        mediaDelivery: 'pending',
      },
    });
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Understand this clip.' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'view',
            toolName: 'media',
            input: { action: 'view_video' },
          },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'view', toolName: 'media', output }],
      },
    ];
    expect(
      (
        await generateText({
          model: wrapLanguageModel({ model, middleware: toolMediaMiddleware }),
          messages,
          maxRetries: 0,
        })
      ).text,
    ).toBe('Observed.');
    const payload = JSON.stringify(body);
    expect(payload).toContain(provider === 'compatible' ? 'video_url' : 'inlineData');
    expect(payload).toContain(data);
    expect(payload).toContain('video/mp4');
  },
);
