import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ChatInput, ChatMessage } from '../../shared/ai';
import type { ApprovalService } from '../services/approvalService';
import type { ArtifactService } from '../services/artifactService';
import type { BotService } from '../services/botService';
import type { ChatService } from '../services/chatService';
import type { ConversationService } from '../services/conversationService';
import type { ToolService } from '../services/toolService';
import type { WorkspaceService } from '../services/workspaceService';
import { ApiError } from '../config';
import { collectChat, type ChatCollector } from './chat';

/** Services the owner-facing MCP surface is allowed to reach. */
export interface MukaiMcpServices {
  workspaces: WorkspaceService;
  bots: BotService;
  conversations: ConversationService;
  chats: ChatService;
  artifacts: ArtifactService;
  tools: ToolService;
  approvals: ApprovalService;
}

const CONTENT_LIMIT = 20_000;
const SUMMARY_LIMIT = 2_000;
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE_ONLY = { readOnlyHint: false, openWorldHint: false } as const;

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function failure(error: unknown): CallToolResult {
  return fail(error instanceof ApiError ? error.message : 'Mukai could not complete this request.');
}

function limit(value: string, max: number) {
  return value.length > max ? value.slice(0, max) + '\n…[truncated]' : value;
}

function messageSummary(message: ChatMessage) {
  return {
    id: message.id,
    requestId: message.requestId,
    conversationId: message.conversationId,
    role: message.role,
    botId: message.botId,
    authorName: message.authorName,
    status: message.status,
    error: message.error,
    content: limit(message.content, CONTENT_LIMIT),
    createdAt: message.createdAt,
    finishedAt: message.finishedAt,
    saved: message.saved,
    attachments: message.attachments.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      mediaType: attachment.mediaType,
      size: attachment.size,
      kind: attachment.kind,
    })),
    activity: (message.activity || []).map((activity) => ({
      id: activity.id,
      tool: activity.tool,
      action: activity.action,
      status: activity.status,
      summary: limit(activity.summary, SUMMARY_LIMIT),
      path: activity.path,
    })),
  };
}

function runningSnapshot(collector: ChatCollector) {
  return {
    messageId: collector.start?.id,
    status: 'streaming' as const,
    content: limit(collector.delta || collector.start?.content || '', CONTENT_LIMIT),
  };
}

