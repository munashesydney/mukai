import { useEffect, useSyncExternalStore } from 'react';
import type { ChatEvent, FollowupAction } from '../../../../shared/ai';
import { UPLOAD_LIMIT, UPLOAD_LIMIT_MB, ATTACHMENT_LIMIT } from '../../../../shared/ai';
import { appendResponseText, upsertResponsePart } from '../../../../shared/responseParts';
import { chatService } from '../../services/chatService';
import { attachmentService } from '../../services/attachmentService';
import { errorText } from '../../utils/errors';
import type { ChatState, ChatDraft } from '../../models/chat';
import { conversationService } from '../../services/conversationService';
import { chatConversationId } from '../../services/chatTarget';
import { startPoll } from '../../services/poll';
import { approvalStore } from './approvalStore';
import { formatReference } from './messageReference';

function referencedText(state: ChatState) {
  return formatReference(state.text, state.reference);
}

const states = new Map<string, ChatState>();
const listeners = new Set<() => void>();
const active = new Set<string>();
const loading = new Set<string>();
const forgotten = new Set<string>();
const followupWatching = new Set<string>();
const followupVersions = new Map<string, number>();
function get(id: string) {
  if (!states.has(id)) {
    let reference: ChatState['reference'];
    let text = '',
      requestId = crypto.randomUUID();
    try {
      const saved = JSON.parse(
        localStorage.getItem(`mukai.draft.${id}`) ||
          (id.startsWith('private:bot-')
            ? localStorage.getItem(`mukai.draft.${id.slice(12)}`)
            : null) ||
          'null',
      ) as Partial<ChatDraft> | null;
      if (
        typeof saved?.text === 'string' &&
        saved.text.length <= 16000 &&
        typeof saved.requestId === 'string' &&
        /^[a-f0-9-]{36}$/i.test(saved.requestId)
      ) {
        text = saved.text;
        if (typeof saved.reference?.text === 'string' && typeof saved.reference.label === 'string')
          reference = saved.reference;
        requestId = saved.requestId as typeof requestId;
      }
    } catch {
      /* Server-side messages remain authoritative if device storage is unavailable. */
    }
    states.set(id, {
      messages: [],
      loading: true,
      busy: false,
      error: '',
      text,
      reference,
      files: [],
      uploading: false,
      requestId,
      followups: [],
      submittingFollowup: false,
    });
  }
  return states.get(id)!;
}
function update(id: string, value: Partial<ChatState>) {
  if (forgotten.has(id)) return;
  states.set(id, { ...get(id), ...value });
  if ('reference' in value || value.text !== undefined || value.requestId !== undefined) {
    try {
      const state = get(id);
      localStorage.setItem(
        `mukai.draft.${id}`,
        JSON.stringify({
          text: state.text,
          reference: state.reference,
          requestId: state.requestId,
        }),
      );
    } catch {
      /* An unavailable draft cache never prevents sending to the durable backend. */
    }
  }
  listeners.forEach((listener) => listener());
}
export const chatStore = {
  forget(ids: string[]) {
    for (const id of ids) {
      forgotten.add(id);
      states.delete(id);
      active.delete(id);
      loading.delete(id);
      followupWatching.delete(id);
      followupVersions.delete(id);
    }
    listeners.forEach((listener) => listener());
  },
  /**
   * Re-read a conversation. Resolves to false only when the read ran to
   * completion and left the stored state untouched — the signal a poller needs
   * to idle back. Every other outcome (read skipped, failed, or productive)
   * resolves to true so the caller keeps its base cadence.
   */
  async load(id: string): Promise<boolean> {
    if (forgotten.has(id)) return true;
    if (active.has(id) || loading.has(id) || get(id).uploading) return true;
    loading.add(id);
    const previous = get(id);
    try {
      const [messages, files, followups] = await Promise.all([
        chatService.history(id),
        attachmentService.pending(id),
        chatService.followups(id),
      ]);
      if (active.has(id) || get(id).messages !== previous.messages) return true;
      const accepted = messages.find(
        (message) => message.role === 'user' && message.requestId === previous.requestId,
      );
      const acceptedFollowup = followups.find((item) => item.id === previous.requestId);
      const appliedFollowup = messages
        .flatMap((message) => message.parts || [])
        .find((part) => part.type === 'steering' && part.id === previous.requestId);
      if (!messages.some((message) => message.status === 'streaming') && !followups.length)
        followupWatching.delete(id);
      const current = get(id);
      if (
        !current.loading &&
        !current.error &&
        !accepted &&
        !acceptedFollowup &&
        !appliedFollowup &&
        current.messages === messages &&
        current.followups === followups &&
        current.files === files
      )
        // An unchanged poll re-read hands back the very same arrays, so there is
        // no new state to publish — and no transcript to rebuild at one hertz.
        return false;
      update(id, {
        messages,
        followups,
        files: get(id).files === previous.files ? files : get(id).files,
        loading: false,
        busy: messages.some((message) => message.status === 'streaming'),
        error: '',
        ...(accepted || acceptedFollowup || appliedFollowup
          ? {
              text:
                referencedText(get(id)).trim() ===
                (accepted?.content ||
                  acceptedFollowup?.text ||
                  (appliedFollowup?.type === 'steering' ? appliedFollowup.text : ''))
                  ? ''
                  : get(id).text,
              reference:
                referencedText(get(id)).trim() ===
                (accepted?.content ||
                  acceptedFollowup?.text ||
                  (appliedFollowup?.type === 'steering' ? appliedFollowup.text : ''))
                  ? undefined
                  : get(id).reference,
              requestId: crypto.randomUUID(),
            }
          : {}),
      });
      return true;
    } catch (error) {
      update(id, { loading: false, error: errorText(error) });
      return true;
    } finally {
      loading.delete(id);
    }
  },
  reference(id: string, reference: ChatState['reference']) {
    update(id, { reference });
  },
  draft(id: string, text: string) {
    update(id, { text });
  },
  async queue(id: string, botId?: string | null) {
    const state = get(id);
    if (state.submittingFollowup || state.uploading || (!state.text.trim() && !state.files.length))
      return;
    update(id, { submittingFollowup: true, error: '' });
    followupWatching.add(id);
    const version = followupVersions.get(id) || 0;
    try {
      const followups = await chatService.queue(id, {
        id: state.requestId,
        text: referencedText(state).trim(),
        attachmentIds: state.files.map((file) => file.id),
        ...(botId ? { botId } : {}),
      });
      update(id, {
        ...((followupVersions.get(id) || 0) === version ? { followups } : {}),
        ...(get(id).requestId === state.requestId
          ? {
              text: get(id).text === state.text ? '' : get(id).text,
              reference: get(id).reference === state.reference ? undefined : get(id).reference,
              files: get(id).files.filter(
                (file) => !state.files.some((sent) => sent.id === file.id),
              ),
              requestId: crypto.randomUUID(),
            }
          : {}),
      });
    } catch (caught) {
      update(id, { error: errorText(caught) });
    } finally {
      update(id, { submittingFollowup: false });
    }
  },
  async followup(id: string, input: FollowupAction) {
    if (get(id).submittingFollowup) return false;
    update(id, { submittingFollowup: true, error: '' });
    followupWatching.add(id);
    const version = followupVersions.get(id) || 0;
    try {
      const followups = await chatService.updateFollowup(id, input);
      if ((followupVersions.get(id) || 0) === version) update(id, { followups });
      return true;
    } catch (caught) {
      update(id, { error: errorText(caught) });
      return false;
    } finally {
      update(id, { submittingFollowup: false });
    }
  },
  async upload(id: string, files: File[]) {
    if (get(id).uploading || get(id).submittingFollowup) return;
    if (get(id).files.length + files.length > ATTACHMENT_LIMIT) {
      update(id, { error: 'Attach up to four files per message.' });
      return;
    }
    if (files.some((file) => file.size > UPLOAD_LIMIT || file.size === 0)) {
      update(id, { error: `Each file must be between 1 byte and ${UPLOAD_LIMIT_MB} MB.` });
      return;
    }
    update(id, { uploading: true, error: '' });
    try {
      for (const file of files) {
        const attachment = await attachmentService.upload(id, file);
        update(id, { files: [...get(id).files, attachment] });
      }
    } catch (error) {
      update(id, { error: errorText(error) });
    } finally {
      update(id, { uploading: false });
    }
  },
  async removeFile(id: string, fileId: string) {
    if (get(id).submittingFollowup || get(id).uploading) return;
    try {
      await attachmentService.remove(fileId);
      update(id, { files: get(id).files.filter((file) => file.id !== fileId) });
    } catch (error) {
      update(id, { error: errorText(error) });
    }
  },
  async send(id: string, retryId?: string, botId?: string | null) {
    if (get(id).busy && !retryId) return chatStore.queue(id, botId);
    if (get(id).error && !retryId) {
      await chatStore.load(id);
      if (get(id).error) return;
    }
    const state = get(id);
    if (state.busy || state.uploading || (!retryId && !state.text.trim() && !state.files.length))
      return;
    const requestId = retryId || state.requestId;
    const draft = {
      text: state.text,
      reference: state.reference,
      files: state.files,
      requestId: state.requestId,
    };
    const optimisticId = crypto.randomUUID();
    active.add(id);
    // The composer belongs to the next message, not the one being sent: clear it and show the
    // user turn right away. The request still carries the previous requestId, so a send the
    // server never accepts can put the same prompt and the same requestId back.
    if (!retryId) {
      update(id, {
        busy: true,
        error: '',
        text: '',
        reference: undefined,
        files: [],
        requestId: crypto.randomUUID(),
        messages: [
          ...state.messages,
          {
            id: optimisticId,
            requestId,
            botId: '',
            role: 'user',
            content: referencedText(state),
            status: 'complete',
            error: null,
            createdAt: new Date().toISOString(),
            attachments: draft.files,
            authorName: 'You',
          },
        ],
      });
    } else update(id, { busy: true, error: '' });
    let accepted = false;
    const accept = () => {
      if (accepted) return;
      accepted = true;
      if (retryId) return;
      const current = get(id);
      update(id, {
        // The composer was already cleared when the send began; it only needs clearing again if a
        // stall handed the prompt back. Anything the user typed since then stays untouched.
        text: current.text.trim() === draft.text.trim() ? '' : current.text,
        reference: current.reference === draft.reference ? undefined : current.reference,
        files: current.files.filter((file) => !draft.files.some((sent) => sent.id === file.id)),
        requestId: crypto.randomUUID(),
      });
    };
    const restoreDraft = () => {
      if (accepted || retryId) return;
      const current = get(id);
      // A prompt the user replaced with a newer one is theirs to keep, and it needs a fresh
      // request ID. An untouched composer takes back the prompt and reuses its original request
      // ID, so resending is idempotent and a late acceptance is recognised by the next refresh.
      const typed = Boolean(current.text.trim());
      update(id, {
        text: typed ? current.text : draft.text,
        reference: typed || current.reference ? current.reference : draft.reference,
        files: current.files.length ? current.files : draft.files,
        requestId: typed ? current.requestId : draft.requestId,
        messages: current.messages.filter((message) => message.id !== optimisticId),
      });
    };
    // A stream that never produces its first event must not keep this chat marked as
    // mid-request: the normal refresh has to be able to show progress or the failure instead of
    // waiting for the connection itself to close.
    let received = false;
    const firstEvent = setTimeout(() => {
      if (received) return;
      // Release the chat so the normal refresh can show server-side progress, and hand the
      // prompt back to the composer. If the request turns out to have been accepted after all,
      // the next refresh recognises its requestId in the history and clears the draft again.
      active.delete(id);
      restoreDraft();
    }, 8000);
    try {
      const handle = (event: ChatEvent) => {
        received = true;
        if (event.type === 'followups') {
          followupVersions.set(id, (followupVersions.get(id) || 0) + 1);
          if (event.followups.length) followupWatching.add(id);
          update(id, { followups: event.followups });
        } else if (event.type === 'approval') {
          void approvalStore.refresh();
        } else if (event.type === 'start') {
          accept();
          const previous = get(id).messages.filter((message) => message.requestId !== requestId);
          update(id, { messages: [...previous, event.user, event.assistant] });
        } else if (event.type === 'delta')
          update(id, {
            messages: get(id).messages.map((message) =>
              message.id === event.id
                ? {
                    ...message,
                    content: message.content + event.text,
                    parts: event.partId
                      ? appendResponseText(message.parts || [], event.partId, 'text', event.text)
                      : message.parts,
                  }
                : message,
            ),
          });
        else if (event.type === 'reasoning')
          update(id, {
            messages: get(id).messages.map((message) =>
              message.id === event.id
                ? {
                    ...message,
                    reasoning: (message.reasoning || '') + event.text,
                    parts: event.partId
                      ? appendResponseText(
                          message.parts || [],
                          event.partId,
                          'reasoning',
                          event.text,
                        )
                      : message.parts,
                  }
                : message,
            ),
          });
        else if (event.type === 'context')
          update(id, {
            messages: get(id).messages.map((message) =>
              message.id === event.id ? { ...message, contextUsage: event.usage } : message,
            ),
          });
        else if (event.type === 'part')
          update(id, {
            messages: get(id).messages.map((message) =>
              message.id === event.id
                ? { ...message, parts: upsertResponsePart(message.parts || [], event.part) }
                : message,
            ),
          });
        else if (event.type === 'activity')
          update(id, {
            messages: get(id).messages.map((message) =>
              message.id === event.id
                ? {
                    ...message,
                    ...(event.changes ? { changes: event.changes } : {}),
                    activity: message.activity?.some((item) => item.id === event.activity.id)
                      ? message.activity.map((item) =>
                          item.id === event.activity.id ? event.activity : item,
                        )
                      : [...(message.activity || []), event.activity],
                  }
                : message,
            ),
          });
        else {
          if (!accepted) accept();
          update(id, {
            messages: get(id).messages.some((message) => message.id === event.message.id)
              ? get(id).messages.map((message) =>
                  message.id === event.message.id ? event.message : message,
                )
              : [...get(id).messages, event.message],
          });
        }
      };
      await chatService.stream(
        id,
        {
          requestId,
          text: retryId ? '' : referencedText(state),
          ...(retryId && (id.startsWith('private:') || id.startsWith('space:'))
            ? {
                retryMessageId: state.messages.find(
                  (message) => message.requestId === retryId && message.role === 'assistant',
                )?.id,
              }
            : {}),
          attachmentIds: retryId ? [] : state.files.map((file) => file.id),
          ...(id.startsWith('space:')
            ? {
                botId: retryId
                  ? state.messages.find(
                      (message) => message.requestId === retryId && message.role === 'assistant',
                    )?.botId || botId
                  : botId,
              }
            : {}),
        },
        handle,
      );
    } catch (error) {
      // Recover acceptance after a transport failure before the first stream event.
      try {
        const messages = await chatService.history(id);
        if (!accepted && messages.some((message) => message.requestId === requestId)) accept();
        update(id, { messages });
      } catch {
        /* Keep the draft and its request ID: resending is idempotent. */
      }
      // A send the server never took still belongs to the user: put it back in the composer.
      restoreDraft();
      update(id, { error: errorText(error) });
    } finally {
      clearTimeout(firstEvent);
      active.delete(id);
      update(id, { busy: get(id).messages.some((message) => message.status === 'streaming') });
      if (followupWatching.has(id)) await chatStore.load(id);
    }
  },
  async stop(id: string) {
    try {
      await chatService.stop(id);
    } catch (error) {
      update(id, { error: errorText(error) });
    }
  },
  async save(id: string, messageId: string, saved: boolean) {
    try {
      const message = await conversationService.save(chatConversationId(id), messageId, saved);
      update(id, {
        messages: get(id).messages.map((item) =>
          item.id === messageId ? { ...item, saved: message.saved } : item,
        ),
      });
    } catch (caught) {
      update(id, { error: errorText(caught) });
    }
  },
};
function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

