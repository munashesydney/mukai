import { randomUUID } from 'node:crypto';
import type { Database, Row } from '../db/database';
import type { PinnedNote, PinnedNoteKind, PinnedNoteWithBot } from '../../shared/pinnedNotes';

/** Thin storage for per-bot standing notes; policy lives in PinnedNoteService. */
export class PinnedNoteRepository {
  constructor(private database: Database) {}
  private project(row: Row): PinnedNote {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      botId: String(row.bot_id),
      kind: row.kind as PinnedNoteKind,
      content: String(row.content),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
  forBot(botId: string): PinnedNote[] {
    return this.database
      .all('SELECT * FROM pinned_notes WHERE bot_id=? ORDER BY created_at,id', botId)
      .map((row) => this.project(row));
  }
  countForBot(botId: string) {
    return Number(
      this.database.get('SELECT count(*) AS count FROM pinned_notes WHERE bot_id=?', botId)
        ?.count || 0,
    );
  }
  find(id: string): PinnedNote | undefined {
    const row = this.database.get('SELECT * FROM pinned_notes WHERE id=?', id);
    return row ? this.project(row) : undefined;
  }
  listWorkspace(workspaceId: string): PinnedNoteWithBot[] {
    return this.database
      .all(
        `SELECT n.*, b.name AS bot_name FROM pinned_notes n
         JOIN bots b ON b.id=n.bot_id WHERE n.workspace_id=?
         ORDER BY b.name, n.created_at, n.id`,
        workspaceId,
      )
      .map((row) => ({ ...this.project(row), botName: String(row.bot_name) }));
  }
  create(input: {
    botId: string;
    workspaceId: string;
    kind: PinnedNoteKind;
    content: string;
    now: string;
  }): PinnedNote {
    const id = randomUUID();
    this.database.run(
      'INSERT INTO pinned_notes(id,workspace_id,bot_id,kind,content,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
      id,
      input.workspaceId,
      input.botId,
      input.kind,
      input.content,
      input.now,
      input.now,
    );
    return {
      id,
      workspaceId: input.workspaceId,
      botId: input.botId,
      kind: input.kind,
      content: input.content,
      createdAt: input.now,
      updatedAt: input.now,
    };
  }
  update(id: string, patch: { content?: string; kind?: PinnedNoteKind }, now: string) {
    this.database.run(
      'UPDATE pinned_notes SET content=COALESCE(?,content), kind=COALESCE(?,kind), updated_at=? WHERE id=?',
      patch.content ?? null,
      patch.kind ?? null,
      now,
      id,
    );
  }
  delete(id: string) {
    this.database.run('DELETE FROM pinned_notes WHERE id=?', id);
  }
}
