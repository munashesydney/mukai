import { randomBytes } from 'node:crypto';
import type { Database, Row } from '../db/database';
import type { TelegramSession } from '../telegram/types';

export type TelegramContext = Omit<TelegramSession, 'id'> & { id: string };

/** Reply destinations survive outbox cleanup and are scoped to the paired account. */
export class TelegramContextRepository {
  constructor(private database: Database) {}
  private project(row: Row): TelegramContext {
    return {
      id: String(row.id),
      connectionId: String(row.connection_id),
      chatId: Number(row.chat_id),
      workspaceId: String(row.workspace_id),
      botId: String(row.bot_id),
      conversationId: String(row.conversation_id),
      notificationId: (row.notification_id as string | null) ?? undefined,
    };
  }
  remember(session: Omit<TelegramSession, 'id'>) {
    const connection = this.database.get(
      'SELECT authorization_id FROM telegram_connections WHERE id=?',
      session.connectionId,
    );
    if (!connection) throw new Error('Telegram connection is unavailable.');
    const existing = this.database.get(
      `SELECT * FROM telegram_contexts WHERE connection_id=? AND authorization_id=? AND chat_id=?
       AND conversation_id=? AND notification_id IS ?`,
      session.connectionId,
      connection.authorization_id,
      session.chatId,
      session.conversationId,
      session.notificationId ?? null,
    );
    if (existing) return this.project(existing);
    const id = randomBytes(18).toString('base64url');
    this.database.run(
      `INSERT INTO telegram_contexts(id,connection_id,authorization_id,chat_id,workspace_id,bot_id,conversation_id,notification_id)
       VALUES(?,?,?,?,?,?,?,?)`,
      id,
      session.connectionId,
      connection.authorization_id,
      session.chatId,
      session.workspaceId,
      session.botId,
      session.conversationId,
      session.notificationId ?? null,
    );
    return { ...session, id };
  }
  find(connectionId: string, authorizationId: string, chatId: number, id: string) {
    const row = this.database.get(
      'SELECT * FROM telegram_contexts WHERE id=? AND connection_id=? AND authorization_id=? AND chat_id=?',
      id,
      connectionId,
      authorizationId,
      chatId,
    );
    return row ? this.project(row) : undefined;
  }
  reply(connectionId: string, authorizationId: string, chatId: number, messageId: number) {
    const row = this.database.get(
      `SELECT c.* FROM telegram_message_contexts m JOIN telegram_contexts c ON c.id=m.context_id
       WHERE c.connection_id=? AND c.authorization_id=? AND c.chat_id=? AND m.telegram_message_id=?`,
      connectionId,
      authorizationId,
      chatId,
      messageId,
    );
    return row ? this.project(row) : undefined;
  }
  delivered(deliveryId: string, messageId: number) {
    this.database.run(
      `INSERT OR IGNORE INTO telegram_message_contexts(context_id,telegram_message_id)
       SELECT context_id,? FROM telegram_outbox WHERE id=? AND context_id IS NOT NULL AND edit_message_id IS NULL`,
      messageId,
      deliveryId,
    );
  }
  record(contextId: string, messageId: number) {
    this.database.run(
      'INSERT OR IGNORE INTO telegram_message_contexts(context_id,telegram_message_id) VALUES(?,?)',
      contextId,
      messageId,
    );
  }
}
