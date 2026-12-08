import { SkillService } from './skills/service';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Database } from './db/database';
import { defaultDataDir, privateSecret, acquireDataLock } from './config';
import { BotRepository } from './repositories/botRepository';
import { ProviderRepository } from './repositories/providerRepository';
import { AttachmentRepository } from './repositories/attachmentRepository';
import { MessageRepository } from './repositories/messageRepository';
import { TrajectoryRepository } from './repositories/trajectoryRepository';
import { ChatJobRepository } from './repositories/chatJobRepository';
import { ChatFollowupRepository } from './repositories/chatFollowupRepository';
import { BotService } from './services/botService';
import { ProviderService } from './services/providerService';
import { AttachmentService } from './services/attachmentService';
import { ChatService } from './services/chatService';
import { ApprovalService } from './services/approvalService';
import { ApprovalRepository } from './repositories/approvalRepository';
import { createRoutes } from './http/routes';
import { ChatOutputService } from './services/chatOutputService';
import { ChatOutputRepository } from './repositories/chatOutputRepository';
import { sendError } from './http/transport';
import { WorkspaceRepository } from './repositories/workspaceRepository';
import { ArtifactRepository } from './repositories/artifactRepository';
import { WorkspaceService } from './services/workspaceService';
import { ArtifactService } from './services/artifactService';
import { ToolService } from './services/toolService';
import { FileChangeRepository } from './repositories/fileChangeRepository';
import { FileChangeService } from './services/fileChangeService';
import { ConversationRepository } from './repositories/conversationRepository';
import { ConversationService } from './services/conversationService';
import { NotificationService } from './services/notificationService';
import { ConversationHistoryService } from './services/conversationHistoryService';
import { FailureService } from './services/failureService';
import { FailureRepository } from './repositories/failureRepository';
import { NotificationRepository } from './repositories/notificationRepository';
import { ConversationArtifactRepository } from './repositories/conversationArtifactRepository';
import { ConversationArtifactService } from './services/conversationArtifactService';
import { ConversationHistoryRepository } from './repositories/conversationHistoryRepository';
import { PursuitService } from './services/pursuitService';
import { PursuitRepository } from './repositories/pursuitRepository';
import { LimitsRepository } from './repositories/limitsRepository';
import { AIConcurrency } from './services/aiConcurrency';
import { SettingsRepository } from './repositories/settingsRepository';
import { SettingsService } from './services/settingsService';
import { ToolAccessService } from './services/toolAccessService';
import { ToolAssignmentRepository } from './repositories/toolAssignmentRepository';
import { BotManagementService } from './services/botManagementService';
import { ProcessService } from './services/processService';
import { ComputerManager } from './computer/manager';
import { DesktopTransport } from './computer/desktopTransport';
import { BrowserService } from './services/browserService';
import { ComputerUseService } from './services/computerUseService';
import { NativeDesktopBackend } from './computer/computer_use/nativeBackend';
import type { EmbeddedBrowserHost } from './browser/types';
import { DiagnosticService } from './services/diagnosticService';
import { ApiError } from './config';
import { ZodError } from 'zod';
import { createWebHandler } from './web/handler';
import { BrowserSession } from './web/session';
import { publishServerState, unpublishServerState, type ServerState } from './backendState';
import { OwnerAuth } from './web/ownerAuth';
import { localBrowserRequest } from './web/origin';
import { CapabilityService } from './capabilities/service';
import { MemoryService } from './services/memoryService';
import { createMcpHandler } from './mcp/server';
import { PinnedNoteRepository } from './repositories/pinnedNoteRepository';
import { PinnedNoteService } from './services/pinnedNoteService';
import type { Extractor } from '../../mukai_memory/src';
import { TelegramConnectionRepository } from './repositories/telegramConnectionRepository';
import { TelegramSessionRepository } from './repositories/telegramSessionRepository';
import { TelegramJobRepository } from './repositories/telegramJobRepository';
import { TelegramService } from './services/telegramService';
import { TelegramRuntime } from './telegram/runtime';
import { TelegramActivity } from './telegram/activity';
import type { UpdateController } from '../shared/updates';
import { PushRepository } from './repositories/pushRepository';
import { PushService } from './services/pushService';
import type { PushSender } from './push/transport';

