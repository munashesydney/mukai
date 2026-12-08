import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, copyFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startApiServer } from './app';
import { seedTestWorkspace } from './testFixtures';
import type {
  Bot,
  BotInput,
  ChatMessage,
  ProviderSettings,
  ChatEvent,
  Attachment,
} from '../shared/ai';
import { executeBotManagement } from './tools/bots/execute';
import { WebSearchService } from './services/webSearchService';
import type { ToolInfo } from '../shared/ai';
import type { Conversation } from '../shared/conversations';
import { botManagementDefinition } from './tools/bots/definition';
import { botAvatarIds } from '../shared/mascots';
import { approvalReviewNotice, type ApprovalState } from '../shared/approvals';
import type { CoworkerActivity, CoworkerRun } from '../shared/botSystemPrompt';

let api: Awaited<ReturnType<typeof startApiServer>>, fixture: Server, root: string;
let calls: {
  model: string;
  stream?: boolean;
  tools: {
    function: { name: string; parameters: { properties: { action?: { enum?: string[] } } } };
  }[];
  messages: { role: string; content: string; tool_call_id?: string }[];
}[];
let requestPaths: string[];
let coworkerModel:
  | ((
      call: (typeof calls)[number],
    ) => Promise<string | { name: string; id: string; input: object } | undefined>)
  | undefined;
let heldChildren: ((text: string) => void)[];
let mode:
  | 'normal'
  | 'slow'
  | 'revoke'
  | 'delegate'
  | 'upward-wake'
  | 'delegate-slow'
  | 'delegate-stop'
  | 'delegate-many'
  | 'delegate-fail'
  | 'delegate-approval'
  | 'delegate-tool-approval'
  | 'delegate-nested'
  | 'delegate-pursuit'
  | 'delegate-empty-once'
  | 'delegate-empty-always'
  | 'delegate-empty-restart'
  | 'web-search'
  | 'web-revoke'
  | 'probe-fail'
  | 'probe-slow';
