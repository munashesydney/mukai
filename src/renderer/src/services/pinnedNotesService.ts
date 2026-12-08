import { api } from './http';
import type { PinnedNote, PinnedNoteKind } from '../../../shared/pinnedNotes';
const scope = (workspaceId: string) => '?workspaceId=' + encodeURIComponent(workspaceId);
export const pinnedNotesService = {
  list: (workspaceId: string) =>
    api<{ notes: PinnedNote[] }>('/memory/pinned' + scope(workspaceId)),
  create: (
    workspaceId: string,
    value: { botId: string; content: string; kind?: PinnedNoteKind },
  ) => api<PinnedNote>('/memory/pinned' + scope(workspaceId), 'POST', value),
  update: (
    workspaceId: string,
    id: string,
    value: { content?: string; kind?: PinnedNoteKind },
  ) => api<PinnedNote>('/memory/pinned/' + encodeURIComponent(id) + scope(workspaceId), 'PUT', value),
  remove: (workspaceId: string, id: string) =>
    api<{ removed: boolean }>('/memory/pinned/' + encodeURIComponent(id) + scope(workspaceId), 'DELETE'),
};
