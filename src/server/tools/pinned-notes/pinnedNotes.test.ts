import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startApiServer } from '../../app';
import { seedTestBot } from '../../testFixtures';
import { scoutBot } from '../../services/botService';
import { BotRepository } from '../../repositories/botRepository';
import type { Bot, ChatActivity, ToolInfo } from '../../../shared/ai';
import type { PinnedNote } from '../../../shared/pinnedNotes';
import { PINNED_NOTE_LIMIT } from '../../../shared/pinnedNotes';
import { pinnedNotesTools } from './execute';
import { pinnedNotesDefinition } from './definition';
import { workspaceToolIds } from '../../../shared/toolAssignments';
import { toolCatalog } from '../registry';

let dir: string;
let api: Awaited<ReturnType<typeof startApiServer>>;
async function request<T>(path: string, method = 'GET', value?: unknown) {
  const response = await fetch(api.url + path, {
    method,
    headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  return { status: response.status, data: (await response.json()) as T };
}
function toolsFor(bot: Bot, onActivity: (activity: ChatActivity) => void = () => {}) {
  return pinnedNotesTools({
    bot,
    conversationId: 'pinned-conversation',
    pinnedNotes: api.pinnedNotes,
    signal: new AbortController().signal,
    onActivity,
  });
}
const invoke = (
  tools: ReturnType<typeof toolsFor>,
  input: Parameters<NonNullable<(typeof tools)['pinned_notes']['execute']>>[0],
) => tools.pinned_notes.execute!(input, { toolCallId: randomUUID(), messages: [], context: {} });
/** Reads the saved note out of a successful tool result without union-cast noise. */
const noteOf = (output: unknown): PinnedNote =>
  (output as { result: { note: PinnedNote } }).result.note;
const subBotInput = (name: string) => ({
  name,
  role: 'Researcher',
  instructions: 'Help with the task.',
  providerId: null,
  model: null,
  supportsImages: null,
  avatar: 'nova',
  workspaceId: 'default',
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mukai-pinned-notes-test-'));
  api = await startApiServer(0, { dataDir: dir });
  seedTestBot(api.store);
});
afterEach(async () => {
  api.server.closeAllConnections();
  await new Promise<void>((resolve) => api.server.close(() => resolve()));
  expect(dir.startsWith(join(tmpdir(), 'mukai-pinned-notes-test-'))).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

describe('pinned notes', () => {
  it('registers as a default per-bot tool with a bounded schema', async () => {
    expect(workspaceToolIds).toContain('pinned_notes');
    const entry = toolCatalog().find((tool) => tool.id === 'pinned_notes');
    expect(entry).toMatchObject({
      name: 'Pinned Notes',
      actions: ['list', 'add', 'update', 'remove'],
    });
    const catalog = (await request<ToolInfo[]>('/tools')).data;
    expect(catalog.find((tool) => tool.id === 'pinned_notes')).toMatchObject({
      available: true,
      scope: 'selected-bots',
      counts: {},
    });
    // Required-field enforcement happens at execute time (as with memory);
    // the schema only bounds the shapes the model may send.
    expect(
      pinnedNotesDefinition.inputSchema.safeParse({
        action: 'add',
        content: 'x'.repeat(501),
      }).success,
    ).toBe(false);
    expect(
      pinnedNotesDefinition.inputSchema.safeParse({ action: 'add', content: 'x'.repeat(500) })
        .success,
    ).toBe(true);
    expect(
      pinnedNotesDefinition.inputSchema.safeParse({
        action: 'add',
        content: 'ok',
        kind: 'vibe',
      }).success,
    ).toBe(false);
    expect(
      pinnedNotesDefinition.inputSchema.safeParse({
        action: 'remove',
        noteId: 'x'.repeat(81),
      }).success,
    ).toBe(false);
  });

  it('adds, lists, updates and removes notes through the tool', async () => {
    const bot = (await request<Bot[]>('/bots')).data[0];
    const activities: ChatActivity[] = [];
    const tools = toolsFor(bot, (activity) => activities.push(activity));
    expect(await invoke(tools, { action: 'add' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('requires content'),
    });
    const added = await invoke(tools, {
      action: 'add',
      content: 'User prefers espresso.',
      kind: 'preference',
    });
    expect(added).toMatchObject({
      ok: true,
      result: {
        note: {
          botId: bot.id,
          workspaceId: bot.workspaceId,
          kind: 'preference',
          content: 'User prefers espresso.',
        },
      },
    });
    const note = noteOf(added);
    expect(note.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(note.createdAt).toBe(note.updatedAt);
    expect(await invoke(tools, { action: 'list' })).toMatchObject({
      ok: true,
      result: { limit: PINNED_NOTE_LIMIT, used: 1, notes: [{ id: note.id }] },
    });
    expect(
      await invoke(tools, { action: 'update', noteId: note.id, content: 'User prefers cortado.' }),
    ).toMatchObject({
      ok: true,
      result: { note: { content: 'User prefers cortado.', kind: 'preference' } },
    });
    expect(await invoke(tools, { action: 'update', noteId: note.id })).toMatchObject({
      ok: false,
      error: expect.stringContaining('content or kind'),
    });
    expect(await invoke(tools, { action: 'remove', noteId: randomUUID() })).toMatchObject({
      ok: false,
      error: expect.stringContaining('not found'),
    });
    expect(await invoke(tools, { action: 'remove', noteId: note.id })).toMatchObject({
      ok: true,
      result: { removed: true },
    });
    expect(await invoke(tools, { action: 'list' })).toMatchObject({
      ok: true,
      result: { used: 0, notes: [] },
    });
    expect(
      activities
        .filter((activity) => activity.status !== 'running')
        .map((activity) => `${activity.tool}:${activity.action}:${activity.status}`),
    ).toEqual([
      'pinned_notes:add:failed',
      'pinned_notes:add:complete',
      'pinned_notes:list:complete',
      'pinned_notes:update:complete',
      'pinned_notes:update:failed',
      'pinned_notes:remove:failed',
      'pinned_notes:remove:complete',
      'pinned_notes:list:complete',
    ]);
  });

  it('caps five notes per bot and keeps the cap per bot', async () => {
    const main = (await request<Bot[]>('/bots')).data[0];
    const sub = (
      await request<Bot>('/bots', 'POST', subBotInput('Ada'))
    ).data;
    const tools = toolsFor(main);
    for (let index = 0; index < PINNED_NOTE_LIMIT; index++)
      expect(await invoke(tools, { action: 'add', content: `Note ${index}.` })).toMatchObject({
        ok: true,
      });
    expect(await invoke(tools, { action: 'add', content: 'One too many.' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('full'),
    });
    // The cap belongs to each bot, not the workspace.
    const subTools = toolsFor(sub);
    expect(
      await invoke(subTools, { action: 'add', content: 'Ada keeps her own note.' }),
    ).toMatchObject({ ok: true });
    expect(api.pinnedNotes.forBot(main.id)).toHaveLength(PINNED_NOTE_LIMIT);
    expect(api.pinnedNotes.forBot(sub.id)).toHaveLength(1);
  });

  it('scopes bot writes to its own notes and lets the main bot manage sub-bot notes', async () => {
    const main = (await request<Bot[]>('/bots')).data[0];
    const sub = (
      await request<Bot>('/bots', 'POST', subBotInput('Ada'))
    ).data;
    const subTools = toolsFor(sub);
    const subNote = await invoke(subTools, { action: 'add', content: 'Sub note.' });
    expect(subNote).toMatchObject({ ok: true });
    const subNoteId = noteOf(subNote).id;
    const mainTools = toolsFor(main);
    const mainNote = await invoke(mainTools, { action: 'add', content: 'Main note.' });
    const mainNoteId = noteOf(mainNote).id;
    // A sub-bot cannot read, change or remove another bot's notes, even the main bot's.
    expect(await invoke(subTools, { action: 'list', botId: main.id })).toMatchObject({
      ok: false,
      error: expect.stringContaining('main bot'),
    });
    expect(
      await invoke(subTools, { action: 'update', noteId: mainNoteId, content: 'hijack' }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('main bot') });
    expect(
      await invoke(subTools, { action: 'remove', noteId: mainNoteId }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('main bot') });
    expect(
      await invoke(subTools, { action: 'add', botId: main.id, content: 'for main' }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('main bot') });
    // The main bot may inspect and curate any bot in its workspace.
    expect(await invoke(mainTools, { action: 'list', botId: sub.id })).toMatchObject({
      ok: true,
      result: { used: 1, notes: [{ id: subNoteId }] },
    });
    expect(
      await invoke(mainTools, { action: 'update', noteId: subNoteId, kind: 'lesson' }),
    ).toMatchObject({ ok: true, result: { note: { kind: 'lesson', content: 'Sub note.' } } });
    expect(
      await invoke(mainTools, { action: 'remove', noteId: subNoteId }),
    ).toMatchObject({ ok: true, result: { removed: true } });
    // A main bot never reaches bots outside its own workspace.
    api.store.run(
      "INSERT INTO workspaces(id,name,folder,created_at) VALUES('other','Other',NULL,'now')",
    );
    new BotRepository(api.store).create(scoutBot('other', 'other-main'));
    expect(
      await invoke(mainTools, { action: 'add', botId: 'other-main', content: 'elsewhere' }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('main bot') });
  });

  it('serves the Settings inspector routes under /memory/pinned', async () => {
    const bots = (await request<Bot[]>('/bots')).data;
    const created = await request<PinnedNote>('/memory/pinned?workspaceId=default', 'POST', {
      botId: bots[0].id,
      content: 'User prefers espresso.',
      kind: 'preference',
    });
    expect(created.status).toBe(200);
    expect(created.data).toMatchObject({ botId: bots[0].id, kind: 'preference' });
    const listed = await request<{ notes: PinnedNote[] }>('/memory/pinned?workspaceId=default');
    expect(listed.data.notes).toHaveLength(1);
    expect(listed.data.notes[0]).toMatchObject({ botName: bots[0].name, content: created.data.content });
    const updated = await request<PinnedNote>(
      `/memory/pinned/${created.data.id}?workspaceId=default`,
      'PUT',
      { content: 'Updated.' },
    );
    expect(updated.data).toMatchObject({ content: 'Updated.', kind: 'preference' });
    expect(Date.parse(updated.data.updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(updated.data.createdAt),
    );
    // Strict bodies reject unknown fields and empty patches.
    expect(
      (
        await request('/memory/pinned?workspaceId=default', 'POST', {
          botId: bots[0].id,
          content: 'x',
          extra: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(`/memory/pinned/${created.data.id}?workspaceId=default`, 'PUT', {})
      ).status,
    ).toBe(400);
    expect((await request('/memory/pinned?workspaceId=default', 'PUT', {})).status).toBe(405);
    expect(
      (
        await request(
          `/memory/pinned/${randomUUID()}?workspaceId=default`,
          'PUT',
          { content: 'x' },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await request('/memory/pinned?workspaceId=missing', 'POST', {
          botId: bots[0].id,
          content: 'x',
        })
      ).status,
    ).toBe(404);
    expect(
      await request(`/memory/pinned/${created.data.id}?workspaceId=default`, 'DELETE'),
    ).toMatchObject({ data: { removed: true } });
    expect((await request<{ notes: PinnedNote[] }>('/memory/pinned?workspaceId=default')).data)
      .toMatchObject({ notes: [] });
  });

  it('keeps notes working while workspace memory is off and cascades bot deletion', async () => {
    const bot = (await request<Bot[]>('/bots')).data[0];
    api.store.run('UPDATE workspaces SET memory_enabled=0 WHERE id=?', 'default');
    const tools = toolsFor(bot);
    const added = await invoke(tools, { action: 'add', content: 'Stands on its own.' });
    expect(added).toMatchObject({ ok: true });
    expect(api.pinnedNotes.forBot(bot.id)).toHaveLength(1);
    const noteId = noteOf(added).id;
    api.store.run('DELETE FROM bots WHERE id=?', bot.id);
    expect(api.store.all('SELECT * FROM pinned_notes')).toEqual([]);
    expect(api.store.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(await invoke(tools, { action: 'remove', noteId })).toMatchObject({
      ok: false,
      error: expect.stringContaining('not found'),
    });
  });
});
