/**
 * Pinned notes: a small per-bot standing memory whose entries are always
 * present in that bot's system prompt. Deliberately separate from the
 * workspace memory engine: notes are written verbatim and synchronously by the
 * bot itself, are scoped to one bot, and are instructions-shaped content the
 * user can inspect and edit in Settings → Memory.
 */
export const PINNED_NOTE_LIMIT = 5;
export const PINNED_NOTE_MAX_CHARS = 500;
export const pinnedNoteKinds = ['preference', 'fact', 'lesson', 'note'] as const;
export type PinnedNoteKind = (typeof pinnedNoteKinds)[number];
export interface PinnedNote {
  id: string;
  workspaceId: string;
  botId: string;
  kind: PinnedNoteKind;
  content: string;
  createdAt: string;
  updatedAt: string;
}
/** A workspace note joined with its bot's name for the Settings inspector. */
export type PinnedNoteWithBot = PinnedNote & { botName: string };