export function useConversationsBusy(ids: string[]) {
  return useSyncExternalStore(
    subscribe,
    () => ids.some((id) => states.get(id)?.busy),
    () => ids.some((id) => states.get(id)?.busy),
  );
}

export function useChatBusy(id: string) {
  const busy = useConversationsBusy([id]);
  useEffect(() => {
    if (!busy) return;
    // Keep a recovered/background response current after its chat view unmounts.
    const poll = startPoll(() => (active.has(id) ? undefined : chatStore.load(id)), {
      interval: 1000,
      maxInterval: 4000,
    });
    return () => poll.stop();
  }, [id, busy]);
  return busy;
}

export function useChat(id: string, readOnly = false) {
  const state = useSyncExternalStore(
    subscribe,
    () => get(id),
    () => get(id),
  );
  useEffect(() => {
    // Revalidate cached history on open, including when following a source link.
    let opening = true;
    const poll = startPoll(
      () => {
        if (active.has(id)) return undefined;
        const current = get(id);
        const shouldLoad =
          opening ||
          current.loading ||
          current.busy ||
          readOnly ||
          current.followups.length > 0 ||
          followupWatching.has(id);
        opening = false;
        return shouldLoad ? chatStore.load(id) : undefined;
      },
      // A read-only transcript has no local work to interleave, so it can idle
      // much further back than a conversation the user is typing into.
      { interval: readOnly ? 2500 : 1000, maxInterval: readOnly ? 20000 : 5000 },
    );
    const refresh = () => {
      if (!active.has(id)) void chatStore.load(id);
    };
    window.addEventListener('focus', refresh);
    return () => {
      poll.stop();
      window.removeEventListener('focus', refresh);
    };
  }, [id, readOnly]);
  return state;
}
