import { tool } from 'ai';
import type { Bot, ChatActivity } from '../../../shared/ai';
import { PINNED_NOTE_LIMIT } from '../../../shared/pinnedNotes';
import type { PinnedNoteService } from '../../services/pinnedNoteService';
import { executeRuntime } from '../runtimeContext';
import { pinnedNotesDefinition } from './definition';
import { RUNTIME_TOOL_CALL_LIMIT } from '../../services/responsePolicy';

export function pinnedNotesTools(context: {
  bot: Bot;
  conversationId: string;
  pinnedNotes: PinnedNoteService;
  signal: AbortSignal;
  onActivity: (activity: ChatActivity) => void;
}) {
  const runtime = {
    ...context,
    owner: {
      workspaceId: context.bot.workspaceId,
      botId: context.bot.id,
      conversationId: context.conversationId,
    },
    budget: { remaining: RUNTIME_TOOL_CALL_LIMIT },
  };
  const actor = { kind: 'bot' as const, bot: context.bot };
  return {
    pinned_notes: tool({
      description: pinnedNotesDefinition.runtimeDescription,
      inputSchema: pinnedNotesDefinition.inputSchema,
      execute: (input, options) =>
        executeRuntime(
          runtime,
          options.toolCallId,
          'pinned_notes',
          input.action,
          input.botId || input.noteId || context.bot.id,
          () => {
            switch (input.action) {
              case 'list': {
                const notes = context.pinnedNotes.listFor(actor, input.botId);
                return { limit: PINNED_NOTE_LIMIT, used: notes.length, notes };
              }
              case 'add': {
                if (!input.content) throw new Error('Pinned note add requires content.');
                return {
                  note: context.pinnedNotes.add(actor, {
                    botId: input.botId || context.bot.id,
                    content: input.content,
                    kind: input.kind,
                  }),
                };
              }
              case 'update': {
                if (!input.noteId) throw new Error('Pinned note update requires noteId from list.');
                if (input.content === undefined && input.kind === undefined)
                  throw new Error('Pinned note update requires content or kind.');
                return {
                  note: context.pinnedNotes.update(actor, input.noteId, {
                    content: input.content,
                    kind: input.kind,
                  }),
                };
              }
              case 'remove': {
                if (!input.noteId) throw new Error('Pinned note remove requires noteId from list.');
                context.pinnedNotes.remove(actor, input.noteId);
                return { removed: true };
              }
            }
          },
        ),
    }),
  };
}
