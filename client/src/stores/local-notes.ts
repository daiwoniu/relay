import {
  TEMPORARY_NOTES_LIMIT, TEMPORARY_NOTE_MAX_LENGTH, isTemporaryNote, isTemporaryNoteTimestamp,
  type TemporaryNote,
} from '../../../server/src/contracts/temporary-notes.ts';

export const LOCAL_NOTES_STORAGE_KEY = 'relay.local-notes.v1';

interface LocalNotesStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function getBrowserStorage(): LocalNotesStorage | null {
  return typeof localStorage === 'undefined' ? null : localStorage;
}

function normalizeStoredNote(raw: unknown): TemporaryNote | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<TemporaryNote>;
  if (typeof candidate.content !== 'string') return null;
  const content = candidate.content.slice(0, TEMPORARY_NOTE_MAX_LENGTH);
  const createdAt = isTemporaryNoteTimestamp(candidate.createdAt) ? candidate.createdAt : 0;
  const updatedAt = isTemporaryNoteTimestamp(candidate.updatedAt) ? candidate.updatedAt : createdAt;
  const note = { id: candidate.id, content, createdAt, updatedAt };
  return isTemporaryNote(note) ? note : null;
}

function readLegacyEntries(storage?: LocalNotesStorage | null): unknown[] {
  const raw = storage?.getItem(LOCAL_NOTES_STORAGE_KEY);
  if (!raw) return [];
  const parsed = JSON.parse(raw) as { version?: unknown; notes?: unknown } | null;
  return parsed?.version === 1 && Array.isArray(parsed.notes) ? parsed.notes : [];
}

export function readStoredLocalNotes(storage?: LocalNotesStorage): TemporaryNote[] {
  try {
    const notes = new Map<string, TemporaryNote>();
    for (const raw of readLegacyEntries(storage ?? getBrowserStorage())) {
      const note = normalizeStoredNote(raw);
      if (!note || notes.has(note.id)) continue;
      notes.set(note.id, note);
      if (notes.size === TEMPORARY_NOTES_LIMIT) break;
    }
    return [...notes.values()];
  } catch {
    return [];
  }
}

export function removeImportedLocalNotes(
  imported: ReadonlyMap<string, TemporaryNote>,
  storage?: LocalNotesStorage,
) {
  try {
    storage ??= getBrowserStorage() ?? undefined;
    if (!storage) return;
    const original = readLegacyEntries(storage);
    const notes = original.filter((raw) => {
      const note = normalizeStoredNote(raw);
      if (!note) return true;
      const saved = imported.get(note.id);
      return !saved || saved.content !== note.content || saved.createdAt !== note.createdAt || saved.updatedAt !== note.updatedAt;
    });
    if (notes.length !== original.length) storage.setItem(LOCAL_NOTES_STORAGE_KEY, JSON.stringify({ version: 1, notes }));
  } catch { /* Keep the original entries if browser storage is unavailable. */ }
}

export function appendNoteToDraft(draft: string, noteContent: string): string {
  const normalizedNote = noteContent.trim();
  if (!normalizedNote) return draft;
  const normalizedDraft = draft.trimEnd();
  return normalizedDraft ? `${normalizedDraft}\n\n${normalizedNote}` : normalizedNote;
}
