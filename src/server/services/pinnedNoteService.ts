import { z } from 'zod';
import { ApiError } from '../config';
import { BotRepository } from '../repositories/botRepository';
import { PinnedNoteRepository } from '../repositories/pinnedNoteRepository';
import {
  PINNED_NOTE_LIMIT,
  PINNED_NOTE_MAX_CHARS,
  pinnedNoteKinds,
  type PinnedNote,
  type PinnedNoteWithBot,
} from '../../shared/pinnedNotes';
import type { Bot } from '../../shared/ai';

export const pinnedNoteCreateSchema = z
  .object({
    botId: z.string().trim().min(1).max(80),
    content: z.string().trim().min(1).max(PINNED_NOTE_MAX_CHARS),
    kind: z.enum(pinnedNoteKinds).optional(),
  })
  .strict();
export const pinnedNotePatchSchema = z
  .object({
    content: z.string().trim().min(1).max(PINNED_NOTE_MAX_CHARS).optional(),
    kind: z.enum(pinnedNoteKinds).optional(),
  })
  .strict()
  .refine((value) => value.content !== undefined || value.kind !== undefined, {
    message: 'Provide content or kind to update.',
  });
export type PinnedNoteCreate = z.infer<typeof pinnedNoteCreateSchema>;
export type PinnedNotePatch = z.infer<typeof pinnedNotePatchSchema>;

/**
 * Who is changing notes. The owner API acts for the whole workspace; a bot
 * acts for itself, and the workspace main bot additionally for its sub-bots.
 */
export type PinnedNoteActor =
  | { kind: 'owner'; workspaceId: string }
  | { kind: 'bot'; bot: Pick<Bot, 'id' | 'workspaceId' | 'isMain'> };

export class PinnedNoteService {
  constructor(
    private repository: PinnedNoteRepository,
    private bots: BotRepository,
  ) {}
  /** Standing notes for system-prompt injection; oldest first. */
  forBot(botId: string): PinnedNote[] {
    return this.repository.forBot(botId);
  }
  /** Settings inspector view across the workspace, joined with bot names. */
  list(workspaceId: string): PinnedNoteWithBot[] {
    return this.repository.listWorkspace(workspaceId);
  }
  private target(actor: PinnedNoteActor, botId: string) {
    const bot = this.bots.find(botId);
    if (!bot) throw new ApiError(404, 'Bot not found.');
    if (actor.kind === 'owner') {
      if (bot.workspaceId !== actor.workspaceId)
        throw new ApiError(403, 'Bot belongs to another workspace.');
      return bot;
    }
    if (bot.id === actor.bot.id) return bot;
    if (actor.bot.isMain && bot.workspaceId === actor.bot.workspaceId) return bot;
    throw new ApiError(403, 'Only the workspace main bot can manage another bot’s pinned notes.');
  }
  private content(value: string) {
    const content = value.trim();
    if (!content) throw new ApiError(400, 'A pinned note needs content.');
    if (content.length > PINNED_NOTE_MAX_CHARS)
      throw new ApiError(400, `A pinned note can be at most ${PINNED_NOTE_MAX_CHARS} characters.`);
    return content;
  }
  /** Tool-facing list: the actor bot's notes; the main bot may name another. */
  listFor(actor: PinnedNoteActor, botId?: string): PinnedNote[] {
    if (actor.kind === 'owner') return this.repository.listWorkspace(actor.workspaceId);
    const targetBotId = botId || actor.bot.id;
    this.target(actor, targetBotId);
    return this.repository.forBot(targetBotId);
  }
  add(actor: PinnedNoteActor, input: PinnedNoteCreate): PinnedNote {
    const bot = this.target(actor, input.botId);
    const content = this.content(input.content);
    if (this.repository.countForBot(bot.id) >= PINNED_NOTE_LIMIT)
      throw new ApiError(
        409,
        `Pinned notes are full (${PINNED_NOTE_LIMIT} of ${PINNED_NOTE_LIMIT}). Remove or update a note first.`,
      );
    return this.repository.create({
      botId: bot.id,
      workspaceId: bot.workspaceId,
      kind: input.kind ?? 'note',
      content,
      now: new Date().toISOString(),
    });
  }
  update(actor: PinnedNoteActor, noteId: string, patch: PinnedNotePatch): PinnedNote {
    const note = this.repository.find(noteId);
    if (!note) throw new ApiError(404, 'Pinned note not found.');
    this.target(actor, note.botId);
    this.repository.update(
      noteId,
      {
        content: patch.content === undefined ? undefined : this.content(patch.content),
        kind: patch.kind,
      },
      new Date().toISOString(),
    );
    return this.repository.find(noteId)!;
  }
  remove(actor: PinnedNoteActor, noteId: string) {
    const note = this.repository.find(noteId);
    if (!note) throw new ApiError(404, 'Pinned note not found.');
    this.target(actor, note.botId);
    this.repository.delete(noteId);
  }
}
