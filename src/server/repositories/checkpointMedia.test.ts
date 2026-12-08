import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../db/database';
import { seedTestBot } from '../testFixtures';
import { ChatJobRepository, type ChatCheckpoint } from './chatJobRepository';

let dir: string, database: Database, jobs: ChatJobRepository;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mukai-checkpoint-media-'));
  database = new Database(dir);
  seedTestBot(database);
  for (const id of ['one', 'two'])
    database.run(
      "INSERT INTO messages(id,bot_id,conversation_id,request_id,role,content,status,created_at) VALUES(?,'scout','bot-scout',?,'assistant','','streaming','now')",
      id,
      id,
    );
  jobs = new ChatJobRepository(database);
});
afterEach(() => {
  database.db.close();
  rmSync(dir, { recursive: true, force: true });
});
const checkpoint = (data: string | Uint8Array = 'AAAA'): ChatCheckpoint => ({
  messages: [{ role: 'user', content: [{ type: 'file', mediaType: 'video/mp4', data }] }],
  usage: {
    usedTokens: 16384,
    contextWindow: 256000,
    inputTokens: null,
    outputTokens: null,
    estimated: true,
    runTokens: 0,
    runEstimated: true,
    compactions: 0,
    phase: 'ready',
  },
  steps: 0,
});

it('checkpoints large inline media as job-scoped immutable references and resumes exact bytes after restart', () => {
  const data = Buffer.alloc(27 * 1024 * 1024, 7).toString('base64');
  const value = checkpoint(data);
  jobs.save('one', 'model', value);
  const row = database.get('SELECT checkpoint_json FROM chat_jobs WHERE message_id=?', 'one')!;
  expect(String(row.checkpoint_json).length).toBeLessThan(2000);
  expect(String(row.checkpoint_json)).not.toContain(data.slice(0, 100));
  expect(database.get('SELECT count(*) count FROM chat_job_media')?.count).toBe(1);
  // Repeated checkpoint writes deduplicate the same media.
  jobs.save('one', 'model', value);
  expect(database.get('SELECT count(*) count FROM chat_job_media')?.count).toBe(1);
  database.db.close();
  database = new Database(dir);
  jobs = new ChatJobRepository(database);
  expect(jobs.read('one', 'model')).toEqual(value);
  expect(jobs.read('one', 'different-model')).toBeUndefined();
  jobs.remove('one');
  expect(database.all('SELECT * FROM chat_job_media')).toEqual([]);
});

it('keeps approval results binary-free in JSON, restores typed binary input and prunes dropped media', () => {
  jobs.save('one', 'model', checkpoint(new Uint8Array([1, 2, 3])));
  jobs.approvalCall('one', {
    toolCallId: 'call',
    toolName: 'media',
    input: {},
    batchId: 'batch',
    state: 'running',
  });
  const output = {
    type: 'content' as const,
    value: [
      {
        type: 'file' as const,
        mediaType: 'video/mp4',
        data: { type: 'data' as const, data: Buffer.from('saved video').toString('base64') },
      },
    ],
  };
  jobs.approvalResult('one', 'call', output);
  expect(
    String(database.get('SELECT approval_step_json FROM chat_jobs')?.approval_step_json),
  ).toContain('mukai-checkpoint-media');
  expect(jobs.approvalStep('one')[0].output).toEqual(output);
  expect(database.get('SELECT count(*) count FROM chat_job_media')?.count).toBe(2);
  jobs.save('one', 'model', { ...checkpoint(), messages: [] });
  expect(database.all('SELECT * FROM chat_job_media')).toEqual([]);
});

it('never resolves another job’s media reference and retains legacy inline checkpoints', () => {
  jobs.save('one', 'model', checkpoint());
  const json = String(
    database.get('SELECT checkpoint_json FROM chat_jobs WHERE message_id=?', 'one')
      ?.checkpoint_json,
  );
  database.run(
    'INSERT INTO chat_jobs(message_id,checkpoint_json,fingerprint,updated_at) VALUES(?,?,?,?)',
    'two',
    json,
    'model',
    'now',
  );
  expect(JSON.stringify(jobs.read('two', 'model'))).toContain('Saved media content is unavailable');
  database.run(
    'UPDATE chat_jobs SET checkpoint_json=? WHERE message_id=?',
    JSON.stringify(checkpoint('bGVnYWN5')),
    'two',
  );
  expect(jobs.read('two', 'model')).toEqual(checkpoint('bGVnYWN5'));
  database.run('DELETE FROM messages WHERE id=?', 'one');
  expect(database.all('SELECT * FROM chat_job_media')).toEqual([]);
});

it('joins existing steering transactions and rolls binary data back with the checkpoint', () => {
  expect(() =>
    database.transaction(() => {
      jobs.save('one', 'model', checkpoint());
      jobs.approvalCall('one', {
        toolCallId: 'call',
        toolName: 'media',
        input: {},
        batchId: 'batch',
        state: 'running',
      });
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  expect(database.all('SELECT * FROM chat_jobs')).toEqual([]);
  expect(database.all('SELECT * FROM chat_job_media')).toEqual([]);
  database.transaction(() => jobs.save('one', 'model', checkpoint()));
  expect(jobs.read('one', 'model')).toEqual(checkpoint());
});
