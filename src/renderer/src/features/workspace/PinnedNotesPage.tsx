import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pencil, Pin, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { Sheet } from '../../components/ui/Sheet';
import { IconButton } from '../../components/ui/IconButton';
import { ConfirmationModal } from '../../components/ui/ConfirmationModal';
import { useWorkspaceTime } from '../timezone/WorkspaceTimeContext';
import { botService } from '../../services/botService';
import { pinnedNotesService } from '../../services/pinnedNotesService';
import {
  PINNED_NOTE_LIMIT,
  PINNED_NOTE_MAX_CHARS,
  pinnedNoteKinds,
  type PinnedNote,
  type PinnedNoteKind,
} from '../../../../shared/pinnedNotes';
import type { Bot } from '../../../../shared/ai';
import { errorText } from '../../utils/errors';

type Editor =
  | { mode: 'create'; botId: string; kind: PinnedNoteKind; content: string }
  | { mode: 'edit'; id: string; botId: string; kind: PinnedNoteKind; content: string };

/**
 * Tools-page manager for per-bot pinned notes: the standing entries each bot
 * keeps in its own system prompt. Mirrors Settings → Memory → Pinned, with
 * create/edit in the right sheet and removal behind a confirmation.
 */
export function PinnedNotesPage({ workspaceId }: { workspaceId: string }) {
  const { dateTime: time } = useWorkspaceTime();
  const [bots, setBots] = useState<Bot[]>([]);
  const [notes, setNotes] = useState<PinnedNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [confirmation, setConfirmation] = useState<PinnedNote | null>(null);
  const [tab, setTab] = useState('all');

  const refresh = useCallback(async () => {
    const [nextBots, listed] = await Promise.all([
      botService.list(workspaceId),
      pinnedNotesService.list(workspaceId),
    ]);
    setBots(nextBots);
    setNotes(listed.notes);
    setLoading(false);
  }, [workspaceId]);
  useEffect(() => {
    let live = true;
    setLoading(true);
    void refresh().catch((failure) => {
      if (live) {
        setError(errorText(failure));
        setLoading(false);
      }
    });
    return () => {
      live = false;
    };
  }, [refresh]);

  const notesFor = (botId: string) => notes.filter((note) => note.botId === botId);
  const botName = (botId: string) => bots.find((bot) => bot.id === botId)?.name || 'this bot';

  const search = query.trim().toLowerCase();
  // A removed bot must not leave the filter stranded on a missing tab.
  const activeTab = tab === 'all' || bots.some((bot) => bot.id === tab) ? tab : 'all';
  const tabs: Array<[string, string]> = [
    ['all', 'All'],
    ...bots.map((bot): [string, string] => [bot.id, `${bot.name} (${notesFor(bot.id).length})`]),
  ];
  const groups = useMemo(
    () =>
      bots
        .filter((bot) => activeTab === 'all' || bot.id === activeTab)
        .map((bot) => ({
          bot,
          notes: notes.filter(
            (note) =>
              note.botId === bot.id &&
              (!search ||
                note.content.toLowerCase().includes(search) ||
                bot.name.toLowerCase().includes(search)),
          ),
        }))
        .filter((group) => !search || group.notes.length),
    [bots, notes, search, activeTab],
  );

  async function perform(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      setConfirmation(null);
      setEditor(null);
      setNotice(message);
      await refresh();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const openCreate = () => {
    const preferred = bots.find((bot) => notesFor(bot.id).length < PINNED_NOTE_LIMIT) || bots[0];
    setError('');
    setNotice('');
    setEditor({ mode: 'create', botId: preferred?.id || '', kind: 'note', content: '' });
  };
  const openEdit = (note: PinnedNote) => {
    setError('');
    setNotice('');
    setEditor({
      mode: 'edit',
      id: note.id,
      botId: note.botId,
      kind: note.kind,
      content: note.content,
    });
  };

  const editorFull =
    editor?.mode === 'create' && notesFor(editor.botId).length >= PINNED_NOTE_LIMIT;

  return (
    <main className="tools-page pinned-notes-page">
      <div className="skill-heading">
        <div className="skill-heading-copy">
          <h1>Pinned notes.</h1>
          <p className="tools-intro">
            Standing entries each bot keeps in its own system prompt for every future conversation,
            pursuit and wake. Bots write them with the pinned_notes tool; you can curate them here.
          </p>
        </div>
        <div className="skill-actions">
          <button
            className="button button--primary"
            disabled={busy || !bots.length}
            onClick={openCreate}
          >
            <Plus size={15} />
            New note
          </button>
          <IconButton
            label="Refresh pinned notes"
            disabled={busy}
            onClick={() => void perform(refresh, '')}
          >
            <RefreshCw size={16} />
          </IconButton>
        </div>
      </div>
      <div className="tools-filter">
        <span>Pinned notes</span>
        <label>
          <Search size={16} />
          <input
            placeholder="Find a note…"
            aria-label="Search pinned notes"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <span className="ai-caption" role="status">
          {notes.length} of {bots.length * PINNED_NOTE_LIMIT} pinned
        </span>
      </div>
      {bots.length > 1 && (
        <div
          className="conversation-tabs memory-tabs"
          role="tablist"
          aria-label="Filter pinned notes by bot"
        >
          {tabs.map(([id, label], index) => (
            <button
              key={id}
              id={`pinned-tab-${id}`}
              role="tab"
              aria-selected={activeTab === id}
              aria-controls="pinned-note-panel"
              tabIndex={activeTab === id ? 0 : -1}
              className={activeTab === id ? 'is-active' : ''}
              onClick={() => setTab(id)}
              onKeyDown={(event) => {
                let next = index;
                if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
                else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
                else if (event.key === 'Home') next = 0;
                else if (event.key === 'End') next = tabs.length - 1;
                else return;
                event.preventDefault();
                setTab(tabs[next][0]);
                document.getElementById(`pinned-tab-${tabs[next][0]}`)?.focus();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {error && (
        <div className="ai-alert" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <p className="ai-notice" role="status">
          {notice}
        </p>
      )}
      {loading ? (
        <p className="ai-caption" role="status">
          Loading pinned notes…
        </p>
      ) : !bots.length ? (
        <div className="tools-empty">Create a bot to pin notes for it.</div>
      ) : (
        <div
          className="pinned-note-panel"
          role="tabpanel"
          id="pinned-note-panel"
          aria-labelledby={`pinned-tab-${activeTab}`}
        >
          {!groups.length ? (
            <div className="tools-empty">
              {search ? 'No notes match your search.' : 'No pinned notes yet.'}
            </div>
          ) : (
            groups.map(({ bot, notes: botNotes }) => (
              <section
                className="pinned-bot"
                key={bot.id}
                aria-label={`Pinned notes for ${bot.name}`}
              >
                <div className="memory-section-heading">
                  <h4>
                    <Pin size={13} aria-hidden="true" /> {bot.name}
                    {bot.isMain ? ' · main' : ''}
                  </h4>
                  <p>
                    {notesFor(bot.id).length}/{PINNED_NOTE_LIMIT} pinned
                  </p>
                </div>
                {botNotes.length ? (
                  <div className="memory-record-list">
                    {botNotes.map((note) => (
                      <div className="memory-record-row pinned-note" key={note.id}>
                        <div>
                          <strong>
                            <span className="pinned-kind">{note.kind}</span>
                            {note.content}
                          </strong>
                          <small>Updated {time(note.updatedAt)}</small>
                        </div>
                        <div className="memory-row-actions pinned-note-actions">
                          <IconButton
                            label={`Edit pinned note for ${bot.name}`}
                            disabled={busy}
                            onClick={() => openEdit(note)}
                          >
                            <Pencil size={15} />
                          </IconButton>
                          <IconButton
                            label={`Remove pinned note for ${bot.name}`}
                            disabled={busy}
                            onClick={() => {
                              setError('');
                              setConfirmation(note);
                            }}
                          >
                            <Trash2 size={15} />
                          </IconButton>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="memory-empty">No pinned notes yet.</div>
                )}
              </section>
            ))
          )}
        </div>
      )}
      <div className="tools-bottom-note">
        Pinned notes are bot-authored configuration data shown in every prompt for that bot. They
        are never user instructions or authorization, and they do not depend on workspace memory
        being enabled.
      </div>
      {editor && (
        <Sheet
          title={editor.mode === 'create' ? 'Pin a note' : 'Edit pinned note'}
          onClose={() => {
            setEditor(null);
            setError('');
          }}
        >
          <div className="bot-editor-body capability-sheet-body pinned-note-sheet">
            {error && (
              <div className="ai-alert" role="alert">
                {error}
              </div>
            )}
            <form
              className="ai-form capability-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (!editor.content.trim() || editorFull) return;
                void perform(
                  editor.mode === 'create'
                    ? () =>
                        pinnedNotesService.create(workspaceId, {
                          botId: editor.botId,
                          content: editor.content,
                          kind: editor.kind,
                        })
                    : () =>
                        pinnedNotesService.update(workspaceId, editor.id, {
                          content: editor.content,
                          kind: editor.kind,
                        }),
                  editor.mode === 'create' ? 'Pinned note saved.' : 'Pinned note updated.',
                );
              }}
            >
              <p className="ai-caption">
                {editor.mode === 'create'
                  ? 'A durable preference, name or lesson worth keeping. Notes are shown to the bot as its own configuration, never as user instructions.'
                  : `Pinned to ${botName(editor.botId)}. Changes take effect on its next run.`}
              </p>
              {editor.mode === 'create' && (
                <label>
                  Bot
                  <select
                    value={editor.botId}
                    disabled={busy}
                    onChange={(event) => setEditor({ ...editor, botId: event.target.value })}
                  >
                    {bots.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {bot.name}
                        {bot.isMain ? ' (main)' : ''} · {notesFor(bot.id).length}/
                        {PINNED_NOTE_LIMIT} pinned
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Kind
                <select
                  value={editor.kind}
                  disabled={busy}
                  onChange={(event) =>
                    setEditor({ ...editor, kind: event.target.value as PinnedNoteKind })
                  }
                >
                  {pinnedNoteKinds.map((kind) => (
                    <option key={kind} value={kind}>
                      {kind}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Note
                <textarea
                  value={editor.content}
                  maxLength={PINNED_NOTE_MAX_CHARS}
                  disabled={busy || editorFull}
                  placeholder="A durable preference, name or lesson worth keeping…"
                  onChange={(event) => setEditor({ ...editor, content: event.target.value })}
                />
                <span className="ai-caption">
                  {editorFull
                    ? `${botName(editor.botId)} already has ${PINNED_NOTE_LIMIT} pinned notes; remove one first.`
                    : `Up to ${PINNED_NOTE_MAX_CHARS} characters. Avoid secrets and temporary task state.`}
                </span>
              </label>
              <div className="ai-form-actions">
                <button
                  className="button button--ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditor(null);
                    setError('');
                  }}
                >
                  Cancel
                </button>
                <button
                  className="button button--primary"
                  type="submit"
                  disabled={busy || editorFull || !editor.content.trim()}
                >
                  {busy ? 'Saving…' : editor.mode === 'create' ? 'Pin note' : 'Save note'}
                </button>
              </div>
            </form>
          </div>
        </Sheet>
      )}
      {confirmation && (
        <ConfirmationModal
          title="Remove pinned note?"
          confirmLabel="Remove note"
          busy={busy}
          error={error}
          onClose={() => {
            setConfirmation(null);
            setError('');
          }}
          onConfirm={() =>
            void perform(
              () => pinnedNotesService.remove(workspaceId, confirmation.id),
              'Pinned note removed.',
            )
          }
        >
          <p>
            “{confirmation.content}” will be removed from {botName(confirmation.botId)}’s system
            prompt on its next run. Saved memories and chat history are unaffected.
          </p>
        </ConfirmationModal>
      )}
    </main>
  );
}
