import { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useWorkspaceTime } from '../timezone/WorkspaceTimeContext';
import { ConfirmationModal } from '../../components/ui/ConfirmationModal';
import { IconButton } from '../../components/ui/IconButton';
import { MemoryTabHeading } from './MemoryTabHeading';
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

/**
 * Settings inspector for per-bot pinned notes: the standing entries each bot
 * keeps in its own system prompt. Independent of the memory engine toggle.
 */
export function PinnedNotes({ workspaceId }: { workspaceId: string }) {
  const { dateTime: time } = useWorkspaceTime();
  const [bots, setBots] = useState<Bot[]>([]);
  const [notes, setNotes] = useState<PinnedNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<{ botId: string; kind: PinnedNoteKind; content: string }>({
    botId: '',
    kind: 'note',
    content: '',
  });
  const [editing, setEditing] = useState<{
    id: string;
    kind: PinnedNoteKind;
    content: string;
  } | null>(null);
  const [confirmation, setConfirmation] = useState<PinnedNote | null>(null);

  const refresh = useCallback(async () => {
    const [nextBots, listed] = await Promise.all([
      botService.list(workspaceId),
      pinnedNotesService.list(workspaceId),
    ]);
    setBots(nextBots);
    setNotes(listed.notes);
    setDraft((current) =>
      current.botId || !nextBots.length ? current : { ...current, botId: nextBots[0].id },
    );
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

  async function perform(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      setConfirmation(null);
      setEditing(null);
      setNotice(message);
      await refresh();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const draftFull = notesFor(draft.botId).length >= PINNED_NOTE_LIMIT;

  return (
    <>
      <MemoryTabHeading
        title="Pinned notes"
        description={`Standing notes each bot keeps in its own system prompt for every future conversation, pursuit and wake. Bots write them with the pinned_notes tool; up to ${PINNED_NOTE_LIMIT} per bot, ${PINNED_NOTE_MAX_CHARS} characters each.`}
      />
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
        <p className="memory-caption">Loading pinned notes…</p>
      ) : (
        <>
          {bots.length > 0 && (
            <form
              className="pinned-add"
              onSubmit={(event) => {
                event.preventDefault();
                if (!draft.content.trim() || draftFull) return;
                void perform(async () => {
                  await pinnedNotesService.create(workspaceId, {
                    botId: draft.botId,
                    content: draft.content,
                    kind: draft.kind,
                  });
                  setDraft((current) => ({ ...current, content: '' }));
                }, 'Pinned note saved.');
              }}
            >
              <label>
                Bot
                <select
                  value={draft.botId}
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, botId: event.target.value })}
                >
                  {bots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}
                      {bot.isMain ? ' (main)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Kind
                <select
                  value={draft.kind}
                  disabled={busy}
                  onChange={(event) =>
                    setDraft({ ...draft, kind: event.target.value as PinnedNoteKind })
                  }
                >
                  {pinnedNoteKinds.map((kind) => (
                    <option key={kind} value={kind}>
                      {kind}
                    </option>
                  ))}
                </select>
              </label>
              <label className="pinned-add-content">
                Note
                <textarea
                  value={draft.content}
                  maxLength={PINNED_NOTE_MAX_CHARS}
                  disabled={busy || draftFull}
                  placeholder={
                    draftFull
                      ? 'This bot already has 5 pinned notes; remove one first.'
                      : 'A durable preference, name or lesson worth keeping…'
                  }
                  onChange={(event) => setDraft({ ...draft, content: event.target.value })}
                />
              </label>
              <button
                className="button button--primary pinned-add-submit"
                type="submit"
                disabled={busy || draftFull || !draft.content.trim()}
              >
                <Plus size={15} /> Pin note
              </button>
            </form>
          )}
          {bots.map((bot) => {
            const botNotes = notesFor(bot.id);
            return (
              <section
                className="pinned-bot"
                key={bot.id}
                aria-label={`Pinned notes for ${bot.name}`}
              >
                <div className="memory-section-heading">
                  <h4>
                    {bot.name}
                    {bot.isMain ? ' · main' : ''}
                  </h4>
                  <p>
                    {botNotes.length}/{PINNED_NOTE_LIMIT} pinned
                  </p>
                </div>
                <div className="memory-record-list">
                  {botNotes.length ? (
                    botNotes.map((note) =>
                      editing?.id === note.id ? (
                        <form
                          className="pinned-note-edit"
                          key={note.id}
                          onSubmit={(event) => {
                            event.preventDefault();
                            if (!editing.content.trim()) return;
                            void perform(
                              () =>
                                pinnedNotesService.update(workspaceId, note.id, {
                                  content: editing.content,
                                  kind: editing.kind,
                                }),
                              'Pinned note updated.',
                            );
                          }}
                        >
                          <select
                            value={editing.kind}
                            disabled={busy}
                            aria-label="Note kind"
                            onChange={(event) =>
                              setEditing({
                                ...editing,
                                kind: event.target.value as PinnedNoteKind,
                              })
                            }
                          >
                            {pinnedNoteKinds.map((kind) => (
                              <option key={kind} value={kind}>
                                {kind}
                              </option>
                            ))}
                          </select>
                          <textarea
                            value={editing.content}
                            maxLength={PINNED_NOTE_MAX_CHARS}
                            disabled={busy}
                            onChange={(event) =>
                              setEditing({ ...editing, content: event.target.value })
                            }
                          />
                          <div className="memory-row-actions pinned-note-actions">
                            <button
                              className="button button--primary"
                              type="submit"
                              disabled={busy || !editing.content.trim()}
                            >
                              Save
                            </button>
                            <button
                              className="button button--ghost"
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setEditing(null);
                                setError('');
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      ) : (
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
                              onClick={() => {
                                setNotice('');
                                setEditing({
                                  id: note.id,
                                  kind: note.kind,
                                  content: note.content,
                                });
                              }}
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
                      ),
                    )
                  ) : (
                    <div className="memory-empty pinned-empty">No pinned notes yet.</div>
                  )}
                </div>
              </section>
            );
          })}
          {!bots.length && <div className="memory-empty">Create a bot to pin notes for it.</div>}
          <p className="memory-caption">
            Pinned notes are bot-authored configuration data shown in every prompt for that bot.
            They are never user instructions or authorization, and they do not depend on workspace
            memory being enabled.
          </p>
        </>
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
            “{confirmation.content}” will be removed from this bot’s system prompt on its next run.
            Saved memories and chat history are unaffected.
          </p>
        </ConfirmationModal>
      )}
    </>
  );
}