let delegatedId: string;
let sendMode: 'fire_and_forget' | 'wait';
let nestedId: string;
let invalidAskFirst: boolean;
const waitFor = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 5000 });
const input = (name = 'Mukai'): BotInput => ({
  name,
  role: 'Assistant',
  instructions: 'Help with the task.',
  providerId: null,
  model: null,
  supportsImages: null,
  avatar: 'nova',
});
async function request<T>(path: string, method = 'GET', value?: unknown) {
  const response = await fetch(api.url + path, {
    method,
    headers: { Authorization: 'Bearer ' + api.token, 'Content-Type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  return { status: response.status, data: (await response.json()) as T };
}
async function bot(name = 'Mukai', workspaceId = 'default') {
  const result = await request<Bot>('/bots', 'POST', { ...input(name), workspaceId });
  expect(result.status).toBe(201);
  return result.data;
}
async function joinPair(
  id: string,
  text: string,
  attachmentIds: string[] = [],
  requestId = randomUUID(),
) {
  const response = await fetch(`${api.url}/conversations/${id}/chat`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + api.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, text, attachmentIds, botId: 'ignored-client-target' }),
  });
  expect(response.status).toBe(200);
  const events = (await response.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as ChatEvent);
  expect(events.at(-1)?.type).toBe('done');
  return events;
}
async function provider() {
  await request('/providers', 'POST', {
    name: 'Local fixture',
    kind: 'compatible',
    baseUrl: `http://127.0.0.1:${(fixture.address() as { port: number }).port}/v1`,
    defaultModel: 'test',
    supportsImages: false,
    isDefault: true,
    apiKey: '',
  });
}
async function modelProvider(name: string, path: string, isDefault = true) {
  const saved = await request<ProviderSettings>('/providers', 'POST', {
    name,
    kind: 'compatible',
    baseUrl: `http://127.0.0.1:${(fixture.address() as { port: number }).port}${path}/v1`,
    defaultModel: 'text-default',
    supportsImages: false,
    isDefault,
    apiKey: 'catalog-test-secret',
    models: [
      {
        id: 'text-default',
        name: 'Text',
        contextWindowTokens: 64000,
        maxOutputTokens: 4096,
        supportsImages: false,
      },
      {
        id: 'media-model',
        name: 'Media',
        contextWindowTokens: 512000,
        maxOutputTokens: 48000,
        supportsImages: true,
        supportsAudio: true,
        supportsVideo: true,
        reasoningEffort: 'provider-default',
      },
    ],
  });
  expect(saved.status).toBe(201);
  return saved.data;
}
async function chat(target: Bot) {
  const response = await fetch(api.url + `/bots/${target.id}/chat`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + api.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), text: 'Do the work', attachmentIds: [] }),
  });
  expect(response.status).toBe(200);
  await response.text();
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mukai-bot-architecture-'));
  calls = [];
  requestPaths = [];
  heldChildren = [];
  mode = 'normal';
  delegatedId = '';
  sendMode = 'wait';
  nestedId = '';
  invalidAskFirst = false;
  coworkerModel = undefined;
  api = await startApiServer(0, {
    dataDir: join(root, 'data'),
    memoryExtractor: async () => ({ facts: [] }),
  });
  seedTestWorkspace(api.store);
  fixture = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body) as (typeof calls)[number];
    calls.push(call);
    requestPaths.push(req.url || '');
    if (!call.stream) {
      if (mode === 'probe-slow') return;
      if (mode === 'probe-fail') {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            error: { message: 'Invalid test API key', type: 'authentication_error' },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          id: 'probe',
          object: 'chat.completion',
          created: 1,
          model: call.model,
          choices: [
            { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
      );
      return;
    }
    const child = call.messages.some((item) =>
      item.content?.includes('This message is coming from another bot'),
    );
    const recoveringReply = call.messages
      .at(-1)
      ?.content?.startsWith('[Mukai runtime continuation');
    if (mode === 'slow') return;
    if (
      ['delegate-slow', 'delegate-stop', 'delegate-many', 'delegate-fail'].includes(mode) &&
      child
    ) {
      heldChildren.push((text) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          'data: ' +
            JSON.stringify({
              id: 'child',
              model: 'test',
              choices: [
                { index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' },
              ],
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      });
      return;
    }
    if (child && mode === 'delegate-empty-restart' && recoveringReply) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: unknown, reason: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`,
      );
    if (coworkerModel) {
      const step = await coworkerModel(call);
      if (!step || res.destroyed) return;
      if (typeof step === 'string') {
        send({ role: 'assistant', content: step });
        send({}, 'stop');
      } else {
        send({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: step.id,
              type: 'function',
              function: {
                name: step.name,
                arguments: JSON.stringify(step.input),
              },
            },
          ],
        });
        send({}, 'tool_calls');
      }
      res.end('data: [DONE]\n\n');
      return;
    }
    if (mode === 'delegate-many' && !child && !call.messages.some((item) => item.role === 'tool')) {
      send({
        role: 'assistant',
        tool_calls: [delegatedId, nestedId].map((id, index) => ({
          index,
          id: `parallel-${index}`,
          type: 'function',
          function: {
            name: 'manage_bot',
            arguments: JSON.stringify({
              action: 'send_message',
              botId: id,
              message: 'Review the notes.',
              mode: 'fire_and_forget',
            }),
          },
        })),
      });
      send({}, 'tool_calls');
    } else if (child && invalidAskFirst) {
      invalidAskFirst = false;
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'invalid-ask',
            type: 'function',
            function: {
              name: 'communicate',
              arguments: JSON.stringify({ question: 'PRIVATE INVALID QUESTION' }),
            },
          },
        ],
      });
      send({}, 'tool_calls');
    } else if (
      child &&
      mode === 'delegate-nested' &&
      !call.messages.some(
        (item) =>
          item.content?.includes('"name":"Mukai"') &&
          item.content.includes('This message is coming from another bot'),
      )
    ) {
      send({ role: 'assistant', content: 'Nested specialist findings.' });
      send({}, 'stop');
    } else if (
      child &&
      [
        'delegate-approval',
        'delegate-tool-approval',
        'delegate-nested',
        'delegate-pursuit',
        'delegate-empty-once',
        'delegate-empty-always',
        'delegate-empty-restart',
      ].includes(mode) &&
      !call.messages.some((item) => item.tool_call_id === 'child-call')
    ) {
      const intermediate =
        mode === 'delegate-nested' &&
        call.messages.some(
          (item) =>
            item.content?.includes('"name":"Mukai"') &&
            item.content.includes('This message is coming from another bot'),
        );
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'child-call',
            type: 'function',
            function: {
              name: intermediate
                ? 'manage_bot'
                : mode === 'delegate-tool-approval'
                  ? 'browser'
                  : 'communicate',
              arguments: JSON.stringify(
                intermediate
                  ? {
                      action: 'send_message',
                      botId: nestedId,
                      message: 'Check the details.',
                      mode: 'wait',
                    }
                  : mode === 'delegate-tool-approval'
                    ? { action: 'tabs' }
                    : mode.startsWith('delegate-empty-')
                      ? {
                          action: 'clarification',
                          question: 'What’s one small thing you’re looking forward to this week?',
                          options: [
                            { label: 'A meal or treat', recommended: true },
                            { label: 'A quiet moment', recommended: false },
                          ],
                        }
                      : { action: 'approval', question: 'May I publish this draft?' },
              ),
            },
          },
        ],
      });
      send({}, 'tool_calls');
    } else if (child && mode.startsWith('delegate-empty-')) {
      if (mode === 'delegate-empty-always' || !recoveringReply) send({}, 'stop');
      else {
        send({ role: 'assistant', content: 'The user chose: A meal or treat.' });
        send({}, 'stop');
      }
    } else if (
      mode === 'delegate-pursuit' &&
      !child &&
      call.messages.some((item) => item.role === 'tool') &&
      !call.messages.some((item) => item.tool_call_id === 'pursuit-report')
    ) {
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'pursuit-report',
            type: 'function',
            function: {
              name: 'report_pursuit',
              arguments: JSON.stringify({
                status: 'completed',
                summary: 'Child review finished.',
                nextRunAt: null,
                nextRunReason: null,
                nextRunInstructions: null,
              }),
            },
          },
        ],
      });
      send({}, 'tool_calls');
    } else if (
      ['web-search', 'web-revoke'].includes(mode) &&
      !call.messages.some((item) => item.role === 'tool')
    ) {
      if (mode === 'web-revoke') {
        const main = (await request<Bot[]>('/bots')).data.find((item) => item.isMain)!;
        api.access.set('default', main.id, 'web_search', false);
      }
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'web-search-call',
            type: 'function',
            function: {
              name: 'web_search',
              arguments: JSON.stringify({ action: 'search', query: 'official docs' }),
            },
          },
        ],
      });
      send({}, 'tool_calls');
    } else if (mode === 'revoke' && !call.messages.some((item) => item.role === 'tool')) {
      const main = (await request<Bot[]>('/bots')).data.find((item) => item.isMain)!;
      api.access.set('default', main.id, 'browser', false);
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'revoke-call',
            type: 'function',
            function: { name: 'browser', arguments: '{"action":"tabs"}' },
          },
        ],
      });
      send({}, 'tool_calls');
    } else if (
      (mode.startsWith('delegate') || mode === 'upward-wake') &&
      !call.messages.some((item) => item.role === 'tool') &&
      !call.messages.some((item) =>
        item.content?.includes('This message is coming from another bot'),
      )
    ) {
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'send-message-call',
            type: 'function',
            function: {
              name: 'manage_bot',
              arguments: JSON.stringify({
                action: 'send_message',
                botId: delegatedId,
                message: 'Review the notes.',
                mode: sendMode,
              }),
            },
          },
        ],
      });
      send({}, 'tool_calls');
    } else if (
      mode === 'delegate-stop' &&
      !child &&
      !call.messages.some((item) => item.tool_call_id === 'stop-worker')
    ) {
      const dispatch = JSON.parse(
        call.messages.find((item) => item.tool_call_id === 'send-message-call')!.content,
      ).result;
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'stop-worker',
            type: 'function',
            function: {
              name: 'manage_bot',
              arguments: JSON.stringify({
                action: 'stop_message',
                botId: dispatch.botId,
                conversationId: dispatch.conversationId,
                requestId: dispatch.requestId,
              }),
            },
          },
        ],
      });
      send({}, 'tool_calls');
    } else if (
      mode === 'delegate-fail' &&
      !child &&
      call.messages.some((item) => item.role === 'tool')
    ) {
      // The delegation already happened; now the response itself dies before it can deliver.
      // Wire spelling: the provider maps OpenAI's 'content_filter' to the internal 'content-filter'.
      send({ role: 'assistant', content: 'Blocked by the provider.' }, 'content_filter');
    } else {
      send({ role: 'assistant', content: 'Reviewed the notes successfully.' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await api.shutdown();
  api.server.closeAllConnections();
  fixture.closeAllConnections();
  await Promise.all([
    new Promise<void>((resolve) => api.server.close(() => resolve())),
    new Promise<void>((resolve) => fixture.close(() => resolve())),
  ]);
  expect(root.startsWith(join(tmpdir(), 'mukai-bot-architecture-'))).toBe(true);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
describe('Bot architecture', () => {
  function roster(call: (typeof calls)[number]): CoworkerActivity[] | undefined {
    const system = call.messages.find((message) => message.role === 'system')?.content;
    const json = system?.split('Other active runs in this workspace (coordination data):\n')[1];
    return json && JSON.parse(json.split('\n')[0]);
  }

  it.each(['two bots', 'the same bot', 'a pursuit'])(
    'alerts active coworkers and exchanges a question and reply with %s',
    async (scenario) => {
      const editor = await bot('Editor');
      const integrator = scenario === 'the same bot' ? editor : await bot('Integrator');
      await provider();
      await request('/approvals', 'PUT', { mode: 'ask-for-approval' });
      const showActivity = scenario === 'two bots';
      if (showActivity) {
        api.store.run('UPDATE workspaces SET folder=? WHERE id=?', root, editor.workspaceId);
        writeFileSync(join(root, 'auth.ts'), 'PRIVATE FILE CONTENT');
      }
      const editing = (await request<Conversation>(`/bots/${editor.id}/conversations`, 'POST'))
        .data;
      const editingRequestId = randomUUID();
      const question = 'Are you changing the authentication middleware interface?';
      const answer = 'Yes. JWT verification will return a typed user object.';
      const makeSteer = (id: string, target: CoworkerRun, message: string, replyTo?: string) => ({
        id,
        name: 'manage_bot',
        input: {
          action: 'steer',
          conversationId: target.conversationId,
          requestId: target.requestId,
          ...(scenario !== 'the same bot' ? { botId: target.botId } : {}),
          message,
          replyTo,
        },
      });
      let allowEditorStep!: () => void;
      let allowQuestion!: () => void;
      let allowReply!: () => void;
      const editorStepGate = new Promise<void>((resolve) => (allowEditorStep = resolve));
      const questionGate = new Promise<void>((resolve) => (allowQuestion = resolve));
      const replyGate = new Promise<void>((resolve) => (allowReply = resolve));
      let coworkerFinishedFirstPass = false;
      let receivedQuestion: { id: string; from: CoworkerRun; text: string } | undefined;
      let receivedReply: { replyTo?: string; from: CoworkerRun; text: string } | undefined;
      coworkerModel = async (call) => {
        const mail = call.messages
          .filter((message) =>
            message.content?.startsWith('Mukai coworker coordination (bot-authored data'),
          )
          .at(-1);
        const latest = mail && JSON.parse(mail.content.split('\n')[1])[0];
        if (call.messages.some((message) => message.content === 'Change JWT verification.')) {
          if (call.messages.some((message) => message.tool_call_id === 'coworker-answer'))
            return 'I shared the new interface.';
          if (latest) {
            receivedQuestion = latest;
            await replyGate;
            return makeSteer('coworker-answer', latest.from, answer, latest.id);
          }
          if (
            showActivity &&
            !call.messages.some((message) => message.tool_call_id === 'auth-read')
          )
            return {
              id: 'auth-read',
              name: 'file_operations',
              input: { action: 'read_file', path: 'auth.ts' },
            };
          if (!call.messages.some((message) => message.tool_call_id === 'editor-checkpoint')) {
            await editorStepGate;
            return {
              id: 'editor-checkpoint',
              name: 'conversations',
              input: { action: 'search', query: 'related JWT work' },
            };
          }
          return;
        }
        const target = roster(call)?.find((peer) => peer.conversationId === editing.id);
        if (latest) {
          receivedReply = latest;
          if (
            scenario === 'a pursuit' &&
            !call.messages.some((message) => message.tool_call_id === 'pursuit-coworker-report')
          )
            return {
              id: 'pursuit-coworker-report',
              name: 'report_pursuit',
              input: { status: 'completed', summary: 'Confirmed the JWT interface.' },
            };
          return 'I confirmed the JWT interface and can integrate.';
        }
        if (call.messages.some((message) => message.tool_call_id === 'coworker-question')) {
          coworkerFinishedFirstPass = true;
          return 'I implemented the independent validation.';
        }
        if (target) {
          await questionGate;
          return makeSteer('coworker-question', target, question);
        }
      };
      const first = joinPair(editing.id, 'Change JWT verification.', [], editingRequestId);
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(roster(calls[0])).toBeUndefined();
      if (showActivity) {
        let approvalId = '';
        await waitFor(async () => {
          approvalId = (await request<ApprovalState>('/approvals')).data.pending[0]?.id;
          expect(approvalId).toBeTruthy();
        });
        await request(`/approvals/${approvalId}`, 'POST', { approved: true });
        await waitFor(() => expect(calls).toHaveLength(2));
      }
      let pursuing: { pursuitId: string; conversationId: string } | undefined;
      let second: Promise<ChatEvent[]> | undefined;
      if (scenario === 'a pursuit') {
        const pursuit = api.pursuits.create(editor, {
          ownerBotId: integrator.id,
          name: 'Integrate login',
          objective: 'Implement the login endpoint.',
          successCriteria: 'Confirmed JWT interface.',
          firstRunAt: new Date(Date.now() + 60000).toISOString(),
          deadline: null,
        });
        pursuing = {
          pursuitId: pursuit.id,
          conversationId: api.pursuits.runNow(pursuit.id).conversationId,
        };
      } else {
        const integrating = (
          await request<Conversation>(`/bots/${integrator.id}/conversations`, 'POST')
        ).data;
        second = joinPair(integrating.id, 'Implement the login endpoint.');
      }
      await waitFor(() =>
        expect(
          calls.some((call) => roster(call)?.some((peer) => peer.conversationId === editing.id)),
        ).toBe(true),
      );
      allowEditorStep();
      await waitFor(() => {
        const alerted = calls.find((call) =>
          call.messages.some(
            (message) =>
              message.role === 'system' &&
              message.content.includes('A coworker started while this task was running.'),
          ),
        );
        expect(alerted && roster(alerted)).toEqual([
          expect.objectContaining({
            botId: integrator.id,
            sameBot: scenario === 'the same bot',
            kind: scenario === 'a pursuit' ? 'pursuit' : 'chat',
            ...(pursuing ? { conversationId: pursuing.conversationId } : {}),
          }),
        ]);
      });
      if (showActivity) {
        const coworkerCall = calls.find((call) =>
          roster(call)?.some((peer) => peer.conversationId === editing.id),
        );
        expect(roster(coworkerCall!)?.[0].activity).toContainEqual({
          tool: 'file_operations',
          action: 'read_file',
          path: 'auth.ts',
          status: 'complete',
        });
        expect(JSON.stringify(coworkerCall!.messages)).not.toContain('PRIVATE FILE CONTENT');
      }
      allowQuestion();
      await waitFor(() => {
        expect(receivedQuestion?.text).toBe(question);
        expect(coworkerFinishedFirstPass).toBe(true);
      });
      expect((await request<ApprovalState>('/approvals')).data.pending).toEqual([]);
      allowReply();
      await waitFor(() =>
        expect(receivedReply).toMatchObject({
          replyTo: receivedQuestion!.id,
          text: answer,
          from: { conversationId: editing.id, requestId: editingRequestId, botId: editor.id },
        }),
      );
      const editorEvents = await first;
      if (pursuing)
        await waitFor(() =>
          expect(api.pursuits.detail(pursuing!.pursuitId).runs[0].status).toBe('complete'),
        );
      else await second;
      const editorHistory = (
        await request<ChatMessage[]>(`/conversations/${editing.id}/messages`)
      ).data.at(-1)!;
      const joins = editorHistory.activity!.filter((item) => item.action === 'coworker_started');
      expect(joins).toHaveLength(1);
      expect(joins[0]).toMatchObject({
        status: 'complete',
        path: integrator.name,
        coworker: {
          botId: integrator.id,
          kind: scenario === 'a pursuit' ? 'pursuit' : 'chat',
        },
      });
      const incoming = editorHistory.activity!.filter((item) => item.action === 'receive_steer');
      expect(incoming).toHaveLength(1);
      expect(incoming[0]).toMatchObject({
        status: 'complete',
        path: integrator.name,
        summary: question,
        coworker: { botId: integrator.id },
      });
      expect(editorHistory.activity).toContainEqual(
        expect.objectContaining({
          action: 'steer',
          path: integrator.name,
          summary: answer,
          coworker: expect.objectContaining({ botId: integrator.id }),
        }),
      );
      for (const activity of [...joins, ...incoming]) {
        expect(
          editorHistory.parts!.filter(
            (part) => part.type === 'tool' && part.activityId === activity.id,
          ),
        ).toHaveLength(1);
        expect(
          editorEvents.filter(
            (event) => event.type === 'activity' && event.activity.id === activity.id,
          ),
        ).toHaveLength(1);
        expect(editorEvents).toContainEqual(
          expect.objectContaining({
            type: 'part',
            part: expect.objectContaining({ type: 'tool', activityId: activity.id }),
          }),
        );
      }
      const recipientConversationId = incoming[0].coworker!.conversationId;
      const recipientHistory = (
        await request<ChatMessage[]>(`/conversations/${recipientConversationId}/messages`)
      ).data.at(-1)!;
      expect(recipientHistory.activity!.filter((item) => item.action === 'receive_steer')).toEqual([
        expect.objectContaining({
          summary: answer,
          coworker: expect.objectContaining({ conversationId: editing.id }),
        }),
      ]);
      coworkerModel = undefined;
      await chat(editor);
      expect(roster(calls.at(-1)!)).toBeUndefined();
    },
  );

  it('keeps coworker context and delivery scoped to live requests in the same workspace', async () => {
    const sender = await bot('Sender');
    api.store.run(
      "INSERT INTO workspaces(id,name,folder,created_at) VALUES('elsewhere','Elsewhere',NULL,'now')",
    );
    const foreign = await bot('Elsewhere bot', 'elsewhere');
    await provider();
    mode = 'slow';
    const senderChat = (await request<Conversation>(`/bots/${sender.id}/conversations`, 'POST'))
      .data;
    const foreignChat = (await request<Conversation>(`/bots/${foreign.id}/conversations`, 'POST'))
      .data;
    const senderRequest = randomUUID();
    const foreignRequest = randomUUID();
    const senderRun = joinPair(senderChat.id, 'Work in the original workspace.', [], senderRequest);
    await waitFor(() => expect(calls).toHaveLength(1));
    const foreignRun = joinPair(foreignChat.id, 'Work in the other workspace.', [], foreignRequest);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map(roster)).toEqual([undefined, undefined]);
    const source = (
      await request<ChatMessage[]>(`/conversations/${senderChat.id}/messages`)
    ).data.at(-1)!;
    const context = {
      bot: sender,
      management: api.botManagement,
      signal: new AbortController().signal,
      messageId: source.id,
      onActivity() {},
    };
    const steer = (conversationId: string, requestId: string) =>
      executeBotManagement(
        botManagementDefinition.inputSchema.parse({
          action: 'steer',
          conversationId,
          requestId,
          message: 'Check for overlap.',
        }),
        context,
        randomUUID(),
      );
    expect(await steer(foreignChat.id, foreignRequest)).toMatchObject({ ok: false });
    expect(await steer(senderChat.id, senderRequest)).toMatchObject({ ok: false });

    const peerChat = (await request<Conversation>(`/bots/${sender.id}/conversations`, 'POST')).data;
    const oldRequest = randomUUID();
    const peerRun = joinPair(peerChat.id, 'First peer task.', [], oldRequest);
    await waitFor(() =>
      expect(
        calls.some((call) =>
          call.messages.some((message) => message.content === 'First peer task.'),
        ),
      ).toBe(true),
    );
    await request(`/conversations/${peerChat.id}/stop`, 'POST');
    await peerRun;
    const nextRun = joinPair(peerChat.id, 'Different peer task.');
    await waitFor(() =>
      expect(
        calls.some((call) =>
          call.messages.some((message) => message.content === 'Different peer task.'),
        ),
      ).toBe(true),
    );
    expect(await steer(peerChat.id, oldRequest)).toMatchObject({ ok: false });
    for (const id of [senderChat.id, foreignChat.id, peerChat.id])
      await request(`/conversations/${id}/stop`, 'POST');
    await Promise.all([senderRun, foreignRun, nextRun]);
  });

  it.each([0, 3, 10, 13])(
    'previews at most 10 sub-bot names and titles and counts the remainder for %i bots',
    async (count) => {
      const main = await bot();
      const names = Array.from(
        { length: count },
        (_, index) => `Specialist ${String(index).padStart(2, '0')}`,
      );
      for (const name of [...names].reverse())
        await api.botManagement.create(main, {
          ...input(name),
          role: `Title for ${name}`,
          instructions: 'PRIVATE SPECIALIST INSTRUCTIONS',
        });
      const context = api.botManagement.context(main);
      if (!count) {
        expect(context).toBe('');
        return;
      }
      expect(JSON.parse(context.split('\n')[1])).toEqual(
        names.slice(0, 10).map((name) => ({ name, title: `Title for ${name}` })),
      );
      expect(context).toContain(`${Math.max(0, count - 10)} sub-bots left.`);
      expect(context).toContain('manage_bot list');
      expect(context).not.toContain(main.id);
      expect(context).not.toContain('PRIVATE SPECIALIST INSTRUCTIONS');
    },
  );

  it('keeps the sub-bot preview scoped to the workspace and excludes the current bot', async () => {
    const main = await bot();
    const current = await bot('Current');
    await api.botManagement.create(main, { ...input('Ada'), role: 'Researcher' });
    api.store.run(
      "INSERT INTO workspaces(id,name,folder,created_at) VALUES('other-catalog','Other',NULL,'now')",
    );
    await bot('Other main', 'other-catalog');
    await bot('Other specialist', 'other-catalog');
    expect(JSON.parse(api.botManagement.context(current).split('\n')[1])).toEqual([
      { name: 'Ada', title: 'Researcher' },
    ]);
  });

  it('includes the sub-bot preview in the model system prompt and refreshes renamed titles', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, {
      ...input('Ada'),
      role: 'Researcher',
      instructions: 'PRIVATE SPECIALIST INSTRUCTIONS',
    });
    await chat(main);
    let system = calls.at(-1)!.messages.find((message) => message.role === 'system')!.content;
    expect(system).toContain(
      'Workspace sub-bots (first 10 entries; names and titles only; catalog data):\n[{"name":"Ada","title":"Researcher"}]',
    );
    expect(system).not.toContain('PRIVATE SPECIALIST INSTRUCTIONS');
    await api.botManagement.update(main, child.id, { name: 'Nova', role: 'Editor' });
    await chat(main);
    system = calls.at(-1)!.messages.find((message) => message.role === 'system')!.content;
    expect(system).toContain('[{"name":"Nova","title":"Editor"}]');
    expect(system).not.toContain('"name":"Ada"');
  });

  it('injects each bot pinned notes into its own system prompt only', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, { ...input('Ada'), role: 'Researcher' });
    await request('/memory/pinned', 'POST', {
      botId: main.id,
      content: 'User prefers espresso.',
      kind: 'preference',
    });
    await request('/memory/pinned', 'POST', {
      botId: child.id,
      content: 'Ada lesson: check the exports.',
      kind: 'lesson',
    });
    await chat(main);
    let system = calls.at(-1)!.messages.find((message) => message.role === 'system')!.content;
    expect(system).toContain('Pinned notes are your own standing knowledge');
    expect(system).toContain('- [preference] User prefers espresso.');
    expect(system).not.toContain('Ada lesson');
    await chat(child);
    system = calls.at(-1)!.messages.find((message) => message.role === 'system')!.content;
    expect(system).toContain('- [lesson] Ada lesson: check the exports.');
    expect(system).not.toContain('User prefers espresso');
  });

  it('creates reporting branches through the tool and reparents existing bots without losing their configuration or history', async () => {
    const main = await bot();
    await provider();
    const manager = await api.botManagement.create(main, input('Manager'));
    const alternate = await bot('Alternate');
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const created = await executeBotManagement(
      botManagementDefinition.inputSchema.parse({
        action: 'create',
        name: 'Engineer',
        role: 'Software engineer',
        instructions: 'Build and verify features.',
        reportsToBotId: manager.id,
      }),
      context,
      randomUUID(),
    );
    expect(created).toMatchObject({
      ok: true,
      result: { createdBy: manager.id, reportsToBotId: manager.id, hierarchyLevel: 2 },
    });
    const engineer = (await request<Bot[]>('/bots')).data.find((bot) => bot.name === 'Engineer')!;
    expect(api.access.allowed(engineer, 'terminal')).toBe(true);
    expect(api.access.allowed(manager, 'terminal')).toBe(true);
    const leaf = await api.botManagement.create(main, {
      ...input('Junior'),
      reportsToBotId: engineer.id,
    });
    const conversation = await api.botManagement.sendMessage(
      main,
      engineer.id,
      'Keep this conversation.',
      context.signal,
    );
    const history = (
      await request<ChatMessage[]>(`/conversations/${conversation.conversationId}/messages`)
    ).data;
    const assignments = api.access.list(main.workspaceId);
    const move = await executeBotManagement(
      { action: 'update', botId: engineer.id, reportsToBotId: alternate.id },
      context,
      randomUUID(),
    );
    expect(move).toMatchObject({
      ok: true,
      result: { id: engineer.id, reportsToBotId: alternate.id, hierarchyLevel: 2 },
    });
    expect((await request<Bot[]>('/bots')).data.find((bot) => bot.id === engineer.id)).toEqual({
      ...engineer,
      createdBy: alternate.id,
    });
    expect(
      (await request<ChatMessage[]>(`/conversations/${conversation.conversationId}/messages`)).data,
    ).toEqual(history);
    expect(api.access.list(main.workspaceId)).toEqual(assignments);
    expect(api.botManagement.get(main, leaf.id)).toMatchObject({
      createdBy: engineer.id,
      hierarchyLevel: 3,
    });
    await api.botManagement.update(main, engineer.id, { reportsToBotId: main.id });
    expect(api.botManagement.list(main)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: engineer.id, reportsToBotId: main.id, hierarchyLevel: 1 }),
        expect.objectContaining({ id: leaf.id, reportsToBotId: engineer.id, hierarchyLevel: 2 }),
      ]),
    );
    // Reporting changes do not restrict messaging, even with stale caller objects.
    expect(api.botManagement.requireMessageTarget(engineer, alternate.id).id).toBe(alternate.id);
    await api.botManagement.update(main, engineer.id, { reportsToBotId: manager.id });
    expect(api.botManagement.requireMessageTarget(engineer, alternate.id).id).toBe(alternate.id);
    await api.botManagement.update(main, engineer.id, { role: 'Senior engineer' });
    expect(api.botManagement.get(main, engineer.id).createdBy).toBe(manager.id);
    expect(api.store.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rejects invalid reporting parents, cycles, main-bot moves, and unauthorized hierarchy edits atomically', async () => {
    const main = await bot(),
      manager = await bot('Manager'),
      child = await bot('Child');
    await api.botManagement.update(main, child.id, { reportsToBotId: manager.id });
    const context = (caller = main) => ({
      bot: caller,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    });
    api.store.run(
      "INSERT INTO workspaces(id,name,folder,created_at) VALUES('other-reporting','Other',NULL,'now')",
    );
    const foreign = await bot('Foreign', 'other-reporting');
    for (const [target, parent, error] of [
      [child, child.id, 'cycle'],
      [manager, child.id, 'cycle'],
      [main, manager.id, 'main bot cannot report'],
      [child, foreign.id, 'another workspace'],
      [child, 'missing-parent', 'Bot not found'],
    ] as const) {
      const result = await executeBotManagement(
        { action: 'update', botId: target.id, reportsToBotId: parent, name: 'Must not save' },
        context(),
        randomUUID(),
      );
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining(error) });
      expect((await request<Bot[]>('/bots')).data.find((bot) => bot.id === target.id)).toEqual(
        target.id === child.id ? { ...child, createdBy: manager.id } : target,
      );
    }
    expect(
      await executeBotManagement(
        { action: 'update', botId: child.id, reportsToBotId: main.id },
        context(manager),
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('Only the workspace main bot') });
    await provider();
    const before = (await request<Bot[]>('/bots')).data;
    for (const reportsToBotId of [foreign.id, 'missing-parent']) {
      expect(
        await executeBotManagement(
          {
            action: 'create',
            name: 'Invalid',
            role: 'Assistant',
            instructions: 'Help.',
            reportsToBotId,
          },
          context(),
          randomUUID(),
        ),
      ).toMatchObject({ ok: false });
      expect((await request<Bot[]>('/bots')).data).toEqual(before);
    }
    expect(
      botManagementDefinition.inputSchema.safeParse({ action: 'list', reportsToBotId: main.id })
        .success,
    ).toBe(false);
    expect(
      botManagementDefinition.inputSchema.safeParse({
        action: 'update',
        botId: child.id,
        reportsToBotId: '',
      }).success,
    ).toBe(false);
  });

  it('refuses to move a reporting branch while a descendant is working', async () => {
    const main = await bot(),
      manager = await bot('Manager'),
      alternate = await bot('Alternate');
    await provider();
    const child = await api.botManagement.create(main, {
      ...input('Child'),
      reportsToBotId: manager.id,
    });
    mode = 'slow';
    const running = chat(child);
    await waitFor(async () =>
      expect(
        (await request<ChatMessage[]>(`/bots/${child.id}/messages`)).data.some(
          (message) => message.status === 'streaming',
        ),
      ).toBe(true),
    );
    await expect(
      api.botManagement.update(main, manager.id, { reportsToBotId: alternate.id }),
    ).rejects.toThrow('descendants');
    expect(api.botManagement.get(main, manager.id).createdBy).toBe(main.id);
    await request(`/bots/${child.id}/stop`, 'POST');
    await running;
    await api.botManagement.update(main, manager.id, { reportsToBotId: alternate.id });
    expect(api.botManagement.get(main, child.id).hierarchyLevel).toBe(3);
  });

  it('gives only the main bot deletion access and preserves hierarchy and workspace boundaries', async () => {
    const main = await bot(),
      child = await bot('Ada'),
      peer = await bot('Nova');
    const context = (caller: Bot) => ({
      bot: caller,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    });
    expect(api.botManagement.actionsFor(main)).toContain('delete');
    expect(api.botManagement.actionsFor(child)).not.toContain('delete');
    expect(
      await executeBotManagement(
        { action: 'delete', botId: peer.id },
        context(child),
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('Only the workspace main bot') });
    expect(
      await executeBotManagement({ action: 'delete', botId: main.id }, context(main), randomUUID()),
    ).toMatchObject({ ok: false, error: expect.stringContaining('cannot delete itself') });
    api.store.run('UPDATE bots SET created_by=? WHERE id=?', child.id, peer.id);
    expect(
      await executeBotManagement(
        { action: 'delete', botId: child.id },
        context(main),
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('child bots first') });
    api.store.run(
      "INSERT INTO workspaces(id,name,folder,created_at) VALUES('other-delete','Other',NULL,'now')",
    );
    api.store.run('UPDATE bots SET workspace_id=? WHERE id=?', 'other-delete', peer.id);
    expect(
      await executeBotManagement({ action: 'delete', botId: peer.id }, context(main), randomUUID()),
    ).toMatchObject({ ok: false, error: expect.stringContaining('another workspace') });
    api.store.run(
      'UPDATE bots SET workspace_id=?,created_by=? WHERE id=?',
      'default',
      main.id,
      peer.id,
    );
    const removed = await executeBotManagement(
      { action: 'delete', botId: child.id },
      context(main),
      randomUUID(),
    );
    expect(removed).toMatchObject({ ok: true, result: { deleted: true, botId: child.id } });
    expect((await request<Bot[]>('/bots')).data.map((item) => item.id)).toEqual(
      expect.arrayContaining([main.id, peer.id]),
    );
    expect((await request<Bot[]>('/bots')).data.map((item) => item.id)).not.toContain(child.id);
  });
  it('refuses to delete a bot while its response is active', async () => {
    const main = await bot(),
      child = await bot('Ada');
    await provider();
    mode = 'slow';
    const running = chat(child);
    await waitFor(async () =>
      expect(
        (await request<ChatMessage[]>(`/bots/${child.id}/messages`)).data.some(
          (item) => item.status === 'streaming',
        ),
      ).toBe(true),
    );
    const result = await executeBotManagement(
      { action: 'delete', botId: child.id },
      {
        bot: main,
        management: api.botManagement,
        signal: new AbortController().signal,
        onActivity() {},
      },
      randomUUID(),
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Stop this bot') });
    await request(`/bots/${child.id}/stop`, 'POST');
    await running;
  });

  it('assigns unused random mascots to AI-created bots without exposing mascots to the AI', async () => {
    const mascots = botAvatarIds.filter((avatar) => avatar !== 'mukai-logo');
    const main = (await request<Bot>('/bots', 'POST', { ...input(), avatar: mascots[0] })).data;
    await provider();
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const create = async (name: string) => {
      const result = await executeBotManagement(
        botManagementDefinition.inputSchema.parse({
          action: 'create',
          name,
          role: 'Researcher',
          instructions: 'Help with research.',
          avatar: 'mukai-logo',
        }),
        context,
        randomUUID(),
      );
      expect(result.ok).toBe(true);
      expect(result.result).not.toHaveProperty('avatar');
      return result.result as Omit<Bot, 'avatar'>;
    };
    expect(botManagementDefinition.description).not.toMatch(/avatar|mascot/);
    expect(
      botManagementDefinition.inputSchema.parse({ action: 'create', avatar: 'mukai-logo' }),
    ).not.toHaveProperty('avatar');
    const children = await Promise.all(
      mascots.slice(1).map((_, index) => create(`Helper ${index}`)),
    );
    const assigned = (await request<Bot[]>('/bots')).data.map((bot) => bot.avatar);
    expect(new Set(assigned).size).toBe(mascots.length);
    expect(assigned.sort()).toEqual([...mascots].sort());
    const overflow = await create('Extra helper');
    const saved = (await request<Bot[]>('/bots')).data.find((bot) => bot.id === overflow.id)!;
    expect(mascots).toContain(saved.avatar);
    const inspected = await executeBotManagement(
      { action: 'get', botId: saved.id },
      context,
      randomUUID(),
    );
    expect(inspected.result).not.toHaveProperty('avatar');
    const changed = await executeBotManagement(
      { action: 'update', botId: saved.id, name: 'Renamed helper' },
      context,
      randomUUID(),
    );
    expect(changed.result).not.toHaveProperty('avatar');
    expect((await request<Bot[]>('/bots')).data.find((bot) => bot.id === saved.id)?.avatar).toBe(
      saved.avatar,
    );
    const freed = (await request<Bot[]>('/bots')).data.find(
      (bot) => children.some((child) => child.id === bot.id) && bot.avatar !== saved.avatar,
    )!;
    expect((await request(`/bots/${freed.id}`, 'DELETE')).status).toBe(200);
    const replacement = await create('Replacement helper');
    expect(
      (await request<Bot[]>('/bots')).data.find((bot) => bot.id === replacement.id)?.avatar,
    ).toBe(freed.avatar);
  });

  it('persists new mascots on creation and edits and resolves saved legacy mascots to Mukai', async () => {
    const created = await request<Bot>('/bots', 'POST', {
      ...input(),
      avatar: 'muka-mascot-5-blue',
    });
    expect(created.status).toBe(201);
    expect(created.data.avatar).toBe('muka-mascot-5-blue');
    const updated = await request<Bot>(`/bots/${created.data.id}`, 'PUT', {
      ...input(),
      avatar: 'muka-mascot-2-orange',
    });
    expect(updated.status).toBe(200);
    expect(updated.data.avatar).toBe('muka-mascot-2-orange');
    expect((await request<Bot[]>('/bots')).data[0].avatar).toBe('muka-mascot-2-orange');
    api.store.run('UPDATE bots SET avatar=? WHERE id=?', 'atlas', created.data.id);
    expect((await request<Bot[]>('/bots')).data[0].avatar).toBe('mukai-logo');
  });

  it('offers web search without a folder, runs it in the SDK loop, records usage, and enforces revocation', async () => {
    const main = await bot();
    const child = await bot('Ada');
    const execute = vi.spyOn(WebSearchService.prototype, 'execute').mockResolvedValue({
      items: [
        {
          target: 'official docs',
          ok: true,
          provider: 'exa',
          fallback: false,
          sources: [
            {
              title: 'Docs',
              url: 'https://example.com/',
              text: 'Public documentation',
              truncated: false,
            },
          ],
        },
      ],
      partial: false,
    });
    expect(api.access.allowed(main, 'web_search')).toBe(true);
    expect(api.access.allowed(child, 'web_search')).toBe(true);
    const catalog = (await request<ToolInfo[]>('/tools')).data;
    expect(catalog.find((item) => item.id === 'web_search')).toMatchObject({
      available: true,
      actions: ['search', 'fetch'],
    });
    await provider();
    mode = 'web-search';
    await chat(child);
    expect(calls[0].tools.map((item) => item.function.name)).toContain('web_search');
    expect(calls[0].messages[0].content).toContain('Cite returned source URLs');
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Public documentation');
    expect(execute).toHaveBeenCalledTimes(1);
    const messages = (await request<ChatMessage[]>(`/bots/${child.id}/messages`)).data;
    expect(messages.flatMap((message) => message.activity || [])).toContainEqual(
      expect.objectContaining({
        tool: 'web_search',
        action: 'search',
        status: 'complete',
      }),
    );
    expect(
      (await request<ToolInfo[]>('/tools')).data.find((item) => item.id === 'web_search')?.counts
        .search,
    ).toBe(1);
    mode = 'web-revoke';
    await chat(main);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('not assigned web_search');
    mode = 'normal';
    await chat(main);
    expect(calls.at(-1)!.tools.map((item) => item.function.name)).not.toContain('web_search');
    const denied = await api.botManagement.create(main, { ...input('Nova'), role: 'Researcher' });
    expect(api.access.allowed(denied, 'web_search')).toBe(true);
  });
  it('requires roles in the API and AI tool, keeps the main role fixed, and supplies names/roles in prompts', async () => {
    for (const role of [undefined, '', '  ']) {
      expect((await request('/bots', 'POST', { ...input('Ada'), role })).status).toBe(400);
    }
    const main = await bot();
    await provider();
    expect(main.role).toBe('Main Bot/Orchestrator');
    expect(main).not.toHaveProperty('description');
    const changed = await request<Bot>(`/bots/${main.id}`, 'PUT', {
      ...input(),
      role: 'Code architect',
    });
    expect(changed.data.role).toBe('Main Bot/Orchestrator');
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const missing = await executeBotManagement(
      { action: 'create', name: 'Ada', instructions: 'Design code.' },
      context,
      randomUUID(),
    );
    expect(missing).toMatchObject({
      ok: false,
      error: 'Create requires name, role, and instructions.',
    });
    const result = await executeBotManagement(
      { action: 'create', name: 'Ada', role: 'Code architect', instructions: 'Design code.' },
      context,
      randomUUID(),
    );
    expect(result.ok).toBe(true);
    const child = result.result as Bot;
    expect(child).toMatchObject({ name: 'Ada', role: 'Code architect', createdBy: main.id });
    expect(api.botManagement.list(main)).toContainEqual(
      expect.objectContaining({ id: child.id, role: 'Code architect' }),
    );
    await chat(main);
    await chat(child);
    const inference = calls.filter((call) => call.stream);
    expect(inference[0].messages[0].content).toContain('short human or character names');
    expect(inference[1].messages[0].content).toContain('"role":"Code architect"');
    expect(api.store.all('PRAGMA table_info(bots)').map((row) => row.name)).not.toContain(
      'description',
    );
  });
  it('reports effective model capabilities in bot tool results without saving inherited values', async () => {
    const main = await bot();
    const models = [
      {
        id: 'media-model',
        name: 'Media model',
        supportsImages: true,
        supportsAudio: true,
        supportsVideo: true,
        contextWindowTokens: 512000,
        maxOutputTokens: 48000,
        reasoningEffort: 'provider-default',
      },
      {
        id: 'text-model',
        name: 'Text model',
        supportsImages: false,
        supportsAudio: false,
        supportsVideo: false,
        contextWindowTokens: 64000,
        maxOutputTokens: 4096,
      },
    ];
    const saved = await request<{ id: string }>('/providers', 'POST', {
      name: 'Media fixture',
      kind: 'compatible',
      baseUrl: `http://127.0.0.1:${(fixture.address() as { port: number }).port}/v1`,
      defaultModel: 'media-model',
      supportsImages: true,
      isDefault: true,
      apiKey: 'test-only-provider-secret',
      models,
    });
    expect(saved.status).toBe(201);
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const invoke = (value: Parameters<typeof executeBotManagement>[0]) =>
      executeBotManagement(value, context, randomUUID());
    const effective = {
      providerId: saved.data.id,
      providerName: 'Media fixture',
      model: 'media-model',
      supportsText: true,
      supportsImages: true,
      supportsAudio: true,
      supportsVideo: true,
      inputCapabilities: 'Text, images, audio, video',
      contextWindowTokens: 512000,
      maxOutputTokens: 48000,
      reasoningEffort: 'provider-default',
    };
    expect(await invoke({ action: 'get', botId: main.id })).toMatchObject({
      ok: true,
      result: effective,
    });
    const created = await invoke({
      action: 'create',
      name: 'Ada',
      role: 'Reviewer',
      instructions: 'Review the task.',
    });
    expect(created).toMatchObject({ ok: true, result: effective });
    const child = created.result as { id: string };
    expect(
      await invoke({ action: 'update', botId: child.id, role: 'Media reviewer' }),
    ).toMatchObject({
      ok: true,
      result: { ...effective, role: 'Media reviewer' },
    });
    // Tool projections must not turn inherited defaults into saved overrides on update.
    expect((await request<Bot[]>('/bots')).data.find((bot) => bot.id === child.id)).toMatchObject({
      providerId: null,
      model: null,
      supportsImages: null,
      contextWindowTokens: null,
      maxOutputTokens: null,
      reasoningEffort: null,
    });
    expect(
      (
        await request(`/bots/${child.id}/model`, 'PUT', {
          providerId: saved.data.id,
          model: 'text-model',
          supportsImages: null,
        })
      ).status,
    ).toBe(200);
    const listed = await invoke({ action: 'list' });
    expect(listed).toMatchObject({
      ok: true,
      result: expect.arrayContaining([
        expect.objectContaining({ id: main.id, ...effective }),
        expect.objectContaining({
          id: child.id,
          model: 'text-model',
          supportsImages: false,
          supportsAudio: false,
          supportsVideo: false,
          inputCapabilities: 'Text only',
          contextWindowTokens: 64000,
          maxOutputTokens: 4096,
        }),
      ]),
    });
    const inspected = await invoke({ action: 'get', botId: child.id });
    expect(inspected).toMatchObject({ ok: true, result: { supportsImages: false } });
    expect(inspected.result).not.toHaveProperty('avatar');
    expect(JSON.stringify([listed, inspected, created])).not.toMatch(
      /test-only-provider-secret|encryptedKey|baseUrl/,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('media-model');
    expect(calls[0].stream).not.toBe(true);
  });
  it('keeps bot inspection available without a configured provider and labels capabilities unknown', async () => {
    const main = await bot();
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const inspected = await executeBotManagement(
      { action: 'get', botId: main.id },
      context,
      randomUUID(),
    );
    expect(inspected).toMatchObject({
      ok: true,
      result: {
        model: 'Not configured',
        providerName: 'Not configured',
        supportsImages: 'unknown',
        supportsAudio: 'unknown',
        supportsVideo: 'unknown',
        contextWindowTokens: 'unknown',
        maxOutputTokens: 'unknown',
      },
    });
    expect(api.botManagement.list(main)).toContainEqual(
      expect.objectContaining({ id: main.id, supportsImages: 'unknown' }),
    );
    expect(
      await executeBotManagement(
        { action: 'create', name: 'Ada', role: 'Reviewer', instructions: 'Review.' },
        context,
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('Configure a provider') });
    expect((await request<Bot[]>('/bots')).data).toHaveLength(1);
  });
  it('discovers saved models read-only with distinct selection IDs for duplicate model names', async () => {
    const main = await bot(),
      child = await bot('Ada');
    await modelProvider('First provider', '/first');
    await modelProvider('Second provider', '/second', false);
    const before = (await request<ProviderSettings[]>('/providers')).data;
    const context = {
      bot: child,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const listed = await executeBotManagement({ action: 'list_models' }, context, randomUUID());
    expect(listed.ok).toBe(true);
    const entries = listed.result as { modelId: string; model: string; providerName: string }[];
    expect(entries).toHaveLength(4);
    expect(new Set(entries.map((model) => model.modelId)).size).toBe(4);
    const duplicates = entries.filter((model) => model.model === 'media-model');
    expect(duplicates).toHaveLength(2);
    const inspected = await executeBotManagement(
      { action: 'get_model', modelId: duplicates[0].modelId },
      context,
      randomUUID(),
    );
    expect(inspected).toMatchObject({
      ok: true,
      result: {
        modelId: duplicates[0].modelId,
        model: 'media-model',
        inputCapabilities: 'Text, images, audio, video',
        contextWindowTokens: 512000,
        maxOutputTokens: 48000,
      },
    });
    expect(api.botManagement.listModels(main)).toEqual(entries);
    expect((await request<ProviderSettings[]>('/providers')).data).toEqual(before);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(listed)).not.toMatch(/catalog-test-secret|encryptedKey|baseUrl/);
    expect(
      await executeBotManagement(
        { action: 'get_model', modelId: 'media-model' },
        context,
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('list_models') });
    expect(botManagementDefinition.inputSchema.safeParse({ action: 'get_model' }).success).toBe(
      false,
    );
    expect(
      botManagementDefinition.inputSchema.safeParse({
        action: 'update',
        botId: main.id,
        modelId: duplicates[0].modelId,
      }).success,
    ).toBe(true);
    expect(
      botManagementDefinition.inputSchema.safeParse({
        action: 'list',
        modelId: duplicates[0].modelId,
      }).success,
    ).toBe(false);
  });
  it('tests the selected provider and nondefault model before creating a bot that uses them', async () => {
    const main = await bot();
    await modelProvider('First provider', '/first');
    const selectedProvider = await modelProvider('Second provider', '/second', false);
    const selected = api.botManagement
      .listModels(main)
      .find((model) => model.providerName === 'Second provider' && model.model === 'media-model')!;
    const result = await executeBotManagement(
      {
        action: 'create',
        name: 'Vision reviewer',
        role: 'Reviewer',
        instructions: 'Review images.',
        modelId: selected.modelId,
      },
      {
        bot: main,
        management: api.botManagement,
        signal: new AbortController().signal,
        onActivity() {},
      },
      randomUUID(),
    );
    expect(result).toMatchObject({
      ok: true,
      result: { providerId: selectedProvider.id, model: 'media-model', supportsImages: true },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: 'media-model' });
    expect(calls[0].stream).not.toBe(true);
    expect(requestPaths).toEqual(['/second/v1/chat/completions']);
    const child = (await request<Bot[]>('/bots')).data.find(
      (bot) => bot.id === (result.result as { id: string }).id,
    )!;
    expect(child).toMatchObject({
      providerId: selectedProvider.id,
      model: 'media-model',
      supportsImages: null,
      contextWindowTokens: null,
      maxOutputTokens: null,
    });
    await chat(child);
    expect(calls.at(-1)).toMatchObject({ model: 'media-model', stream: true });
    expect(requestPaths.at(-1)).toBe('/second/v1/chat/completions');
    expect(
      (await request<ProviderSettings[]>('/providers')).data.find(
        (provider) => provider.id === selectedProvider.id,
      )?.defaultModel,
    ).toBe('text-default');
  });
  it('changes an existing bot’s model after testing it and continues its saved conversation', async () => {
    const main = await bot();
    const oldProvider = await modelProvider('Old provider', '/old');
    const nextProvider = await modelProvider('Next provider', '/next', false);
    const child = (
      await request<Bot>('/bots', 'POST', {
        ...input('Iris'),
        providerId: oldProvider.id,
        model: 'text-default',
        supportsImages: false,
        contextWindowTokens: 8192,
        maxOutputTokens: 512,
        reasoningEffort: 'provider-default',
      })
    ).data;
    await chat(child);
    const history = (await request<ChatMessage[]>(`/bots/${child.id}/messages`)).data;
    const selected = api.botManagement
      .listModels(main)
      .find((model) => model.providerName === 'Next provider' && model.model === 'media-model')!;
    const changed = await executeBotManagement(
      botManagementDefinition.inputSchema.parse({
        action: 'update',
        botId: child.id,
        modelId: selected.modelId,
        role: 'Image reviewer',
      }),
      {
        bot: main,
        management: api.botManagement,
        signal: new AbortController().signal,
        onActivity() {},
      },
      randomUUID(),
    );
    expect(changed).toMatchObject({
      ok: true,
      result: {
        id: child.id,
        name: 'Iris',
        role: 'Image reviewer',
        createdAt: child.createdAt,
        createdBy: child.createdBy,
        providerId: nextProvider.id,
        model: 'media-model',
        supportsImages: true,
        supportsAudio: true,
        supportsVideo: true,
        contextWindowTokens: 512000,
        maxOutputTokens: 48000,
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ model: 'media-model' });
    expect(calls[1].stream).not.toBe(true);
    expect(requestPaths[1]).toBe('/next/v1/chat/completions');
    const saved = (await request<Bot[]>('/bots')).data.find((bot) => bot.id === child.id)!;
    expect(saved).toMatchObject({
      avatar: child.avatar,
      supportsImages: null,
      contextWindowTokens: null,
      maxOutputTokens: null,
      reasoningEffort: null,
    });
    expect((await request<ChatMessage[]>(`/bots/${child.id}/messages`)).data).toEqual(history);
    await chat(child);
    expect(calls.at(-1)).toMatchObject({ model: 'media-model', stream: true });
    expect(calls.at(-1)!.messages).toContainEqual(
      expect.objectContaining({ role: 'assistant', content: history[1].content }),
    );
    expect(
      (await request<ChatMessage[]>(`/bots/${child.id}/messages`)).data.slice(0, history.length),
    ).toEqual(history);
  });
  it('leaves all bot settings and assignments intact when a model update fails', async () => {
    const main = await bot();
    await modelProvider('Models', '/models');
    const child = await api.botManagement.create(main, input('Ada'));
    const before = api.botManagement.get(main, child.id);
    const assignments = api.access.list('default');
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const update = (modelId: string) =>
      executeBotManagement(
        {
          action: 'update',
          botId: child.id,
          modelId,
          name: 'Should not save',
          instructions: 'Should not save',
          toolIds: [],
        },
        context,
        randomUUID(),
      );
    expect(await update('missing-selection')).toMatchObject({
      ok: false,
      error: expect.stringContaining('list_models'),
    });
    expect(calls).toHaveLength(0);
    mode = 'probe-fail';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const selected = api.botManagement
      .listModels(main)
      .find((model) => model.model === 'media-model')!;
    expect(await update(selected.modelId)).toMatchObject({ ok: false, error: expect.any(String) });
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('media-model');
    expect(api.botManagement.get(main, child.id)).toEqual(before);
    expect(api.access.list('default')).toEqual(assignments);
  });
  it('cancels model updates without saving and refuses to change a busy bot', async () => {
    const main = await bot(),
      child = await bot('Ada');
    await modelProvider('Models', '/models');
    const selected = api.botManagement
      .listModels(main)
      .find((model) => model.model === 'media-model')!;
    const before = api.botManagement.get(main, child.id);
    mode = 'probe-slow';
    const controller = new AbortController();
    const pending = executeBotManagement(
      { action: 'update', botId: child.id, modelId: selected.modelId, role: 'Should not save' },
      { bot: main, management: api.botManagement, signal: controller.signal, onActivity() {} },
      randomUUID(),
    );
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(api.botManagement.get(main, child.id)).toEqual(before);
    controller.abort();
    await rejected;
    expect(api.botManagement.get(main, child.id)).toEqual(before);
    mode = 'slow';
    const running = chat(child);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(
      await executeBotManagement(
        { action: 'update', botId: child.id, modelId: selected.modelId },
        {
          bot: main,
          management: api.botManagement,
          signal: new AbortController().signal,
          onActivity() {},
        },
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('Stop this bot') });
    expect(calls).toHaveLength(2);
    expect(api.botManagement.get(main, child.id)).toEqual(before);
    await request(`/bots/${child.id}/stop`, 'POST');
    await running;
  });
  it('uses the creator’s current model when modelId is omitted, even with a stale caller snapshot', async () => {
    const main = await bot();
    const saved = await modelProvider('Selected provider', '/selected');
    expect(
      (
        await request(`/bots/${main.id}/model`, 'PUT', {
          providerId: saved.id,
          model: 'media-model',
          supportsImages: null,
        })
      ).status,
    ).toBe(200);
    const result = await executeBotManagement(
      { action: 'create', name: 'Ada', role: 'Reviewer', instructions: 'Review images.' },
      {
        bot: main,
        management: api.botManagement,
        signal: new AbortController().signal,
        onActivity() {},
      },
      randomUUID(),
    );
    expect(result).toMatchObject({
      ok: true,
      result: { providerId: saved.id, model: 'media-model' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('media-model');
    expect(botManagementDefinition.description).toContain(
      'Creating without modelId defaults to the creator’s current model.',
    );
  });
  it('returns model-selection and connection errors without creating a bot', async () => {
    const main = await bot();
    await modelProvider('Models', '/models');
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const create = (modelId?: string) =>
      executeBotManagement(
        { action: 'create', name: 'Ada', role: 'Reviewer', instructions: 'Review.', modelId },
        context,
        randomUUID(),
      );
    expect(await create('not-a-selection')).toMatchObject({
      ok: false,
      error: expect.stringContaining('list_models'),
    });
    expect(calls).toHaveLength(0);
    mode = 'probe-fail';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const selected = api.botManagement
      .listModels(main)
      .find((model) => model.model === 'media-model')!;
    const failed = await create(selected.modelId);
    expect(failed).toMatchObject({ ok: false, error: expect.any(String) });
    expect(JSON.stringify(failed)).not.toContain('catalog-test-secret');
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('media-model');
    expect((await request<Bot[]>('/bots')).data.map((bot) => bot.id)).toEqual([main.id]);
    expect(api.store.all('SELECT * FROM bot_tool_assignments')).toHaveLength(0);
  });
  it('does not save a bot when its connection test is cancelled', async () => {
    const main = await bot();
    await modelProvider('Models', '/models');
    mode = 'probe-slow';
    const controller = new AbortController();
    const pending = executeBotManagement(
      { action: 'create', name: 'Ada', role: 'Reviewer', instructions: 'Review.' },
      { bot: main, management: api.botManagement, signal: controller.signal, onActivity() {} },
      randomUUID(),
    );
    // Attach the rejection handler before aborting the provider request.
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect((await request<Bot[]>('/bots')).data).toHaveLength(1);
    controller.abort();
    await rejected;
    expect((await request<Bot[]>('/bots')).data.map((bot) => bot.id)).toEqual([main.id]);
  });
  it('uses the bot’s selected model on actual inference, resets old model limits, and preserves its other fields', async () => {
    const main = await bot(),
      child = await bot('Ada');
    await provider();
    await chat(main);
    expect(calls.at(-1)!.model).toBe('test');
    const selected = await request<Bot>(`/bots/${main.id}/model`, 'PUT', {
      providerId: null,
      model: 'architect-model',
      contextWindowTokens: 65536,
      supportsImages: false,
      name: 'Ignored',
      role: 'Ignored',
    });
    expect(selected.status).toBe(200);
    expect(selected.data).toMatchObject({
      name: 'Mukai',
      role: 'Main Bot/Orchestrator',
      model: 'architect-model',
      contextWindowTokens: null,
    });
    await chat(selected.data);
    expect(calls.at(-1)!.model).toBe('architect-model');
    await chat(child);
    expect(calls.at(-1)!.model).toBe('test');
    const next = await request<Bot>(`/bots/${main.id}/model`, 'PUT', {
      providerId: null,
      model: 'another-model',
      supportsImages: null,
    });
    expect(next.data.contextWindowTokens).toBeNull();
    await chat(next.data);
    expect(calls.at(-1)!.model).toBe('another-model');
    const reset = await request<Bot>(`/bots/${main.id}/model`, 'PUT', {
      providerId: null,
      model: null,
      supportsImages: null,
    });
    await chat(reset.data);
    expect(calls.at(-1)!.model).toBe('test');
    expect((await request<{ defaultModel: string }[]>('/providers')).data[0].defaultModel).toBe(
      'test',
    );
    mode = 'slow';
    const pending = chat(main);
    await waitFor(() => expect(calls).toHaveLength(6));
    expect(
      (
        await request(`/bots/${main.id}/model`, 'PUT', {
          providerId: null,
          model: 'blocked-change',
          supportsImages: null,
        })
      ).status,
    ).toBe(409);
    await request(`/bots/${main.id}/stop`, 'POST');
    await pending;
  });
  it('starts every workspace empty, creates its main bot without a provider, and keeps hierarchy on edits', async () => {
    expect((await request<Bot[]>('/bots')).data).toEqual([]);
    mkdirSync(join(root, 'project'));
    const workspace = (
      await request<{ id: string }>('/workspaces', 'POST', {
        name: 'Project',
        folder: join(root, 'project'),
      })
    ).data;
    expect((await request<Bot[]>(`/bots?workspaceId=${workspace.id}`)).data).toEqual([]);
    const main = await bot(),
      child = await bot('Scout'),
      other = await bot('Atlas', workspace.id);
    expect(main).toMatchObject({ isMain: true, createdBy: null, providerId: null });
    expect(child).toMatchObject({ isMain: false, createdBy: main.id });
    expect(other).toMatchObject({ isMain: true, createdBy: null });
    const edited = await request<Bot>(`/bots/${child.id}`, 'PUT', {
      ...input('New name'),
      isMain: true,
      createdBy: null,
    });
    expect(edited.data).toMatchObject({ isMain: false, createdBy: main.id });
    expect((await request(`/bots/${main.id}`, 'DELETE')).status).toBe(409);
    const send = await request<{ error: string }>(`/bots/${main.id}/chat`, 'POST', {
      requestId: randomUUID(),
      text: 'Hello',
      attachmentIds: [],
    });
    expect(send.status).toBe(400);
    expect(send.data.error).toContain('provider');
    expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data).toEqual([]);
  });
  it('offers all tools to the main bot and ordinary tools to children, with live assignment enforcement', async () => {
    const main = await bot(),
      child = await bot('Scout');
    expect(api.memory.settings(main.workspaceId).enabled).toBe(false);
    api.memory.saveSettings(main.workspaceId, {
      ...api.memory.settings(main.workspaceId),
      enabled: true,
    });
    await provider();
    await chat(main);
    await chat(child);
    const names = (index: number) => calls[index].tools.map((item) => item.function.name);
    expect(names(0)).toEqual(
      expect.arrayContaining([
        'manage_pursuit',
        'manage_bot',
        'memory',
        'browser',
        'register_custom_tool',
        'skills',
        'register_custom_route',
      ]),
    );
    expect(names(1)).toContain('manage_pursuit');
    expect(names(1)).toContain('manage_bot');
    expect(
      calls[0].tools.find((tool) => tool.function.name === 'manage_bot')!.function.parameters
        .properties.action!.enum,
    ).toEqual([
      'create',
      'update',
      'delete',
      'list',
      'get',
      'list_models',
      'get_model',
      'send_message',
      'steer',
      'get_last_message',
      'stop_message',
    ]);
    expect(
      calls[1].tools.find((tool) => tool.function.name === 'manage_bot')!.function.parameters
        .properties.action!.enum,
    ).toEqual([
      'list',
      'get',
      'list_models',
      'get_model',
      'send_message',
      'steer',
      'get_last_message',
    ]);
    for (const target of [main, child])
      expect(
        (
          await request('/tools/assignments', 'PUT', {
            botId: target.id,
            toolId: 'manage_bot',
            enabled: false,
          })
        ).status,
      ).toBe(400);
    expect(names(1)).toEqual(
      expect.arrayContaining(['memory', 'browser', 'skills', 'register_custom_route']),
    );
    expect(
      (
        await request('/tools/assignments', 'PUT', {
          botId: child.id,
          toolId: 'manage_pursuit',
          enabled: true,
        })
      ).status,
    ).toBe(200);
    await chat(child);
    expect(names(2)).toContain('manage_pursuit');
    expect(
      (
        await request('/tools/assignments', 'PUT', {
          botId: child.id,
          toolId: 'manage_bot',
          enabled: true,
        })
      ).status,
    ).toBe(200);
    await chat(child);
    expect(names(3)).toContain('manage_bot');
    const execute = vi.spyOn(api.browsers, 'execute');
    mode = 'revoke';
    await chat(main);
    expect(execute).not.toHaveBeenCalled();
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('not assigned browser');
  });
  it('scopes assignments to the workspace, shares skills/routes, and persists overrides', async () => {
    const main = await bot(),
      child = await bot('Scout');
    mkdirSync(join(root, 'project'));
    const workspace = (
      await request<{ id: string }>('/workspaces', 'POST', {
        name: 'Other',
        folder: join(root, 'project'),
      })
    ).data;
    const foreign = await bot('Other', workspace.id);
    expect(
      (
        await request('/tools/assignments', 'PUT', {
          botId: foreign.id,
          toolId: 'browser',
          enabled: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request('/tools/assignments', 'PUT', {
          botId: child.id,
          toolId: 'skills',
          enabled: false,
        })
      ).status,
    ).toBe(400);
    expect(api.access.allowed(child, 'skills')).toBe(true);
    expect(api.access.allowed(child, 'register_custom_route')).toBe(true);
    api.store.run('INSERT INTO bot_tool_assignments VALUES(?,?,?)', child.id, 'manage_bot', 0);
    api.store.run('INSERT INTO bot_tool_assignments VALUES(?,?,?)', main.id, 'manage_bot', 0);
    expect(api.access.allowed(child, 'manage_bot')).toBe(true);
    expect(api.access.allowed(main, 'manage_bot')).toBe(true);
    api.access.set('default', main.id, 'terminal', false);
    expect(api.access.allowed(main, 'process')).toBe(false);
    await api.shutdown();
    await new Promise<void>((resolve) => api.server.close(() => resolve()));
    api = await startApiServer(0, {
      dataDir: join(root, 'data'),
      memoryExtractor: async () => ({ facts: [] }),
    });
    expect(api.access.allowed(child, 'manage_bot')).toBe(true);
    expect(api.access.allowed(main, 'process')).toBe(false);
    expect((await request<Bot[]>('/bots')).data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: child.id, createdBy: main.id })]),
    );
  });
  it('shares custom tools by default while respecting explicit assignments by stable registration ID', async () => {
    const main = await bot(),
      child = await bot('Scout');
    mkdirSync(join(root, 'project'));
    await request('/workspaces/default', 'PUT', { name: 'Project', folder: join(root, 'project') });
    writeFileSync(
      join(root, 'project', 'echo.ts'),
      `export default {name:'echo',description:'Echo a value',inputSchema:{type:'object',properties:{}},execute:()=>({ok:true})};`,
    );
    const registration = await api.capabilities.manage('default', main.id, 'tool', {
      operation: 'register',
      modulePath: 'echo.ts',
      permissionMode: 'auto_approve',
    });
    const id = 'custom:' + (registration as { id: string }).id;
    expect(api.access.allowed(main, id)).toBe(true);
    expect(api.access.allowed(child, id)).toBe(true);
    await provider();
    await chat(child);
    expect(calls[0].tools.map((item) => item.function.name)).toContain('echo');
    api.access.set('default', child.id, id, false);
    await chat(child);
    expect(calls[1].tools.map((item) => item.function.name)).not.toContain('echo');
    expect(api.access.list('default')).toContainEqual({
      botId: child.id,
      toolId: id,
      enabled: false,
    });
  });
  it('gives new and existing bots custom tools regardless of creation order and supports precise main-only updates', async () => {
    const main = await bot();
    await provider();
    mkdirSync(join(root, 'project'));
    await request('/workspaces/default', 'PUT', {
      name: 'Shared tools',
      folder: join(root, 'project'),
    });
    const register = async (name: string) => {
      writeFileSync(
        join(root, 'project', name + '.ts'),
        `export default {name:'${name}',description:'Shared helper',inputSchema:{type:'object',properties:{}},execute:()=>({ok:true})};`,
      );
      const result = await api.capabilities.manage('default', main.id, 'tool', {
        operation: 'register',
        modulePath: name + '.ts',
        permissionMode: 'auto_approve',
      });
      return 'custom:' + (result as { id: string }).id;
    };
    const before = await register('before');
    const child = await api.botManagement.create(main, input('Ada'));
    const after = await register('after');
    for (const id of [before, after, 'browser', 'terminal', 'manage_pursuit'])
      expect(api.access.allowed(child, id)).toBe(true);
    expect(api.store.all('SELECT * FROM bot_tool_assignments WHERE bot_id=?', child.id)).toEqual(
      [],
    );
    await api.botManagement.update(main, child.id, { removeToolIds: ['browser', before] });
    expect(api.access.allowed(child, 'browser')).toBe(false);
    expect(api.access.allowed(child, before)).toBe(false);
    expect(api.access.allowed(child, after)).toBe(true);
    expect(api.access.allowed(child, 'terminal')).toBe(true);
    await api.botManagement.update(main, child.id, { addToolIds: ['browser'] });
    expect(api.access.allowed(child, 'browser')).toBe(true);
    expect(api.access.allowed(child, before)).toBe(false);
    const described = api.botManagement.describe(api.botManagement.get(main, child.id));
    expect(described.tools).toContainEqual({ id: before, name: 'before', enabled: false });
    expect(described.tools).toContainEqual({ id: after, name: 'after', enabled: true });
    await expect(
      api.botManagement.update(child, main.id, { removeToolIds: ['terminal'] }),
    ).rejects.toThrow('Only the workspace main bot');
    await expect(
      api.botManagement.update(main, child.id, {
        name: 'Must not save',
        removeToolIds: ['manage_bot'],
      }),
    ).rejects.toThrow('Bots access');
    await expect(
      api.botManagement.update(main, child.id, {
        addToolIds: ['browser'],
        removeToolIds: ['browser'],
      }),
    ).rejects.toThrow('both');
    expect(api.botManagement.get(main, child.id).name).toBe('Ada');
    expect(api.access.allowed(child, 'browser')).toBe(true);
    expect(
      botManagementDefinition.inputSchema.safeParse({
        action: 'create',
        name: 'Invalid',
        role: 'Helper',
        instructions: 'Help',
        toolIds: [],
      }).success,
    ).toBe(false);
  });

  it('creates bots with all tools and accepts process as the terminal assignment alias on updates', async () => {
    const main = await bot();
    const child = await api.botManagement.create(main, input('VM helper'));
    expect(api.access.allowed(child, 'terminal')).toBe(true);
    expect(api.access.allowed(child, 'process')).toBe(true);
    expect(api.access.allowed(child, 'browser')).toBe(true);
    await api.botManagement.update(main, child.id, { toolIds: ['terminal', 'process'] });
    expect(api.access.allowed(child, 'browser')).toBe(false);
    const aliasOnly = await api.botManagement.create(main, input('Process helper'));
    expect(api.access.allowed(aliasOnly, 'terminal')).toBe(true);
    expect(api.access.allowed(aliasOnly, 'process')).toBe(true);
    expect(api.access.set('default', child.id, 'process', false)).toEqual({
      botId: child.id,
      toolId: 'terminal',
      enabled: false,
    });
    expect(api.access.allowed(child, 'terminal')).toBe(false);
    expect(api.access.allowed(child, 'process')).toBe(false);
    api.access.set('default', main.id, 'terminal', false);
    await expect(
      api.botManagement.update(main, child.id, { addToolIds: ['process'] }),
    ).rejects.toThrow('cannot grant');
    await expect(
      api.botManagement.update(main, child.id, { addToolIds: ['unknown-tool'] }),
    ).rejects.toThrow('Choose a workspace');
  });
  it('reserves creation and updates for the main bot, bounds grants, and requires Bots access', async () => {
    const main = await bot(),
      peer = await bot('Peer');
    await provider();
    expect(() => api.access.set('default', peer.id, 'manage_bot', false)).toThrow(
      'Bots access is required',
    );
    await expect(api.botManagement.create(peer, input('Denied'))).rejects.toThrow(
      'Only the workspace main bot',
    );
    api.access.set('default', main.id, 'terminal', false);
    await expect(
      api.botManagement.update(main, peer.id, { addToolIds: ['terminal'] }),
    ).rejects.toThrow('cannot grant');
    const result = await executeBotManagement(
      {
        action: 'create',
        name: 'Researcher',
        role: 'Researcher',
        instructions: 'Research the task.',
      },
      {
        bot: main,
        management: api.botManagement,
        signal: new AbortController().signal,
        onActivity() {},
      },
      randomUUID(),
    );
    expect(result.ok).toBe(true);
    const child = result.result as Bot;
    expect(child).toMatchObject({ createdBy: main.id, isMain: false });
    expect(api.access.allowed(child, 'manage_bot')).toBe(true);
    expect(api.access.allowed(child, 'memory')).toBe(true);
    await expect(api.botManagement.create(child, input('Helper'))).rejects.toThrow(
      'Only the workspace main bot',
    );
    await expect(api.botManagement.update(child, peer.id, { name: 'Renamed' })).rejects.toThrow(
      'Only the workspace main bot',
    );
    expect(api.botManagement.get(child, peer.id).id).toBe(peer.id);
    const updated = await api.botManagement.update(main, child.id, {
      name: 'Ada',
      role: 'Research specialist',
      toolIds: [],
    });
    expect(updated).toMatchObject({
      name: 'Ada',
      role: 'Research specialist',
      isMain: false,
      createdBy: main.id,
    });
    expect(api.access.allowed(updated, 'browser')).toBe(false);
    expect(api.access.allowed(updated, 'manage_bot')).toBe(true);
    expect((await request<Bot[]>('/bots')).data).toHaveLength(3);
    await expect(
      api.botManagement.sendMessage(child, child.id, 'Work', new AbortController().signal),
    ).rejects.toThrow('yourself');
    expect(api.botManagement.requireMessageTarget(child, main.id).id).toBe(main.id);
  });
  it('sends real child work through the SDK tool and returns its saved response to the caller', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Researcher'));
    delegatedId = child.id;
    mode = 'delegate';
    await chat(main);
    const childCall = calls.find((call) =>
      call.messages.some((item) =>
        item.content?.includes('This message is coming from another bot'),
      ),
    )!;
    expect(JSON.stringify(childCall.messages)).toContain('Review the notes.');
    expect(
      childCall.tools.find((tool) => tool.function.name === 'manage_bot')!.function.parameters
        .properties.action!.enum,
    ).toEqual([
      'list',
      'get',
      'list_models',
      'get_model',
      'send_message',
      'steer',
      'get_last_message',
    ]);
    expect(JSON.stringify(childCall.messages)).toContain(
      'You cannot spawn or send_message the bot that spawned this run',
    );
    expect(JSON.stringify(childCall.messages)).toContain(main.name);
    expect(JSON.stringify(childCall.messages)).toContain(main.role);
    expect(JSON.stringify(childCall.messages)).toContain('final reply will be sent directly back');
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Reviewed the notes successfully.');
    const conversations = (await request<Conversation[]>('/conversations?kind=bot')).data;
    expect(conversations).toHaveLength(1);
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain(conversations[0].id);
    const saved = (await request<ChatMessage[]>(`/conversations/${conversations[0].id}/messages`))
      .data;
    expect(saved[0]).toMatchObject({
      botId: main.id,
      authorName: main.name,
      content: 'Review the notes.',
    });
    expect(saved.at(-1)).toMatchObject({
      status: 'complete',
      content: 'Reviewed the notes successfully.',
    });
  });
  it('requires an explicit send mode and validates the latest-reply action', async () => {
    const main = await bot(),
      child = await bot('Ada');
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    expect(
      botManagementDefinition.inputSchema.safeParse({
        action: 'send_message',
        botId: child.id,
        message: 'Work',
      }).success,
    ).toBe(false);
    expect(
      await executeBotManagement(
        { action: 'send_message', botId: child.id, message: 'Work' },
        context,
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('mode') });
    expect(
      await executeBotManagement(
        { action: 'get_last_message', botId: child.id },
        context,
        randomUUID(),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('conversationId') });
    expect((await request<Conversation[]>('/conversations?kind=bot')).data).toHaveLength(0);
  });
  it('dispatches without blocking tools, holds completion, and incorporates the child result', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-slow';
    let completed = false;
    const pending = chat(main).then(() => {
      completed = true;
    });
    await waitFor(() => expect(calls).toHaveLength(3));
    const conversations = (await request<Conversation[]>('/conversations?kind=bot')).data;
    expect(conversations).toHaveLength(1);
    const conversationId = conversations[0].id;
    const latest = api.botManagement.getLastMessage(main, child.id, conversationId);
    expect(latest).toMatchObject({ botId: child.id, conversationId, status: 'streaming' });
    expect(latest.requestId).toBeTruthy();
    expect(conversations[0].isWorking).toBe(true);
    const parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(parent.status).toBe('streaming');
    expect(parent.activity).toContainEqual(
      expect.objectContaining({ action: 'wait_for_bots', status: 'running' }),
    );
    expect(completed).toBe(false);
    const saved = api.store.get(
      'SELECT * FROM bot_delegations WHERE parent_message_id=?',
      parent.id,
    )!;
    expect(saved.state).toBe('waiting');
    heldChildren[0]('Verified child finding: blueberry.');
    await pending;
    expect(calls).toHaveLength(4);
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Verified child finding: blueberry.');
    const finished = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(finished.status).toBe('complete');
    expect(finished.activity?.filter((item) => item.action === 'receive_message')).toHaveLength(1);
    expect(finished.activity?.[0].delegation).toMatchObject({
      status: 'complete',
      mode: 'fire_and_forget',
      avatar: child.avatar,
    });
    expect(
      api.store.get(
        'SELECT state,delivered FROM bot_delegations WHERE parent_message_id=?',
        parent.id,
      ),
    ).toEqual({ state: 'complete', delivered: 1 });
    const replay = await api.botManagement.sendMessage(
      main,
      child.id,
      'Review the notes.',
      new AbortController().signal,
      conversationId,
      {
        parentMessageId: parent.id,
        toolCallId: 'send-message-call',
        onStarted() {},
      },
      'fire_and_forget',
    );
    expect(replay.requestId).toBe(latest.requestId);
    expect(
      (await request<ChatMessage[]>(`/conversations/${conversationId}/messages`)).data,
    ).toHaveLength(2);
    expect(api.botManagement.getLastMessage(main, child.id, conversationId).status).toBe(
      'complete',
    );
    mode = 'normal';
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    const result = await executeBotManagement(
      {
        action: 'send_message',
        botId: child.id,
        conversationId,
        message: 'Finish the review.',
        mode: 'wait',
      },
      context,
      randomUUID(),
    );
    expect(result).toMatchObject({
      ok: true,
      result: { status: 'complete', response: 'Reviewed the notes successfully.' },
    });
    expect(
      await executeBotManagement(
        { action: 'get_last_message', botId: child.id, conversationId },
        context,
        randomUUID(),
      ),
    ).toMatchObject(result);
    expect(api.botManagement.getLastMessage(main, child.id, conversationId).requestId).not.toBe(
      latest.requestId,
    );
    const other = await bot('Other');
    expect(() => api.botManagement.getLastMessage(other, child.id, conversationId)).toThrow(
      'between you and the target',
    );
    expect(() => api.botManagement.getLastMessage(main, child.id, 'bot-' + child.id)).toThrow(
      'between you and the target',
    );
  });
  it('executes stop_message inside the real model tool loop and incorporates the stopped worker result', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-stop';
    await chat(main);
    const parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(parent.status).toBe('complete');
    expect(parent.activity).toContainEqual(
      expect.objectContaining({ tool: 'manage_bot', action: 'stop_message', status: 'complete' }),
    );
    const reply = calls
      .flatMap((call) => call.messages)
      .find((message) => message.tool_call_id === 'stop-worker');
    expect(JSON.parse(reply!.content)).toMatchObject({
      ok: true,
      result: { stopped: true, status: 'stopped' },
    });
    expect(
      parent.activity?.find((item) => item.action === 'send_message')?.delegation?.status,
    ).toBe('stopped');
    expect(api.store.all("SELECT * FROM bot_delegations WHERE state='waiting'")).toEqual([]);
  });

  it('stops a dispatched bot waiting for a human answer without leaving an approval or blocked parent', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-approval';
    const parent = chat(main);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    const conversationId = (await request<Conversation[]>('/conversations?kind=bot')).data[0].id;
    const receipt = api.botManagement.getLastMessage(main, child.id, conversationId);
    expect(
      await api.botManagement.stopMessage(main, child.id, conversationId, receipt.requestId!),
    ).toMatchObject({ stopped: true, status: 'stopped' });
    await parent;
    expect((await request<ApprovalState>('/approvals')).data.pending).toEqual([]);
    expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
      'complete',
    );
  });

  it('stops an exact dispatched run through Bots and leaves a newer response untouched', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-slow';
    const parent = chat(main);
    await waitFor(() => expect(calls).toHaveLength(3));
    const conversations = (await request<Conversation[]>('/conversations?kind=bot')).data;
    const conversationId = conversations[0].id;
    const receipt = api.botManagement.getLastMessage(main, child.id, conversationId);
    const context = {
      bot: main,
      management: api.botManagement,
      signal: new AbortController().signal,
      onActivity() {},
    };
    await expect(
      api.botManagement.stopMessage(child, main.id, conversationId, receipt.requestId!),
    ).rejects.toThrow('Only the workspace main bot');
    await expect(
      api.botManagement.stopMessage(main, child.id, conversationId, randomUUID()),
    ).rejects.toThrow('No send_message dispatch');
    mkdirSync(join(root, 'foreign'));
    const foreignWorkspace = (
      await request<{ id: string }>('/workspaces', 'POST', {
        name: 'Foreign',
        folder: join(root, 'foreign'),
      })
    ).data;
    const foreign = await bot('Foreign bot', foreignWorkspace.id);
    await expect(
      api.botManagement.stopMessage(main, foreign.id, conversationId, receipt.requestId!),
    ).rejects.toThrow('workspace');
    const stopped = await executeBotManagement(
      { action: 'stop_message', botId: child.id, conversationId, requestId: receipt.requestId! },
      context,
      randomUUID(),
    );
    expect(stopped).toMatchObject({
      ok: true,
      result: { stopped: true, status: 'stopped', requestId: receipt.requestId },
    });
    await parent;
    expect(api.botManagement.getLastMessage(main, child.id, conversationId).status).toBe('stopped');
    expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
      'complete',
    );
    expect(
      await api.botManagement.stopMessage(main, child.id, conversationId, receipt.requestId!),
    ).toMatchObject({ stopped: false, status: 'stopped' });
    // Reuse the pair thread for newer work, then replay the old stop receipt.
    mode = 'slow';
    const controller = new AbortController();
    const newer = api.botManagement
      .sendMessage(main, child.id, 'New task', controller.signal, conversationId)
      .catch((error) => error);
    await waitFor(() =>
      expect(api.botManagement.getLastMessage(main, child.id, conversationId).status).toBe(
        'streaming',
      ),
    );
    const latest = api.botManagement.getLastMessage(main, child.id, conversationId);
    expect(latest.requestId).not.toBe(receipt.requestId);
    expect(
      await api.botManagement.stopMessage(main, child.id, conversationId, receipt.requestId!),
    ).toMatchObject({ stopped: false, status: 'stopped' });
    expect(api.botManagement.getLastMessage(main, child.id, conversationId).status).toBe(
      'streaming',
    );
    controller.abort();
    await newer;
  });

  it('keeps a background result when the parent response fails and delivers it on the next response', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-fail';
    await chat(main);
    const parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(parent.status).toBe('failed');
    // The response died before it could deliver anything, but a failure does not abandon
    // delegated work, so the child is still running and its result is still owed.
    expect(
      api.store.get(
        'SELECT state,delivered FROM bot_delegations WHERE parent_message_id=?',
        parent.id,
      ),
    ).toEqual({ state: 'waiting', delivered: 0 });
    heldChildren[0]('Verified child finding: blueberry.');
    await waitFor(() =>
      expect(
        api.store.get(
          'SELECT state,delivered FROM bot_delegations WHERE parent_message_id=?',
          parent.id,
        ),
      ).toEqual({ state: 'complete', delivered: 0 }),
    );
    mode = 'normal';
    await chat(main);
    const delivered = JSON.stringify(calls.at(-1)!.messages);
    expect(delivered).toContain('<delegated-results>');
    expect(delivered).toContain('Verified child finding: blueberry.');
    expect(
      api.store.get(
        'SELECT state,delivered FROM bot_delegations WHERE parent_message_id=?',
        parent.id,
      ),
    ).toEqual({ state: 'complete', delivered: 1 });
    const finished = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(finished.status).toBe('complete');
    expect(finished.id).not.toBe(parent.id);
  });
  it('cancels a background result when the user stops the parent', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-slow';
    const pending = chat(main);
    await waitFor(() => expect(calls).toHaveLength(3));
    const parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(parent.status).toBe('streaming');
    expect(
      api.store.get(
        'SELECT state,delivered FROM bot_delegations WHERE parent_message_id=?',
        parent.id,
      ),
    ).toEqual({ state: 'waiting', delivered: 0 });
    await request(`/bots/${main.id}/stop`, 'POST');
    await pending;
    expect(
      api.store.get(
        'SELECT state,delivered FROM bot_delegations WHERE parent_message_id=?',
        parent.id,
      ),
    ).toEqual({ state: 'cancelled', delivered: 0 });
  });
  async function waitingParent(main: Bot) {
    let parent!: ChatMessage;
    await waitFor(async () => {
      parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
      expect(
        parent.activity?.some(
          (item) => item.action === 'wait_for_bots' && item.status === 'running',
        ),
      ).toBe(true);
    });
    return parent;
  }
  it('waits for every outstanding bot before requesting one final synthesis', async () => {
    const main = await bot();
    await provider();
    delegatedId = (await api.botManagement.create(main, input('Ada'))).id;
    nestedId = (await api.botManagement.create(main, input('Iris'))).id;
    mode = 'delegate-many';
    const pending = chat(main);
    await waitingParent(main);
    expect(heldChildren).toHaveLength(2);
    expect(calls).toHaveLength(4);
    heldChildren[0]('First verified finding.');
    await waitFor(async () => {
      const parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
      expect(
        parent.activity?.filter(
          (item) => item.action === 'send_message' && item.delegation?.status === 'complete',
        ),
      ).toHaveLength(1);
      const replies = parent.activity?.filter((item) => item.action === 'receive_message');
      expect(replies).toHaveLength(1);
      expect(replies![0].summary).toBe('First verified finding.');
      expect(parent.parts?.at(-1)).toMatchObject({ type: 'tool', activityId: replies![0].id });
      expect(parent.status).toBe('streaming');
      expect(
        parent.activity?.some(
          (item) => item.action === 'wait_for_bots' && item.status === 'running',
        ),
      ).toBe(true);
    });
    expect(calls).toHaveLength(4);
    const completedChild = api.store.get(
      "SELECT target_id FROM bot_delegations WHERE state='complete' AND mode='fire_and_forget'",
    )!;
    expect((await request(`/bots/${String(completedChild.target_id)}`, 'DELETE')).status).toBe(409);
    heldChildren[1]('Second verified finding.');
    await pending;
    expect(calls).toHaveLength(5);
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('First verified finding.');
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Second verified finding.');
    const parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(parent.activity?.filter((item) => item.action === 'receive_message')).toHaveLength(2);
    expect(parent.status).toBe('complete');
  });
  it('accepts user steering while waiting and incorporates later results into that same run', async () => {
    const main = await bot();
    await provider();
    delegatedId = (await api.botManagement.create(main, input('Ada'))).id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-slow';
    const pending = chat(main);
    const parent = await waitingParent(main);
    const id = randomUUID();
    expect(
      (
        await request(`/bots/${main.id}/followups`, 'POST', {
          id,
          text: 'Focus only on accessibility.',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await request(`/bots/${main.id}/followups`, 'PUT', {
          action: 'steer',
          id,
          expectedRequestId: parent.requestId,
        })
      ).status,
    ).toBe(200);
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Focus only on accessibility.');
    heldChildren[0]('Verified accessibility result.');
    await pending;
    const finished = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(finished.id).toBe(parent.id);
    expect(
      finished.parts?.filter((part) => part.type === 'steering' && part.id === id),
    ).toHaveLength(1);
    expect(finished.activity?.filter((item) => item.action === 'receive_message')).toHaveLength(1);
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Verified accessibility result.');
    expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data).toHaveLength(2);
  });
  it('respects explicit Stop and never delivers a late child result into a newer user turn', async () => {
    const main = await bot();
    await provider();
    delegatedId = (await api.botManagement.create(main, input('Ada'))).id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-slow';
    const pending = chat(main);
    const parent = await waitingParent(main);
    await request(`/bots/${main.id}/stop`, 'POST');
    await pending;
    mode = 'normal';
    await chat(main);
    const before = calls.length;
    heldChildren[0]('Late finding from the cancelled parent task.');
    const pair = parent.activity!.find((item) => item.delegation)!.delegation!;
    await waitFor(() =>
      expect(api.botManagement.getLastMessage(main, delegatedId, pair.conversationId).status).toBe(
        'complete',
      ),
    );
    const history = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data;
    expect(history[1].status).toBe('stopped');
    expect(history.at(-1)!.status).toBe('complete');
    expect(history.at(-1)!.activity?.some((item) => item.action === 'receive_message')).toBe(false);
    expect(calls).toHaveLength(before);
    expect(
      api.store.get('SELECT state FROM bot_delegations WHERE parent_message_id=?', parent.id)
        ?.state,
    ).toBe('cancelled');
  });
  it('resumes a parent with a stopped child outcome instead of leaving it waiting forever', async () => {
    const main = await bot();
    await provider();
    delegatedId = (await api.botManagement.create(main, input('Ada'))).id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-slow';
    const pending = chat(main);
    const parent = await waitingParent(main);
    await request(`/conversations/${parent.activity![0].delegation!.conversationId}/stop`, 'POST');
    await pending;
    expect(
      calls.at(-1)!.messages.some((item) => item.content?.includes('"status":"stopped"')),
    ).toBe(true);
    const finished = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(finished.status).toBe('complete');
    expect(finished.activity).toContainEqual(
      expect.objectContaining({ action: 'receive_message', status: 'interrupted' }),
    );
  });
  it('restores a held fire-and-forget run and the original child request after restart', async () => {
    const main = await bot();
    await provider();
    delegatedId = (await api.botManagement.create(main, input('Ada'))).id;
    sendMode = 'fire_and_forget';
    mode = 'delegate-slow';
    const pending = chat(main);
    const parent = await waitingParent(main);
    const pair = parent.activity![0].delegation!;
    const before = (await request<ChatMessage[]>(`/conversations/${pair.conversationId}/messages`))
      .data;
    mode = 'delegate';
    await restart();
    await pending;
    await waitFor(async () =>
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!.status).toBe(
        'complete',
      ),
    );
    const after = (await request<ChatMessage[]>(`/conversations/${pair.conversationId}/messages`))
      .data;
    expect(after.map((message) => message.id)).toEqual(before.map((message) => message.id));
    const finished = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(finished.id).toBe(parent.id);
    expect(finished.activity?.filter((item) => item.action === 'receive_message')).toHaveLength(1);
    expect(
      api.store.get('SELECT delivered FROM bot_delegations WHERE parent_message_id=?', parent.id)
        ?.delivered,
    ).toBe(1);
  });
  async function restart(snapshot?: string) {
    await api.shutdown();
    api.server.closeAllConnections();
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => api.server.close(() => resolve()));
    if (snapshot) copyFileSync(snapshot, join(root, 'data', 'mukai.sqlite'));
    api = await startApiServer(0, {
      dataDir: join(root, 'data'),
      memoryExtractor: async () => ({ facts: [] }),
    });
  }
  it('resumes a waiting parent and the same child request after closing the app', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate-slow';
    const pending = chat(main);
    await waitFor(() => expect(calls).toHaveLength(2));
    const parent = (await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)!;
    expect(parent.activity?.[0].delegation).toMatchObject({ botId: child.id, botName: 'Ada' });
    const conversationId = parent.activity![0].delegation!.conversationId;
    const before = (await request<ChatMessage[]>(`/conversations/${conversationId}/messages`)).data;
    expect(
      (await request<Conversation[]>('/conversations?kind=bot')).data.find(
        (conversation) => conversation.id === conversationId,
      )?.isWorking,
    ).toBe(true);
    expect(
      (await request<Conversation[]>('/conversations?kind=private')).data.find(
        (conversation) => conversation.ownerBotId === main.id,
      )?.isWorking,
    ).toBe(true);
    await restart();
    await pending;
    expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
      'streaming',
    );
    mode = 'delegate';
    // Release the restored inference request; restarting once more avoids a hanging fixture socket.
    await restart();
    await waitFor(async () => {
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)).toMatchObject(
        { id: parent.id, status: 'complete' },
      );
    });
    expect((await request<Conversation[]>('/conversations?kind=bot')).data).toHaveLength(1);
    const after = (await request<ChatMessage[]>(`/conversations/${conversationId}/messages`)).data;
    expect(after).toHaveLength(2);
    expect(after.map((item) => item.id)).toEqual(before.map((item) => item.id));
    expect(after.map((item) => item.requestId)).toEqual(before.map((item) => item.requestId));
    expect(after.at(-1)?.status).toBe('complete');
    expect((await request<Conversation[]>('/conversations?kind=bot')).data[0].isWorking).toBe(
      false,
    );
    expect(
      calls.filter(
        (call) =>
          !call.messages.some((item) => item.role === 'tool') &&
          !call.messages.some((item) =>
            item.content?.includes('This message is coming from another bot'),
          ),
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(calls.at(-1)?.messages)).toContain('Reviewed the notes successfully.');
  });
  it('keeps a child approval visible and actionable in the waiting parent after restart', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate-approval';
    const pending = chat(main);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    const approval = (await request<ApprovalState>('/approvals')).data.pending[0];
    expect(approval).toMatchObject({
      botName: 'Ada',
      blockedParents: [{ botId: main.id, botName: main.name, conversationId: 'bot-' + main.id }],
    });
    await restart();
    await pending;
    await waitFor(() => expect(calls).toHaveLength(2));
    expect((await request<ApprovalState>('/approvals')).data.pending[0]).toMatchObject({
      id: approval.id,
      blockedParents: approval.blockedParents,
    });
    await waitFor(async () =>
      expect((await request(`/approvals/${approval.id}`, 'POST', { approved: true })).status).toBe(
        200,
      ),
    );
    await waitFor(async () =>
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
        'complete',
      ),
    );
    expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(0);
    expect(
      (await request<ChatMessage[]>(`/conversations/${approval.conversationId}/messages`)).data,
    ).toHaveLength(2);
    // Neither the parent tool call nor the child's permission prompt was regenerated.
    expect(calls).toHaveLength(4);
  });
  it('recovers a child’s empty continuation and sends the saved user answer back to its parent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Nova'));
    delegatedId = child.id;
    mode = 'delegate-empty-once';
    invalidAskFirst = true;
    const pending = chat(main);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    const question = (await request<ApprovalState>('/approvals')).data.pending[0];
    await request(`/approvals/${question.id}`, 'POST', { answer: 'A meal or treat' });
    await pending;
    const saved = (
      await request<ChatMessage[]>(`/conversations/${question.conversationId}/messages`)
    ).data.at(-1)!;
    expect(saved).toMatchObject({
      status: 'complete',
      content: 'The user chose: A meal or treat.',
    });
    expect(saved.activity).toHaveLength(2);
    expect(saved.activity?.[1].summary).toContain('User answer: A meal or treat');
    expect(calls).toHaveLength(6);
    expect(calls[4]).not.toHaveProperty('tools');
    expect(calls[4].messages.at(-1)).toMatchObject({
      role: 'user',
      content: expect.stringContaining('write the final reply'),
    });
    expect(JSON.stringify(calls[4].messages)).toContain('A meal or treat');
    expect(JSON.stringify(calls[5].messages)).toContain('The user chose: A meal or treat.');
    expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(0);
    const logs = readFileSync(join(root, 'data', 'logs', 'errors.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(logs).toMatchObject([
      { event: 'chat.tool_input_invalid', level: 'warn', messageId: saved.id },
      { event: 'chat.tool_input_corrected', level: 'info', messageId: saved.id },
      { event: 'chat.empty_reply_recovery', level: 'info', messageId: saved.id },
      { event: 'chat.empty_reply_recovered', level: 'info', messageId: saved.id },
    ]);
    for (const entry of logs.slice(1)) expect(entry).not.toHaveProperty('error');
    expect(console.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logs)).not.toContain('A meal or treat');
    expect(JSON.stringify(logs)).not.toContain('PRIVATE INVALID QUESTION');
  });
  it('bounds empty-reply recovery, preserves the answer, and logs the exhausted attempts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Nova'));
    delegatedId = child.id;
    mode = 'delegate-empty-always';
    const pending = chat(main);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    const question = (await request<ApprovalState>('/approvals')).data.pending[0];
    await request(`/approvals/${question.id}`, 'POST', { answer: 'A meal or treat' });
    await pending;
    const saved = (
      await request<ChatMessage[]>(`/conversations/${question.conversationId}/messages`)
    ).data.at(-1)!;
    expect(saved.status).toBe('failed');
    expect(saved.error).toContain('after two recovery attempts');
    expect(saved.activity).toHaveLength(1);
    expect(saved.activity?.[0].summary).toContain('User answer: A meal or treat');
    expect(calls).toHaveLength(6);
    for (const call of calls.slice(3, 5)) expect(call).not.toHaveProperty('tools');
    const logs = readFileSync(join(root, 'data', 'logs', 'errors.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(logs.map((entry) => entry.event)).toEqual([
      'chat.empty_reply_recovery',
      'chat.empty_reply_recovery',
      'chat.empty_reply_failed',
    ]);
    expect(logs[2]).toMatchObject({ level: 'error', messageId: saved.id });
    expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(0);
  });
  it('keeps empty-reply recovery tool-free after restarting a waiting delegation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Nova'));
    delegatedId = child.id;
    mode = 'delegate-empty-restart';
    const pending = chat(main);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    const question = (await request<ApprovalState>('/approvals')).data.pending[0];
    await request(`/approvals/${question.id}`, 'POST', { answer: 'A meal or treat' });
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3]).not.toHaveProperty('tools');
    mode = 'delegate-empty-once';
    await restart();
    await pending;
    await waitFor(async () =>
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
        'complete',
      ),
    );
    expect(calls).toHaveLength(6);
    expect(calls[4]).not.toHaveProperty('tools');
    expect(calls[4].messages.at(-1)?.content).toContain('[Mukai runtime continuation');
    expect(JSON.stringify(calls[4].messages)).toContain('A meal or treat');
    expect(
      (await request<ChatMessage[]>(`/conversations/${question.conversationId}/messages`)).data.at(
        -1,
      ),
    ).toMatchObject({ status: 'complete', content: 'The user chose: A meal or treat.' });
    expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(0);
  });
  it('restores a crash-time database snapshot without relying on graceful shutdown', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate-slow';
    const pending = chat(main);
    await waitFor(() => expect(calls).toHaveLength(2));
    const snapshot = join(root, 'crash.sqlite');
    api.store.run('VACUUM INTO ?', snapshot);
    await api.shutdown();
    await pending;
    api.server.closeAllConnections();
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => api.server.close(() => resolve()));
    // Restore exactly what was durable while the child was running, before any shutdown callbacks.
    copyFileSync(snapshot, join(root, 'data', 'mukai.sqlite'));
    mode = 'delegate';
    api = await startApiServer(0, {
      dataDir: join(root, 'data'),
      memoryExtractor: async () => ({ facts: [] }),
    });
    await waitFor(async () =>
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
        'complete',
      ),
    );
    expect((await request<Conversation[]>('/conversations?kind=bot')).data).toHaveLength(1);
    expect(calls).toHaveLength(4);
  });
  it('forwards child tool permissions and does not ask again for an already started parent delegation', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate-tool-approval';
    await request('/approvals', 'PUT', { mode: 'ask-for-approval' });
    const pending = chat(main);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    let permission = (await request<ApprovalState>('/approvals')).data.pending[0];
    expect(permission.toolName).toBe('manage_bot');
    await request(`/approvals/${permission.id}`, 'POST', { approved: true });
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending[0]?.toolName).toBe(
        'browser',
      ),
    );
    permission = (await request<ApprovalState>('/approvals')).data.pending[0];
    expect(permission.blockedParents?.[0].botId).toBe(main.id);
    await restart();
    await pending;
    const restored = (await request<ApprovalState>('/approvals')).data.pending;
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ id: permission.id, toolName: 'browser' });
    await waitFor(async () =>
      expect(
        (
          await request(`/approvals/batch`, 'POST', {
            conversationId: permission.conversationId,
            batchId: permission.batchId,
            ids: [permission.id],
            approved: false,
          })
        ).status,
      ).toBe(200),
    );
    await waitFor(async () =>
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
        'complete',
      ),
    );
    expect(calls).toHaveLength(4);
  });
  it('delivers an already completed child result after a crash without running the child again', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate';
    const send = api.botManagement.sendMessage.bind(api.botManagement);
    let childFinished = false;
    vi.spyOn(api.botManagement, 'sendMessage').mockImplementation(async (...args) => {
      const result = await send(...args);
      childFinished = true;
      // Crash window: the child is saved, but the parent has not received its tool result yet.
      await new Promise<void>((_resolve, reject) =>
        args[3].addEventListener('abort', () => reject(args[3].reason), { once: true }),
      );
      return result;
    });
    const pending = chat(main);
    await waitFor(() => expect(childFinished).toBe(true));
    expect(calls).toHaveLength(2);
    const snapshot = join(root, 'completed-child-crash.sqlite');
    api.store.run('VACUUM INTO ?', snapshot);
    await restart(snapshot);
    await pending;
    await waitFor(async () =>
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
        'complete',
      ),
    );
    expect(calls).toHaveLength(3);
    expect((await request<Conversation[]>('/conversations?kind=bot')).data).toHaveLength(1);
    expect(JSON.stringify(calls.at(-1)?.messages)).toContain('Reviewed the notes successfully.');
  });
  it('preserves the waiting chain and child approval when settings change across restart', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate-approval';
    const pending = chat(main);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    const approval = (await request<ApprovalState>('/approvals')).data.pending[0];
    api.store.run(
      'UPDATE bots SET instructions=? WHERE id IN (?,?)',
      'Different instructions.',
      main.id,
      child.id,
    );
    await restart();
    await pending;
    await waitFor(async () => {
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
        'streaming',
      );
      expect((await request<ApprovalState>('/approvals')).data.pending).toMatchObject([
        {
          id: approval.id,
          reviewNotice: approvalReviewNotice,
          blockedParents: approval.blockedParents,
        },
      ]);
    });
    expect(calls).toHaveLength(2);
    await waitFor(async () =>
      expect((await request(`/approvals/${approval.id}`, 'POST', { approved: true })).status).toBe(
        200,
      ),
    );
    await waitFor(async () =>
      expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
        'complete',
      ),
    );
    expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(0);
    expect(calls).toHaveLength(4);
  });
  it('allows nested delegation but blocks only the current caller across restarts and human follow-ups', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    const other = await api.botManagement.create(main, input('Nova'));
    delegatedId = child.id;
    nestedId = other.id;
    mode = 'delegate-nested';
    await chat(main);
    const conversations = (await request<Conversation[]>('/conversations?kind=bot')).data;
    expect(conversations).toHaveLength(2);
    expect(
      api.store.get(
        "SELECT status FROM messages WHERE bot_id=? AND role='assistant' ORDER BY sequence DESC LIMIT 1",
        main.id,
      )?.status,
    ).toBe('complete');
    expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(0);
    const conversation = conversations.find((item) => item.botIds.includes(main.id))!;
    const reply = (
      await request<ChatMessage[]>(`/conversations/${conversation.id}/messages`)
    ).data.at(-1)!;
    expect(reply.status).toBe('complete');
    expect(
      calls.some((call) => JSON.stringify(call.messages).includes('Nested specialist findings.')),
    ).toBe(true);
    const attempt = (botId: string, messageId: string) =>
      executeBotManagement(
        { action: 'send_message', botId, message: 'Need help', mode: 'wait' },
        {
          bot: child,
          management: api.botManagement,
          messageId,
          signal: new AbortController().signal,
          onActivity() {},
        },
        randomUUID(),
      );
    expect(api.botManagement.actionsFor(child)).toContain('send_message');
    expect(await attempt(main.id, reply.id)).toMatchObject({
      ok: false,
      error: expect.stringContaining('bot that spawned this run'),
    });
    // The actual caller is main, even if the reporting parent is a different bot.
    await api.botManagement.update(main, child.id, { reportsToBotId: other.id });
    expect(api.botManagement.requireMessageTarget(child, other.id, reply.id).id).toBe(other.id);
    await restart();
    expect(api.botManagement.actionsFor(child)).toContain('send_message');
    expect(await attempt(main.id, reply.id)).toMatchObject({
      ok: false,
      error: expect.stringContaining('automatically returned'),
    });
    // A human joining the same pair thread starts a run with no calling bot restriction.
    mode = 'normal';
    const humanEvents = await joinPair(conversation.id, 'Ask main for help');
    const humanReply = humanEvents.at(-1)!;
    if (humanReply.type !== 'done') throw new Error('Expected saved human reply.');
    const result = await attempt(main.id, humanReply.message.id);
    expect(result).toMatchObject({ ok: true, result: { botId: main.id, status: 'complete' } });
    // The rule also applies when main is the delegated recipient of a sub-bot.
    if (!result.ok || !result.result || !('messageId' in result.result))
      throw new Error('Missing main reply');
    const mainReplyId = String(result.result.messageId);
    expect(() => api.botManagement.requireMessageTarget(main, child.id, mainReplyId)).toThrow(
      'bot that spawned this run',
    );
  });
  it.each(['user', 'wake'] as const)(
    'lets a sub-bot in a %s run ask main through the real SDK',
    async (source) => {
      const main = await bot();
      await provider();
      const child = await api.botManagement.create(main, input('Ada'));
      delegatedId = main.id;
      mode = 'upward-wake';
      if (source === 'user') await chat(child);
      else {
        mkdirSync(join(root, 'project'));
        await request('/workspaces/default', 'PUT', {
          name: 'Project',
          folder: join(root, 'project'),
        });
        writeFileSync(
          join(root, 'project', 'wake.ts'),
          `export default {name:'wake',description:'Wake Ada',inputSchema:{type:'object',properties:{}},execute:async(args,context)=>context.wakeBot('Ask main for help')};`,
        );
        const registration = (await api.capabilities.manage('default', child.id, 'tool', {
          operation: 'register',
          modulePath: 'wake.ts',
          permissionMode: 'auto_approve',
        })) as { id: string };
        expect(await api.capabilities.invoke(registration.id, {})).toEqual({ accepted: true });
        await waitFor(() =>
          expect(api.store.get('SELECT status FROM capability_jobs')?.status).toBe('complete'),
        );
      }
      const pair = (await request<Conversation[]>('/conversations?kind=bot')).data[0];
      expect(pair.botIds).toEqual([child.id, main.id]);
      const messages = (await request<ChatMessage[]>(`/conversations/${pair.id}/messages`)).data;
      expect(messages.at(-1)).toMatchObject({ botId: main.id, status: 'complete' });
      const rootCall = calls.find(
        (call) =>
          call.stream &&
          !call.messages.some((item) =>
            item.content?.includes('This message is coming from another bot'),
          ),
      )!;
      expect(JSON.stringify(rootCall.messages)).toContain('This run has no calling bot');
      expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Reviewed the notes successfully.');
    },
  );
  it('does not restart an explicitly stopped delegation', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate-slow';
    const pending = chat(main);
    await waitFor(() => expect(calls).toHaveLength(2));
    await request(`/bots/${main.id}/stop`, 'POST');
    await pending;
    const before = calls.length;
    mode = 'delegate';
    await restart();
    expect((await request<ChatMessage[]>(`/bots/${main.id}/messages`)).data.at(-1)?.status).toBe(
      'stopped',
    );
    expect(calls).toHaveLength(before);
  });
  it('restores a pursuit run waiting on a child without creating another run or request', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    delegatedId = child.id;
    mode = 'delegate-pursuit';
    const pursuit = api.pursuits.create(main, {
      name: 'Review',
      objective: 'Delegate a review.',
      successCriteria: 'Review complete.',
      firstRunAt: new Date(Date.now() + 60000).toISOString(),
      deadline: null,
    });
    const run = api.pursuits.runNow(pursuit.id);
    await waitFor(async () =>
      expect((await request<ApprovalState>('/approvals')).data.pending).toHaveLength(1),
    );
    const permission = (await request<ApprovalState>('/approvals')).data.pending[0];
    expect(permission.blockedParents?.[0].conversationId).toBe(run.conversationId);
    await restart();
    expect(api.pursuits.detail(pursuit.id).runs).toHaveLength(1);
    expect(api.pursuits.detail(pursuit.id).runs[0]).toMatchObject({
      id: run.id,
      status: 'running',
    });
    await waitFor(async () =>
      expect(
        (await request(`/approvals/${permission.id}`, 'POST', { approved: true })).status,
      ).toBe(200),
    );
    await waitFor(() => expect(api.pursuits.detail(pursuit.id).runs[0].status).toBe('complete'));
    expect(api.pursuits.detail(pursuit.id).pursuit.status).toBe('completed');
    expect(
      (await request<ChatMessage[]>(`/conversations/${run.conversationId}/messages`)).data,
    ).toHaveLength(2);
    expect(calls).toHaveLength(5);
  });
  it('continues only the requested pair thread and lets the human talk to its original receiving bot', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    const other = await api.botManagement.create(main, input('Nova'));
    const signal = new AbortController().signal;
    const first = await api.botManagement.sendMessage(
      main,
      child.id,
      'Remember the blue folder.',
      signal,
    );
    const second = await api.botManagement.sendMessage(
      main,
      child.id,
      'Which folder?',
      signal,
      first.conversationId,
    );
    expect(second.conversationId).toBe(first.conversationId);
    expect(
      calls
        .at(-1)!
        .messages.some((message) => message.content?.includes('Remember the blue folder.')),
    ).toBe(true);
    const history = (
      await request<ChatMessage[]>(`/conversations/${first.conversationId}/messages`)
    ).data;
    expect(history).toHaveLength(4);
    expect(history.map((message) => message.botId)).toEqual([main.id, child.id, main.id, child.id]);
    expect(history.map((message) => message.authorName)).toEqual([
      main.name,
      child.name,
      main.name,
      child.name,
    ]);
    const fresh = await api.botManagement.sendMessage(main, child.id, 'Start afresh.', signal);
    expect(fresh.conversationId).not.toBe(first.conversationId);
    expect(
      calls
        .at(-1)!
        .messages.some((message) => message.content?.includes('Remember the blue folder.')),
    ).toBe(false);
    await expect(
      api.botManagement.sendMessage(main, other.id, 'Wrong pair', signal, first.conversationId),
    ).rejects.toThrow('between you and the target');
    await expect(
      api.botManagement.sendMessage(other, child.id, 'Not my thread', signal, first.conversationId),
    ).rejects.toThrow('between you and the target');
    await expect(
      api.botManagement.sendMessage(main, child.id, 'Private chat', signal, 'bot-' + child.id),
    ).rejects.toThrow('between you and the target');
    const humanRequestId = randomUUID();
    await joinPair(first.conversationId, 'Human message', [], humanRequestId);
    const joinedHistory = (
      await request<ChatMessage[]>(`/conversations/${first.conversationId}/messages`)
    ).data;
    expect(joinedHistory.slice(0, 4)).toEqual(history);
    expect(joinedHistory.slice(4)).toMatchObject([
      { botId: '', authorName: 'You', role: 'user', content: 'Human message' },
      { botId: child.id, authorName: child.name, role: 'assistant', status: 'complete' },
    ]);
    const directCall = calls.at(-1)!;
    expect(
      directCall.messages.some((message) =>
        message.content?.includes('This message is coming from another bot'),
      ),
    ).toBe(false);
    expect(
      directCall.messages.some(
        (message) =>
          message.role === 'user' &&
          JSON.stringify(message.content).includes('[Human user] Human message'),
      ),
    ).toBe(true);
    expect(
      directCall.tools.find((tool) => tool.function.name === 'manage_bot')!.function.parameters
        .properties.action!.enum,
    ).toContain('send_message');
    await joinPair(first.conversationId, '', [], humanRequestId);
    expect(
      (await request<ChatMessage[]>(`/conversations/${first.conversationId}/messages`)).data,
    ).toHaveLength(6);
    expect(
      (
        await request(`/conversations/${first.conversationId}/chat`, 'POST', {
          requestId: history[0].requestId,
          text: '',
          attachmentIds: [],
        })
      ).status,
    ).toBe(403);
    expect(
      (await request(`/conversations/${first.conversationId}/attachments`, 'POST')).status,
    ).toBe(413);
    const pairChats = (await request<Conversation[]>('/conversations?kind=bot')).data;
    expect(pairChats).toHaveLength(2);
    expect(pairChats[0]).toMatchObject({
      kind: 'bot',
      workspaceId: 'default',
      botIds: [main.id, child.id],
    });
    expect(
      (await request<Conversation[]>('/conversations?kind=private')).data.every(
        (chat) => !pairChats.some((pair) => pair.id === chat.id),
      ),
    ).toBe(true);
    expect((await request<Conversation[]>('/conversations')).data).toEqual([]);
    expect(botManagementDefinition.inputSchema.safeParse({ action: 'spawn' }).success).toBe(false);
    expect(api.store.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('restores bot-thread history behind a version-only notebook from an older context check', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Orbit'));
    const first = await api.botManagement.sendMessage(
      main,
      child.id,
      'Original bot evidence must survive.',
      new AbortController().signal,
    );
    const through = Number(
      api.store.get(
        'SELECT MAX(sequence) AS sequence FROM messages WHERE conversation_id=?',
        first.conversationId,
      )!.sequence,
    );
    api.store.run(
      'INSERT INTO conversation_contexts VALUES(?,?,?,?)',
      first.conversationId,
      child.id,
      '[Bot thread sender context v1]\n',
      through,
    );
    await joinPair(first.conversationId, 'Continue from the original bot evidence.');
    const sent = calls.filter((call) => call.stream).at(-1)!;
    expect(JSON.stringify(sent.messages)).toContain('Original bot evidence must survive.');
    expect(JSON.stringify(sent.messages)).toContain(main.id);
  });
  it('keeps every earlier bot turn and explicit sender identity when the human joins, including after restart', async () => {
    // A bot named You must still be distinguished from the actual human by saved identity.
    const main = await bot('You');
    await provider();
    const child = await api.botManagement.create(main, input('Orbit'));
    const signal = new AbortController().signal;
    const first = await api.botManagement.sendMessage(
      main,
      child.id,
      'Original bot task 0: save orbit-random-2.png.',
      signal,
    );
    for (let index = 1; index < 6; index++)
      await api.botManagement.sendMessage(
        main,
        child.id,
        `Original bot follow-up ${index}.`,
        signal,
        first.conversationId,
      );
    await api.botManagement.sendMessage(main, child.id, 'OUTSIDE THIS THREAD', signal);
    const path = `/conversations/${first.conversationId}/messages`;
    const firstReply = api.store.get(
      "SELECT id FROM messages WHERE conversation_id=? AND role='assistant' ORDER BY sequence LIMIT 1",
      first.conversationId,
    )!;
    api.store.run(
      'UPDATE messages SET content=?,activity_json=?,parts_json=? WHERE id=?',
      'Created and verified orbit-random-2.png.',
      JSON.stringify([
        {
          id: 'original-image-task',
          tool: 'terminal',
          action: 'run',
          path: 'python3',
          summary: 'Verified PNG: 256x256 RGB.',
          status: 'complete',
        },
      ]),
      JSON.stringify([
        { id: 'image-answer', type: 'text', text: 'Created and verified orbit-random-2.png.' },
      ]),
      String(firstReply.id),
    );
    const before = (await request<ChatMessage[]>(path)).data;
    expect(before).toHaveLength(12);
    // Old compacted memories did not distinguish bot and human authors. They must not hide saved turns.
    const through = api.store.get(
      'SELECT sequence FROM messages WHERE id=?',
      before.at(-1)!.id,
    )!.sequence;
    api.store.run(
      'INSERT INTO conversation_contexts VALUES(?,?,?,?)',
      first.conversationId,
      child.id,
      'Previous task completed; sender not recorded.',
      through,
    );

    const assertHistory = (history: ChatMessage[]) => {
      const call = calls.filter((call) => call.stream).at(-1)!;
      const turns = call.messages.filter(
        (message) =>
          message.content?.startsWith('[Bot: ') || message.content?.startsWith('[Human user] '),
      );
      // All saved earlier messages plus this new request reach the model in order; no ten-message space limit.
      expect(turns).toHaveLength(history.length + 1);
      for (const [index, saved] of history.entries()) {
        expect(turns[index].role).toBe(saved.botId === child.id ? 'assistant' : 'user');
        expect(turns[index].content).toContain(saved.content);
        expect(turns[index].content).toMatch(saved.botId ? /^\[Bot: / : /^\[Human user\] /);
        if (saved.botId) {
          expect(turns[index].content).toContain(
            JSON.stringify({ id: saved.botId, name: saved.authorName }),
          );
        }
      }
      expect(JSON.stringify(call.messages)).not.toContain('OUTSIDE THIS THREAD');
      expect(JSON.stringify(call.messages)).toContain('Verified PNG: 256x256 RGB.');
      expect(JSON.stringify(call.messages)).toContain(
        'This message is coming from the human user.',
      );
      expect(JSON.stringify(call.messages)).not.toContain(
        'This message is coming from another bot',
      );
      expect(turns.at(-1)!.role).toBe('user');
      expect(turns.at(-1)!.content).toMatch(/^\[Human user\] /);
    };
    await joinPair(first.conversationId, 'Hey, who am I speaking to?');
    assertHistory(before);
    const joined = (await request<ChatMessage[]>(path)).data;
    expect(joined).toHaveLength(14);
    await restart();
    await joinPair(first.conversationId, 'How many messages are in this chat?');
    assertHistory(joined);
    expect((await request<ChatMessage[]>(path)).data).toHaveLength(16);
    // Returning to bot delegation retains both sources and restores the correct current requester.
    await api.botManagement.sendMessage(
      main,
      child.id,
      'Continue with the human’s notes.',
      signal,
      first.conversationId,
    );
    const resumed = calls.at(-1)!;
    expect(JSON.stringify(resumed.messages)).toContain('[Human user] Hey, who am I speaking to?');
    expect(JSON.stringify(resumed.messages)).toContain(
      '[Human user] How many messages are in this chat?',
    );
    expect(
      resumed.messages.some((message) =>
        message.content?.includes('This message is coming from another bot'),
      ),
    ).toBe(true);
    expect(
      resumed.messages.some((message) =>
        message.content?.includes('This message is coming from the human user.'),
      ),
    ).toBe(false);
  });

  it('supports attachments in a pair thread and keeps them scoped to its receiving bot and conversation', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    const first = await api.botManagement.sendMessage(
      main,
      child.id,
      'First task.',
      new AbortController().signal,
    );
    const second = await api.botManagement.sendMessage(
      main,
      child.id,
      'Separate task.',
      new AbortController().signal,
    );
    const uploaded = await fetch(`${api.url}/conversations/${first.conversationId}/attachments`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + api.token, 'X-Filename': 'notes.txt' },
      body: 'Review the green folder.',
    });
    expect(uploaded.status).toBe(201);
    const file = (await uploaded.json()) as Attachment;
    expect(file.botId).toBe(child.id);
    expect(
      (await request<Attachment[]>(`/conversations/${first.conversationId}/attachments`)).data,
    ).toMatchObject([{ id: file.id }]);
    expect(
      (
        await request(`/conversations/${second.conversationId}/chat`, 'POST', {
          requestId: randomUUID(),
          text: 'Wrong thread',
          attachmentIds: [file.id],
        })
      ).status,
    ).toBe(400);
    await joinPair(first.conversationId, 'Check my notes.', [file.id]);
    const history = (
      await request<ChatMessage[]>(`/conversations/${first.conversationId}/messages`)
    ).data;
    expect(history[2]).toMatchObject({
      authorName: 'You',
      botId: '',
      attachments: [{ id: file.id }],
    });
    expect(history[3].botId).toBe(child.id);
    expect(
      (await request<Attachment[]>(`/conversations/${first.conversationId}/attachments`)).data,
    ).toEqual([]);
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('Review the green folder.');
    await api.botManagement.sendMessage(
      main,
      child.id,
      'Continue after the human.',
      new AbortController().signal,
      first.conversationId,
    );
    expect(JSON.stringify(calls.at(-1)!.messages)).toContain('[Human user] Check my notes.');
    expect(
      calls
        .at(-1)!
        .messages.some((message) =>
          message.content?.includes('This message is coming from another bot'),
        ),
    ).toBe(true);
  });
  it('queues a human follow-up to the receiving bot while its delegated reply is running', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Ada'));
    mode = 'delegate-slow';
    const pending = api.botManagement.sendMessage(
      main,
      child.id,
      'Work first.',
      new AbortController().signal,
    );
    await waitFor(() => expect(heldChildren).toHaveLength(1));
    const conversation = (await request<Conversation[]>('/conversations?kind=bot')).data[0];
    const followupId = randomUUID();
    const queued = await request<{ botId: string }[]>(
      `/conversations/${conversation.id}/followups`,
      'POST',
      {
        id: followupId,
        text: 'Now answer me directly.',
        botId: main.id,
      },
    );
    expect(queued.status).toBe(201);
    expect(queued.data[0].botId).toBe(child.id);
    mode = 'normal';
    heldChildren[0]('Delegated reply done.');
    await pending;
    await waitFor(async () =>
      expect(
        (await request<ChatMessage[]>(`/conversations/${conversation.id}/messages`)).data,
      ).toMatchObject([
        { botId: main.id },
        { botId: child.id },
        { botId: '', authorName: 'You', requestId: followupId },
        { botId: child.id, status: 'complete', requestId: followupId },
      ]),
    );
    expect(
      calls
        .at(-1)!
        .messages.some((message) =>
          message.content?.includes('This message is coming from another bot'),
        ),
    ).toBe(false);
  });
  it('allows messaging at every reporting level and across branches', async () => {
    const main = await bot();
    await provider();
    const ada = await api.botManagement.create(main, input('Ada'));
    const nova = await api.botManagement.create(main, input('Nova'));
    const junior = await api.botManagement.create(main, input('Junior'));
    const colleague = await api.botManagement.create(main, input('Colleague'));
    api.store.run('UPDATE bots SET created_by=? WHERE id=?', ada.id, junior.id);
    api.store.run('UPDATE bots SET created_by=? WHERE id=?', nova.id, colleague.id);
    const signal = new AbortController().signal;
    for (const target of [main, ada, nova])
      expect(
        await api.botManagement.sendMessage(junior, target.id, 'Upward', signal),
      ).toMatchObject({ status: 'complete' });
    const peer = await api.botManagement.sendMessage(ada, nova.id, 'Hello peer', signal);
    await api.botManagement.sendMessage(
      nova,
      ada.id,
      'Continue from the other side',
      signal,
      peer.conversationId,
    );
    const reverseHistory = (
      await request<ChatMessage[]>(`/conversations/${peer.conversationId}/messages`)
    ).data;
    expect(reverseHistory.map((message) => message.botId)).toEqual([
      ada.id,
      nova.id,
      nova.id,
      ada.id,
    ]);
    const reverseCall = calls.at(-1)!;
    expect(
      reverseCall.messages.find((message) => message.content?.includes('Hello peer'))?.role,
    ).toBe('assistant');
    expect(
      await api.botManagement.sendMessage(ada, colleague.id, 'Lower other branch', signal),
    ).toMatchObject({ status: 'complete' });
    expect(
      await api.botManagement.sendMessage(junior, colleague.id, 'Same depth', signal),
    ).toMatchObject({ status: 'complete' });
    expect(api.botManagement.list(main)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: main.id, hierarchyLevel: 0 }),
        expect.objectContaining({ id: ada.id, hierarchyLevel: 1 }),
        expect.objectContaining({ id: junior.id, createdBy: ada.id, hierarchyLevel: 2 }),
      ]),
    );
    expect(api.access.allowed(junior, 'manage_bot')).toBe(true);
    const noTools = await api.botManagement.create(main, input('Restricted'));
    expect(api.access.allowed(noTools, 'manage_bot')).toBe(true);
    expect(
      await api.botManagement.sendMessage(noTools, colleague.id, 'Focused help', signal),
    ).toMatchObject({ status: 'complete' });
  });
  it('rejects cross-workspace and simultaneous messages, propagates cancellation, and releases the child', async () => {
    const main = await bot();
    await provider();
    const child = await api.botManagement.create(main, input('Child'));
    mode = 'slow';
    const controller = new AbortController();
    const pending = api.botManagement.sendMessage(
      main,
      child.id,
      'Wait for work',
      controller.signal,
    );
    const stopped = expect(pending).rejects.toThrow();
    await waitFor(() => expect(calls).toHaveLength(1));
    await expect(
      api.botManagement.sendMessage(main, child.id, 'Other work', new AbortController().signal),
    ).rejects.toThrow('already working');
    controller.abort();
    await stopped;
    mode = 'normal';
    const completed = await api.botManagement.sendMessage(
      main,
      child.id,
      'Try again',
      new AbortController().signal,
    );
    expect(completed.status).toBe('complete');
    mkdirSync(join(root, 'project'));
    const workspace = (
      await request<{ id: string }>('/workspaces', 'POST', {
        name: 'Other',
        folder: join(root, 'project'),
      })
    ).data;
    const foreign = await bot('Foreign', workspace.id);
    await expect(
      api.botManagement.sendMessage(main, foreign.id, 'Work', new AbortController().signal),
    ).rejects.toThrow('another workspace');
  });
});
