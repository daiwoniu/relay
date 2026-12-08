import type { TemporaryNoteChange } from '../../../server/src/storage/temporary-notes-contract';
import { TEMPORARY_NOTES_LIMIT, TEMPORARY_NOTE_MAX_LENGTH, isTemporaryNote, type TemporaryNote } from '../../../server/src/contracts/temporary-notes.ts';
import { ApiError, jsonBody, requestJson } from '../api/client';
import { generateUUID } from '../utils/uuid';
import { readStoredLocalNotes, removeImportedLocalNotes } from './local-notes';

type QueuedChange = { id: string; sequence: number; change: TemporaryNoteChange };
type Batch = { operationId: string; entries: QueuedChange[] };
type NotesResponse = { accountId: string; notes: TemporaryNote[] };
type NotesState = {
  notes: TemporaryNote[];
  ready: boolean;
  storageError: boolean;
  legacyCount: number;
  importPending: boolean;
  limitReached: boolean;
};

const endpoint = '/api/auth/temporary-notes';
const accountStores = new Map<string, NotesSync>();

function canRetryChange({ change }: QueuedChange) {
  // Older builds could queue invalid legacy timestamps. The original stays available for import.
  return change.kind !== 'import' || isTemporaryNote(change.note);
}

export function getNotesSync(accountId: string) {
  let store = accountStores.get(accountId);
  if (!store) {
    store = new NotesSync(accountId);
    accountStores.set(accountId, store);
  }
  return store;
}

class NotesSync {
  private readonly accountId: string;
  private readonly outboxKey: string;
  private readonly listeners = new Set<() => void>();
  private readonly drafts = new Map<string, TemporaryNote>();
  private readonly pending = new Map<string, QueuedChange>();
  private remote: TemporaryNote[] = [];
  private inFlight: Batch | undefined;
  private sequence = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private syncing = false;
  private state: NotesState = {
    notes: [], ready: false, storageError: false, legacyCount: 0, importPending: false, limitReached: false,
  };