async function sendMessage(
  services: MukaiMcpServices,
  input: {
    botId?: string;
    conversationId?: string;
    text: string;
    requestId?: string;
    waitSeconds?: number;
  },
): Promise<CallToolResult> {
  const requestId = input.requestId ?? randomUUID();
  const chat: ChatInput = { requestId, text: input.text, attachmentIds: [] };
  const collector = collectChat();
  let conversationId = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let run: Promise<unknown>;
    if (input.conversationId) {
      const conversation = services.conversations.require(input.conversationId);
      conversationId = conversation.id;
      if (conversation.kind === 'private')
        run = services.conversations.sendPrivate(conversationId, chat, collector.output);
      else if (conversation.kind === 'bot')
        run = services.conversations.sendToBot(conversationId, chat, collector.output);
      else if (conversation.kind === 'space') {
        if (!input.botId) return fail('Sending to a space needs a botId from that space.');
        run = services.conversations.send(
          conversationId,
          { requestId, text: input.text, botId: input.botId },
          collector.output,
        );
      } else return fail('Pursuit runs cannot receive messages.');
    } else if (input.botId) {
      const bot = services.bots.require(input.botId);
      conversationId = 'bot-' + bot.id;
      run = services.chats.respond(bot, chat, collector.output);
    } else return fail('Provide botId or conversationId.');

    const seconds = Math.min(Math.max(input.waitSeconds ?? 45, 1), 300);
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), seconds * 1000);
    });
    // The backend owns the run; a timed-out MCP call detaches only this subscriber.
    const outcome = await Promise.race([run.then(() => 'done' as const), timeout]);
    if (outcome === 'timeout') {
      collector.detach();
      return json({
        status: 'running',
        requestId,
        conversationId,
        assistant: runningSnapshot(collector),
        note: 'The response is still running. Read the conversation later for the final message.',
      });
    }
    if (collector.error)
      return json({
        status: 'failed',
        requestId,
        conversationId,
        error: collector.error,
        message: collector.done ? messageSummary(collector.done) : undefined,
      });
    // A request joined while already running may have missed the terminal event.
    const saved =
      collector.done ||
      services.conversations
        .history(conversationId)
        .filter((message) => message.role === 'assistant' && message.requestId === requestId)
        .at(-1);
    return json({
      status: saved?.status ?? 'complete',
      requestId,
      conversationId,
      message: saved ? messageSummary(saved) : undefined,
    });
  } catch (error) {
    return failure(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function registerMukaiTools(server: McpServer, services: MukaiMcpServices) {
  server.registerTool(
    'list_workspaces',
    {
      title: 'List workspaces',
      description: 'List the workspaces in this Mukai instance. Start here to discover IDs.',
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return json({
          workspaces: services.workspaces.list().map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
            computer: workspace.computer,
            timeZone: workspace.timeZone,
            createdAt: workspace.createdAt,
            deleting: workspace.deleting || undefined,
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'list_bots',
    {
      title: 'List bots',
      description: 'List the bots in a workspace. Use a returned id to send a message.',
      inputSchema: { workspaceId: z.string().min(1).optional() },
      annotations: READ_ONLY,
    },
    async ({ workspaceId }) => {
      try {
        const bots = services.bots.list(workspaceId ?? 'default');
        return json({
          workspaceId: workspaceId ?? 'default',
          bots: bots.map((bot) => ({
            id: bot.id,
            workspaceId: bot.workspaceId,
            name: bot.name,
            role: bot.role,
            providerId: bot.providerId,
            model: bot.model,
            supportsImages: bot.supportsImages,
            isMain: bot.isMain,
            createdBy: bot.createdBy,
            createdAt: bot.createdAt,
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'list_conversations',
    {
      title: 'List conversations',
      description:
        'List conversations in a workspace. kind can be all, private, or bot. Space conversations are included in all.',
      inputSchema: {
        workspaceId: z.string().min(1).optional(),
        kind: z.enum(['all', 'private', 'bot']).optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ workspaceId, kind }) => {
      try {
        const workspace = workspaceId ?? 'default';
        const conversations =
          kind === 'private'
            ? services.conversations.privateChats(workspace)
            : kind === 'bot'
              ? services.conversations.botChats(workspace)
              : services.conversations.list(workspace);
        return json({
          workspaceId: workspace,
          conversations: conversations.map((conversation) => ({
            id: conversation.id,
            workspaceId: conversation.workspaceId,
            kind: conversation.kind,
            name: conversation.name,
            description: conversation.description,
            botIds: conversation.botIds,
            ownerBotId: conversation.ownerBotId,
            isWorking: conversation.isWorking,
            createdAt: conversation.createdAt,
            updatedAt: conversation.updatedAt,
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'read_conversation',
    {
      title: 'Read a conversation',
      description:
        'Read saved messages from a conversation or a bot’s primary chat. Returns the most recent messages, newest last.',
      inputSchema: {
        conversationId: z.string().min(1).optional(),
        botId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ conversationId, botId, limit }) => {
      try {
        const id = conversationId || (botId ? 'bot-' + services.bots.require(botId).id : '');
        if (!id) return fail('Provide conversationId or botId.');
        const conversation = services.conversations.require(id);
        const history = services.conversations.history(id);
        const count = Math.min(Math.max(limit ?? 20, 1), 100);
        return json({
          conversation: {
            id: conversation.id,
            workspaceId: conversation.workspaceId,
            kind: conversation.kind,
            name: conversation.name,
            description: conversation.description,
            botIds: conversation.botIds,
            ownerBotId: conversation.ownerBotId,
            isWorking: conversation.isWorking,
            updatedAt: conversation.updatedAt,
          },
          messageCount: history.length,
          messages: history.slice(-count).map(messageSummary),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'list_artifacts',
    {
      title: 'List artifacts',
      description:
        'List files a bot or conversation produced. Metadata only; binary contents are not exposed over MCP.',
      inputSchema: {
        botId: z.string().min(1).optional(),
        conversationId: z.string().min(1).optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ botId, conversationId }) => {
      try {
        let artifacts;
        if (conversationId) {
          services.conversations.require(conversationId);
          artifacts = services.artifacts.forConversation(conversationId);
        } else if (botId) {
          services.bots.require(botId);
          artifacts = services.artifacts.list(botId);
        } else return fail('Provide botId or conversationId.');
        return json({
          artifacts: artifacts.map((artifact) => ({
            id: artifact.id,
            botId: artifact.botId,
            messageId: artifact.messageId,
            name: artifact.name,
            mediaType: artifact.mediaType,
            size: artifact.size,
            kind: artifact.kind,
            createdAt: artifact.createdAt,
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'list_tools',
    {
      title: 'List bot tools',
      description: 'List the tool families and actions available to bots in a workspace.',
      inputSchema: { workspaceId: z.string().min(1).optional() },
      annotations: READ_ONLY,
    },
    async ({ workspaceId }) => {
      try {
        return json({
          workspaceId: workspaceId ?? 'default',
          tools: services.tools.list(workspaceId ?? 'default'),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send a message',
      description:
        'Send a message to a bot. Use botId for its primary chat, or conversationId for a private, bot, or space conversation. Waits for the reply up to waitSeconds, then returns running so the conversation can be read later.',
      inputSchema: {
        botId: z.string().min(1).optional(),
        conversationId: z.string().min(1).optional(),
        text: z.string().trim().min(1).max(16000),
        requestId: z.string().uuid().optional(),
        waitSeconds: z.number().int().min(1).max(300).optional(),
      },
      annotations: WRITE_ONLY,
    },
    (input) => sendMessage(services, input),
  );

  server.registerTool(
    'stop_response',
    {
      title: 'Stop a response',
      description: 'Stop the active response for a bot or conversation. Completed effects remain.',
      inputSchema: {
        botId: z.string().min(1).optional(),
        conversationId: z.string().min(1).optional(),
      },
      annotations: WRITE_ONLY,
    },
    async ({ botId, conversationId }) => {
      try {
        if (conversationId) {
          services.conversations.stop(conversationId);
          return json({ stopped: true, conversationId });
        }
        if (!botId) return fail('Provide botId or conversationId.');
        services.chats.stop(botId);
        return json({ stopped: true, botId });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'list_approvals',
    {
      title: 'List pending approvals',
      description:
        'List tool calls waiting for an owner decision in a workspace, including their exact input.',
      inputSchema: { workspaceId: z.string().min(1).optional() },
      annotations: READ_ONLY,
    },
    async ({ workspaceId }) => {
      try {
        return json(services.approvals.state(workspaceId ?? 'default'));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'respond_to_approval',
    {
      title: 'Respond to an approval',
      description:
        'Approve or deny a pending tool call, or answer a clarification request. Use exactly one of approved or answer.',
      inputSchema: {
        approvalId: z.string().min(1),
        approved: z.boolean().optional(),
        reason: z.string().max(16000).optional(),
        answer: z.string().max(16000).optional(),
        workspaceId: z.string().min(1).optional(),
      },
      annotations: WRITE_ONLY,
    },
    async ({ approvalId, approved, reason, answer, workspaceId }) => {
      try {
        const workspace = workspaceId ?? 'default';
        if (answer !== undefined && approved !== undefined)
          return fail('Provide either approved or answer, not both.');
        if (answer !== undefined)
          return json(services.approvals.answer(approvalId, answer, workspace));
        if (approved === undefined) return fail('Provide approved or answer.');
        return json(services.approvals.decide(approvalId, approved, workspace, reason));
      } catch (error) {
        return failure(error);
      }
    },
  );
}
