export const TEMPORARY_NOTES_LIMIT = 10;
export const TEMPORARY_NOTE_MAX_LENGTH = 500;
const TEMPORARY_NOTE_ID_MAX_LENGTH = 128;
const TEMPORARY_NOTE_MAX_TIMESTAMP = 8_640_000_000_000_000;

export interface TemporaryNote {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export function isTemporaryNoteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= TEMPORARY_NOTE_MAX_TIMESTAMP;
}

export function isTemporaryNoteId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TEMPORARY_NOTE_ID_MAX_LENGTH;
}

export function isTemporaryNote(value: unknown): value is TemporaryNote {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return false;
  const note = value as Partial<TemporaryNote>;
  return isTemporaryNoteId(note.id)
    && typeof note.content === 'string' && note.content.length <= TEMPORARY_NOTE_MAX_LENGTH && Boolean(note.content.trim())
    && isTemporaryNoteTimestamp(note.createdAt) && isTemporaryNoteTimestamp(note.updatedAt);
}
