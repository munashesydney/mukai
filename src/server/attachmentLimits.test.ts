import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApiServer } from './app';
import { seedTestBot } from './testFixtures';
import { wavFixture } from './testMediaFixtures';
import { UPLOAD_LIMIT } from '../shared/ai';

it('accepts uploads over the old limit up to 100 MiB without a duration limit, and rejects larger files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mukai-upload-limits-'));
  const api = await startApiServer(0, {
    dataDir: dir,
    memoryExtractor: async () => ({ facts: [] }),
  });
  seedTestBot(api.store);
  try {
    const buffer = Buffer.alloc(UPLOAD_LIMIT + 1);
    wavFixture().copy(buffer);
    for (const size of [11 * 1024 * 1024, UPLOAD_LIMIT, UPLOAD_LIMIT + 1]) {
      buffer.writeUInt32LE(size - 8, 4);
      buffer.writeUInt32LE(size - 44, 40);
      const response = await fetch(api.url + '/bots/scout/attachments', {
        method: 'POST',
        headers: { Authorization: `Bearer ${api.token}`, 'X-Filename': 'recording.wav' },
        body: buffer.subarray(0, size),
      });
      expect(response.status).toBe(size <= UPLOAD_LIMIT ? 201 : 413);
      const result = await response.json();
      if (response.ok)
        expect(result).toMatchObject({ size, kind: 'audio', mediaType: 'audio/wav' });
    }
  } finally {
    await api.shutdown();
    api.server.closeAllConnections();
    await new Promise<void>((done) => api.server.close(() => done()));
    api.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
