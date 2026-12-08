import { createHash } from 'node:crypto';
import type { Database } from '../db/database';
import { UPLOAD_LIMIT } from '../../shared/ai';

type Reference = { type: 'mukai-checkpoint-media'; hash: string; prefix?: string };
const isReference = (value: unknown): value is Reference =>
  Boolean(
    value &&
    typeof value === 'object' &&
    (value as Reference).type === 'mukai-checkpoint-media' &&
    /^[a-f0-9]{64}$/.test((value as Reference).hash),
  );

/** Private, job-scoped binary storage. SDK messages are hydrated before leaving the repository. */
export class CheckpointMedia {
  constructor(private database: Database) {}

  atomic(operation: () => void) {
    // Steering commits already own a transaction. A savepoint is atomic both
    // inside that transaction and for ordinary standalone checkpoint writes.
    this.database.db.exec('SAVEPOINT checkpoint_media');
    try {
      operation();
      this.database.db.exec('RELEASE checkpoint_media');
    } catch (error) {
      this.database.db.exec('ROLLBACK TO checkpoint_media; RELEASE checkpoint_media');
      throw error;
    }
  }

  encode(value: unknown) {
    const blobs = new Map<string, Buffer>();
    const reference = (value: unknown): unknown => {
      // Preserve URL/provider references. Only inline media belongs in binary storage.
      let bytes: Buffer | undefined;
      let prefix: string | undefined;
      if (typeof value === 'string') {
        let data = value;
        if (data.startsWith('data:')) {
          const comma = data.indexOf(',');
          if (comma < 0 || !data.slice(0, comma).endsWith(';base64')) return value;
          prefix = data.slice(0, comma + 1);
          data = data.slice(comma + 1);
        }
        if (!data.length || data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return value;
        if (data.length > Math.ceil(UPLOAD_LIMIT / 3) * 4)
          throw new Error('Checkpoint media exceeds the 100 MiB file limit.');
        bytes = Buffer.from(data, 'base64');
        if (bytes.toString('base64') !== data) return value;
      } else if (value instanceof Uint8Array) bytes = Buffer.from(value);
      else if (value instanceof ArrayBuffer) bytes = Buffer.from(value);
      if (!bytes) return value;
      if (bytes.length > UPLOAD_LIMIT)
        throw new Error('Checkpoint media exceeds the 100 MiB file limit.');
      const hash = createHash('sha256').update(bytes).digest('hex');
      blobs.set(hash, bytes);
      return {
        type: 'mukai-checkpoint-media',
        hash,
        ...(prefix ? { prefix } : {}),
      } satisfies Reference;
    };
    const json = JSON.stringify(value, (_key, value: unknown) => {
      if (!value || typeof value !== 'object') return value;
      const part = value as Record<string, unknown>;
      if (part.type === 'image') return { ...part, image: reference(part.image) };
      if (part.type !== 'file') return value;
      if (
        part.data &&
        typeof part.data === 'object' &&
        (part.data as { type?: string }).type === 'data'
      ) {
        const data = part.data as Record<string, unknown>;
        return { ...part, data: { ...data, data: reference(data.data) } };
      }
      return { ...part, data: reference(part.data) };
    });
    return { json, blobs };
  }

  store(id: string, blobs: Map<string, Buffer>) {
    const insert = this.database.db.prepare(
      'INSERT OR IGNORE INTO chat_job_media(message_id,hash,bytes) VALUES(?,?,?)',
    );
    for (const [hash, bytes] of blobs) insert.run(id, hash, bytes);
  }

  prune(id: string, ...documents: string[]) {
    const used = new Set<string>();
    for (const json of documents)
      JSON.parse(json, (_key, value: unknown) => {
        if (isReference(value)) used.add(value.hash);
        return value;
      });
    for (const row of this.database.all('SELECT hash FROM chat_job_media WHERE message_id=?', id))
      if (!used.has(String(row.hash)))
        this.database.run('DELETE FROM chat_job_media WHERE message_id=? AND hash=?', id, row.hash);
  }

  decode<T>(id: string, json: string): T {
    const cache = new Map<string, string | undefined>();
    const hydrate = (value: unknown): unknown => {
      if (!isReference(value)) return value;
      if (!cache.has(value.hash)) {
        const row = this.database.db
          .prepare('SELECT bytes FROM chat_job_media WHERE message_id=? AND hash=?')
          .get(id, value.hash);
        const bytes = row?.bytes;
        cache.set(
          value.hash,
          bytes instanceof Uint8Array ? Buffer.from(bytes).toString('base64') : undefined,
        );
      }
      const data = cache.get(value.hash);
      return data === undefined ? undefined : (value.prefix || '') + data;
    };
    return JSON.parse(json, (_key, value: unknown) => {
      if (!value || typeof value !== 'object') return value;
      const part = value as Record<string, unknown>;
      if (part.type !== 'file' && part.type !== 'image') return value;
      const key = part.type === 'image' ? 'image' : 'data';
      const wrapper = part[key];
      const wrapped =
        wrapper && typeof wrapper === 'object' && (wrapper as { type?: string }).type === 'data';
      const data = wrapped ? (wrapper as Record<string, unknown>).data : wrapper;
      if (!isReference(data)) return value;
      const restored = hydrate(data);
      if (restored === undefined)
        return {
          type: 'text',
          text: '[Saved media content is unavailable. No media bytes were delivered; prior text and completed operations remain available.]',
        };
      return { ...part, [key]: wrapped ? { ...(wrapper as object), data: restored } : restored };
    }) as T;
  }
}