  constructor(accountId: string) {
    this.accountId = accountId;
    this.outboxKey = `relay.temporary-notes-outbox.${accountId}`;
    try {
      const raw = sessionStorage.getItem(this.outboxKey);
      if (raw) {
        const outbox = JSON.parse(raw) as { pending: QueuedChange[]; inFlight?: Batch };
        for (const entry of outbox.pending.filter(canRetryChange)) {
          this.pending.set(entry.id, entry);
          this.sequence = Math.max(this.sequence, entry.sequence);
        }
        if (outbox.inFlight?.entries.every(canRetryChange)) this.inFlight = outbox.inFlight;
        for (const entry of this.inFlight?.entries ?? []) this.sequence = Math.max(this.sequence, entry.sequence);
        this.persistOutbox();
      }
    } catch { /* A fresh outbox can still sync normally. */ }
    this.publish({ legacyCount: readStoredLocalNotes().length });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.removeEmptyNotes();
    };
  };

  getState = () => this.state;

  private acceptRemote(response: NotesResponse) {
    if (response.accountId !== this.accountId || !Array.isArray(response.notes) || !response.notes.every(isTemporaryNote)) {
      throw new Error('便签账号或响应不匹配');
    }
    this.remote = response.notes;
  }

  flushPending = () => {
    if (this.pending.size || this.inFlight) void this.sync();
  };

  private publish(patch: Partial<NotesState> = {}) {
    const notes = new Map(this.remote.map((note) => [note.id, note]));
    for (const { id, change } of this.pending.values()) {
      if (change.kind === 'delete') notes.delete(id);
      if (change.kind === 'save') notes.set(id, change.note);
    }
    for (const [id, draft] of this.drafts) notes.set(id, draft);
    this.state = {
      ...this.state,
      ...patch,
      notes: [...notes.values()].sort((a, b) => b.createdAt - a.createdAt || Number(a.id > b.id) - Number(a.id < b.id)),
      importPending: [...this.pending.values()].some(({ change }) => change.kind === 'import'),
    };
    for (const listener of this.listeners) listener();
  }

  private persistOutbox() {
    try {
      if (!this.pending.size && !this.inFlight) sessionStorage.removeItem(this.outboxKey);
      else sessionStorage.setItem(this.outboxKey, JSON.stringify({ pending: [...this.pending.values()], inFlight: this.inFlight }));
    } catch { /* In-memory edits still retry while the page is available. */ }
  }

  private scheduleSync() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.sync(); }, 450);
  }

  private queue(changes: TemporaryNoteChange[]) {
    if (!changes.length) return;
    for (const change of changes) {
      const id = change.kind === 'delete' ? change.id : change.note.id;
      this.pending.set(id, { id, change, sequence: ++this.sequence });
    }
    this.persistOutbox();
    this.publish();
    this.scheduleSync();
  }

  sync = async () => {
    if (this.syncing) return;
    clearTimeout(this.timer);
    this.syncing = true;
    let canDrain = false;
    try {
      const options = { cache: 'no-store' as const, timeoutMs: 8_000 };
      if (!this.inFlight && this.pending.size) {
        const remoteIds = new Set(this.remote.map(({ id }) => id));
        const priority = ({ id, change }: QueuedChange) => {
          if (change.kind === 'delete') return 0;
          return change.kind === 'save' && remoteIds.has(id) ? 1 : 2;
        };
        const entries = [...this.pending.values()].sort((a, b) => priority(a) - priority(b));
        this.inFlight = { operationId: generateUUID(), entries: entries.slice(0, TEMPORARY_NOTES_LIMIT) };
        this.persistOutbox();
      }
      if (this.inFlight) {
        const batch = this.inFlight;
        const response = await requestJson<NotesResponse & { rejectedIds: string[] }>(endpoint, {
          ...options,
          headers: { 'x-relay-operation-id': batch.operationId },
          method: 'PATCH',
          keepalive: true,
          ...jsonBody({ accountId: this.accountId, operationId: batch.operationId, changes: batch.entries.map(({ change }) => change) }),
        });
        if (!Array.isArray(response.rejectedIds) || !response.rejectedIds.every((id) => batch.entries.some((entry) => entry.id === id))) {
          throw new Error('便签保存响应不匹配');
        }
        this.acceptRemote(response);
        const rejected = new Set(response.rejectedIds);
        const imported = new Map<string, TemporaryNote>();
        canDrain = batch.entries.some(({ id, sequence }) => !rejected.has(id) || this.pending.get(id)?.sequence !== sequence);
        for (const { id, change, sequence } of batch.entries) {
          if (rejected.has(id)) continue;
          if (this.pending.get(id)?.sequence === sequence) this.pending.delete(id);
          if (change.kind === 'import') imported.set(id, change.note);
        }
        if (imported.size) removeImportedLocalNotes(imported);
        this.inFlight = undefined;
        this.persistOutbox();
        this.publish({ ready: true, storageError: false, limitReached: rejected.size > 0, legacyCount: readStoredLocalNotes().length });
      } else {
        this.acceptRemote(await requestJson<NotesResponse>(endpoint, options));
        this.publish({ ready: true, storageError: false, legacyCount: readStoredLocalNotes().length });
        canDrain = true;
      }
    } catch (error) {
      if (error instanceof ApiError && error.data?.code === 'OPERATION_EXPIRED') {
        this.inFlight = undefined;
        this.persistOutbox();
      }
      this.publish({ storageError: true });
    } finally {
      this.syncing = false;
      if (canDrain && this.pending.size) this.scheduleSync();
    }
  };

  createNote = () => {
    if (!this.state.ready || this.state.notes.length >= TEMPORARY_NOTES_LIMIT) return null;
    const now = Date.now();
    const note = { id: generateUUID(), content: '', createdAt: now, updatedAt: now };
    this.drafts.set(note.id, note);
    this.publish();
    return note;
  };

  updateNote = (id: string, content: string) => {
    const current = this.state.notes.find((note) => note.id === id);
    content = content.slice(0, TEMPORARY_NOTE_MAX_LENGTH);
    if (!current || current.content === content) return;
    const note = { ...current, content, updatedAt: Date.now() };
    this.drafts.delete(id);
    if (content.trim()) {
      this.queue([{ kind: 'save', note }]);
    } else {
      this.drafts.set(id, note);
      if (current.content.trim()) this.queue([{ kind: 'delete', id }]);
      else this.publish();
    }
  };

  removeNote = (id: string) => {
    const note = this.state.notes.find((entry) => entry.id === id);
    if (!note) return null;
    if (this.drafts.delete(id)) this.publish();
    else this.queue([{ kind: 'delete', id }]);
    return note;
  };

  restoreNote = (note: TemporaryNote | null) => {
    if (!note || this.state.notes.length >= TEMPORARY_NOTES_LIMIT || this.state.notes.some(({ id }) => id === note.id)) return;
    if (note.content.trim()) this.queue([{ kind: 'save', note }]);
    else {
      this.drafts.set(note.id, note);
      this.publish();
    }
  };

  removeEmptyNotes = () => {
    if (!this.drafts.size) return;
    this.drafts.clear();
    this.publish();
  };

  importLegacyNotes = () => {
    if (!this.state.ready || this.state.importPending) return;
    const ids = new Set(this.state.notes.map((note) => note.id));
    let available = TEMPORARY_NOTES_LIMIT - ids.size;
    const changes: TemporaryNoteChange[] = [];
    for (const note of readStoredLocalNotes()) {
      if (this.pending.has(note.id)) continue;
      if (!ids.has(note.id)) {
        if (available <= 0) continue;
        available--;
      }
      changes.push({ kind: 'import', note });
    }
    this.queue(changes);
  };
}