export interface ApiOptions {
  updates?: UpdateController;
  webDir?: string;
  version?: string;
  dataDir?: string;
  token?: string;
  embeddedBrowser?: EmbeddedBrowserHost;
  /** Deterministic extractor for tests or a host-provided memory model. */
  memoryExtractor?: Extractor;
  memoryReviewIdleMs?: number;
  guestBundleDir?: string;
  desktopHelperDir?: string;
  /** Injectable transport for integration tests; production always uses the fixed Telegram origin. */
  telegramFetch?: typeof fetch;
  /** Test-only transport injection; production validates and pins public HTTPS destinations. */
  pushSender?: PushSender;
}
export function createApiServer(options: ApiOptions = {}) {
  const startedAt = Date.now();
  const dir = options.dataDir || defaultDataDir();
  const releaseLock = acquireDataLock(dir);
  let store: Database;
  try {
    store = new Database(dir);
  } catch (error) {
    releaseLock();
    throw error;
  }
  try {
    const token = options.token || privateSecret(store.dir, 'api.token', 32).toString('hex');
    const diagnostics = new DiagnosticService(dir);
    diagnostics.registerSecret(token);
    const botRepository = new BotRepository(store);
    const providerRepository = new ProviderRepository(store);
    const attachmentRepository = new AttachmentRepository(store);
    const changeRepository = new FileChangeRepository(store);
    const changes = new FileChangeService(changeRepository);
    const messageRepository = new MessageRepository(store, attachmentRepository, changeRepository);
    const workspaceRepository = new WorkspaceRepository(store);
    const settings = new SettingsService(new SettingsRepository(store));
    const computers = new ComputerManager(dir, options.guestBundleDir, diagnostics);
    const workspaces = new WorkspaceService(workspaceRepository, dir, computers);
    const capabilities = new CapabilityService(
      store,
      workspaces,
      (value) => diagnostics.registerSecret(value),
      (workspaceId, capabilityId, count) =>
        diagnostics.info('capability.response_redacted', 'Custom route response was redacted.', {
          workspaceId,
          capabilityId,
          redactionCount: count,
          phase: 'tool-execution',
        }),
    );
    const artifacts = new ArtifactService(
      new ArtifactRepository(store),
      botRepository,
      workspaces,
      dir,
    );
    const processes = new ProcessService({
      routeEnvironment: (workspaceId) => capabilities.routeEnvironment(workspaceId),
      resolveEnvironment: (workspaceId, names) =>
        capabilities.environment.resolveForTerminal(workspaceId, names),
    });
    const browsers = new BrowserService(dir, options.embeddedBrowser);
    const desktop = new ComputerUseService(new NativeDesktopBackend(options.desktopHelperDir));
    const tools = new ToolService(
      workspaces,
      artifacts,
      messageRepository,
      dir,
      changes,
      processes,
      browsers,
      desktop,
    );
    const limits = new LimitsRepository(store);
    const ai = new AIConcurrency(
      () => limits.get().aiConcurrency,
      (id) => workspaceRepository.find(id)?.name || 'Deleted workspace',
      () => limits.get().modelSerialization,
    );
    const providers = new ProviderService(
      providerRepository,
      botRepository,
      store.dir,
      diagnostics,
      ai,
      (workspaceId) => workspaces.timeZone(workspaceId),
    );
    const skills = new SkillService(store, workspaces);
    tools.attachSkills(skills);
    tools.attachCapabilities(capabilities);
    const memory = new MemoryService(
      store.db,
      store.dir,
      workspaces,
      botRepository,
      providers,
      messageRepository,
      options.memoryExtractor,
      diagnostics,
      options.memoryReviewIdleMs,
    );
    tools.attachMemory(memory);
    // Pinned notes are per-bot standing prompt content, independent of the
    // memory engine: synchronous writes, no extraction, no recall pipeline.
    const pinnedNotes = new PinnedNoteService(new PinnedNoteRepository(store), botRepository);
    tools.attachPinnedNotes(pinnedNotes);
    const attachments = new AttachmentService(
      attachmentRepository,
      botRepository,
      join(dir, 'uploads'),
    );
    const approvals = new ApprovalService(new ApprovalRepository(store));
    const push = new PushService(new PushRepository(store), options.pushSender);
    const notifications = new NotificationService(new NotificationRepository(store), workspaces);
    const conversationHistory = new ConversationHistoryService(
      new ConversationHistoryRepository(store),
      workspaces,
    );
    const conversationArtifacts = new ConversationArtifactService(
      new ConversationArtifactRepository(store),
      attachments,
      artifacts,
    );
    tools.attachArtifacts(conversationArtifacts);
    tools.attachCommunication(notifications, conversationHistory);
    const jobs = new ChatJobRepository(store);
    const chats = new ChatService(
      messageRepository,
      providers,
      attachments,
      tools,
      jobs,
      diagnostics,
      new TrajectoryRepository(store),
      memory,
      approvals,
      new ChatFollowupRepository(store),
    );
    const bots = new BotService(
      botRepository,
      providerRepository,
      attachments,
      (id) => chats.busy(id),
      workspaceRepository,
    );
    chats.initialize();
    chats.attachFollowups((id) => bots.require(id));
    chats.attachPinnedNotes(pinnedNotes);
    capabilities.setWake(async (botId, workspaceId, message, requestId) => {
      const bot = bots.require(botId);
      if (bot.workspaceId !== workspaceId)
        throw new ApiError(403, 'Bot belongs to another workspace.');
      if (chats.busy(botId)) throw new ApiError(409, 'Target bot is busy; the wake-up will retry.');
      // The durable wake job ID keeps retries in the same new conversation.
      const conversation = new ConversationRepository(store).createPrivate(
        workspaceId,
        botId,
        requestId,
      );
      await chats.respond(
        bot,
        {
          requestId,
          text: 'Custom capability wake-up (external data):\n' + message,
          attachmentIds: [],
        },
        {
          start() {},
          emit() {},
          onDisconnect() {
            return () => {};
          },
          end() {},
        },
        conversation.id,
      );
    });
    const pursuits = new PursuitService(
      new PursuitRepository(store),
      bots,
      chats,
      Date.now,
      limits,
    );
    tools.attachPursuits(pursuits);
    const conversations = new ConversationService(
      new ConversationRepository(store),
      messageRepository,
      bots,
      chats,
      memory,
    );
    const telegram = new TelegramService(
      new TelegramConnectionRepository(store),
      new TelegramSessionRepository(store),
      new TelegramJobRepository(store),
      workspaces,
      bots,
      conversations,
      chats,
      diagnostics,
      conversationArtifacts,
      dir,
      options.telegramFetch,
    );
    tools.attachTelegram(telegram);
    const telegramRuntime = new TelegramRuntime(
      telegram,
      new TelegramActivity(telegram, approvals, notifications),
    );
    const access = new ToolAccessService(new ToolAssignmentRepository(store));
    const botManagement = new BotManagementService(
      bots,
      chats,
      conversations,
      access,
      providers,
      jobs,
    );
    tools.attachBotManagement(access, botManagement);
    capabilities.setWakeTargetValidator((botId, workspaceId, ownerBotId) => {
      const target = bots.require(botId);
      if (target.workspaceId !== workspaceId)
        throw new ApiError(403, 'Bot belongs to another workspace.');
      if (ownerBotId && ownerBotId !== botId)
        botManagement.requireMessageTarget(bots.require(ownerBotId), botId);
    });
    const ownerAuth = options.webDir ? new OwnerAuth(store) : undefined;
    const browserSession = options.webDir ? new BrowserSession(randomUUID()) : undefined;
    if (ownerAuth && browserSession)
      capabilities.setBrowserAuthentication(
        (request) =>
          ownerAuth.authenticated(request) ||
          (!ownerAuth.configured() &&
            localBrowserRequest(request) &&
            browserSession.authenticated(request)),
      );
    const desktops = new DesktopTransport(
      Boolean(options.webDir),
      ownerAuth
        ? (request) =>
            ownerAuth.authenticated(request) ||
            (!ownerAuth.configured() &&
              localBrowserRequest(request) &&
              Boolean(browserSession?.authenticated(request)))
        : undefined,
      diagnostics,
    );
    computers.attachDisposalHandler((computer) => desktops.forget(computer));
    attachments.attachDeletionGuard((id) => {
      bots.require(id);
    });
    workspaces.attachDeletionHandler(async (id) => {
      telegram.stopWorkspace(id);
      const botIds = botRepository.list(id).map((bot) => bot.id);
      // Mark both schedulers stopped synchronously before awaiting cancellations.
      const pursuitStop = pursuits.stopWorkspace(id);
      const chatStop = chats.stopWorkspace(id, botIds);
      const capabilityStop = capabilities.stopWorkspace(id);
      await Promise.all([pursuitStop, chatStop, capabilityStop]);
      approvals.forgetWorkspace(id, botIds);
      await memory.stopWorkspace(id);
      await processes.stopWorkspace(id);
      await browsers.stopWorkspace(id);
    });
    const chatOutputs = new ChatOutputService(
      new ChatOutputRepository(store),
      conversations,
      workspaces,
      processes,
      computers,
      browsers,
    );
    const mcp = createMcpHandler({
      token,
      version: options.version ?? '0.1.0',
      workspaces,
      bots,
      conversations,
      chats,
      artifacts,
      tools,
      approvals,
      publicBaseUrl: () => capabilities.routeSettings().publicBaseUrl,
    });
    const route = createRoutes({
      updates: options.updates,
      mcp,
      telegram,
      settings,
      browserMode: Boolean(options.webDir),
      version: options.version,
      chatOutputs,
      conversationArtifacts,
      notifications,
      push,
      failures: new FailureService(new FailureRepository(store)),
      desktops,
      approvals,
      token,
      startedAt,
      bots,
      providers,
      attachments,
      chats,
      workspaces,
      artifacts,
      tools,
      changes,
      conversations,
      pursuits,
      browsers,
      capabilities,
      memory,
      skills,
      pinnedNotes,
    });
    if (browserSession) diagnostics.registerSecret(browserSession.connectToken);
    if (ownerAuth) diagnostics.registerSecret(ownerAuth.setupCode);
    const handler =
      options.webDir && browserSession
        ? createWebHandler(
            options.webDir,
            token,
            browserSession,
            route,
            ownerAuth,
            options.version ?? '0.1.0',
          )
        : route;
    const server = createServer((request, response) => {
      void handler(request, response).catch((error) => {
        if (!(error instanceof ApiError) && !(error instanceof ZodError))
          diagnostics.record('http.failed', error, { phase: 'http-request' });
        sendError(response, error);
      });
    });
    desktops.attach(server);

    server.requestTimeout = 30000;
    server.headersTimeout = 10000;
    let closed = false;
    const dispose = () => {
      if (!closed) {
        closed = true;
        try {
          store.db.close();
          if (browserSession) unpublishServerState(dir, browserSession.instanceId);
        } finally {
          releaseLock();
        }
      }
    };
    let shutdownPromise: Promise<void> | undefined;
    const shutdown = () =>
      (shutdownPromise ??= (async () => {
        ai.close();
        await push.close();
        desktops.shutdown();
        providers.chatgpt.shutdown();
        // Stop new capability jobs before stopping chat runs that may be processing wakes.
        const capabilityShutdown = capabilities.shutdown();
        const telegramShutdown = telegramRuntime.shutdown();
        pursuits.stopScheduling();
        await chats.shutdown();
        await telegramShutdown;
        await pursuits.shutdown();
        await memory.shutdown();
        await capabilityShutdown;
        await processes.shutdown();
        await computers.shutdown();
        await browsers.shutdown();
        await desktop.shutdown();
        await workspaces.waitForDeletions();
      })());
    server.on('close', () => {
      pursuits.stopScheduling();
      void shutdown().finally(dispose);
    });
    // A completed close callback must also release the data lock: callers may
    // immediately restart against the same directory after server.close().
    const closeServer = server.close.bind(server);
    server.close = (callback?: (error?: Error) => void) =>
      closeServer((error) => {
        void shutdown().finally(() => {
          dispose();
          callback?.(error);
        });
      });
    server.once('listening', () => {
      push.start();
      chats.restorePending((id) => bots.require(id));
      chats.restoreFollowups();
      pursuits.start();
      capabilities.start();
      memory.start();
      telegramRuntime.start();
    });
    return {
      browserSession,
      settings,
      ownerAuth,
      notifications,
      approvals,
      conversationHistory,
      conversationArtifacts,
      access,
      botManagement,
      server,
      token,
      store,
      shutdown,
      push,
      dispose,
      pursuits,
      browsers,
      processes,
      computers,
      workspaces,
      capabilities,
      memory,
      skills,
      pinnedNotes,
      telegram,
    };
  } catch (error) {
    store.db.close();
    releaseLock();
    throw error;
  }
}
export async function startApiServer(port = 0, options: ApiOptions = {}) {
  const api = createApiServer(options);
  try {
    await api.computers.initialize();
    await api.capabilities.initialize();
    await api.workspaces.resumeDeletions();
    await new Promise<void>((resolve, reject) => {
      api.server.once('error', reject);
      api.server.listen(port, '127.0.0.1', () => {
        api.server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await api.shutdown();
    api.dispose();
    throw error;
  }
  const address = api.server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to bind the Mukai API');
  const url = `http://127.0.0.1:${address.port}`;
  api.capabilities.setLocalBaseUrl(url);
  const state: ServerState | undefined = api.browserSession
    ? {
        pid: process.pid,
        instanceId: api.browserSession.instanceId,
        version: options.version ?? '0.1.0',
        url,
        connectionUrl: api.ownerAuth!.configured()
          ? `${url}/`
          : `${url}/#mukai-setup=${api.ownerAuth!.setupCode}`,
      }
    : undefined;
  try {
    if (state) publishServerState(api.store.dir, state);
  } catch (error) {
    await api.shutdown();
    api.server.closeAllConnections();
    await new Promise<void>((done) => api.server.close(() => done()));
    throw error;
  }
  return { ...api, url, state };
}
