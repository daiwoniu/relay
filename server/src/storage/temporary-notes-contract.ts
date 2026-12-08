import { z } from 'zod';
import { TEMPORARY_NOTES_LIMIT, isTemporaryNote, isTemporaryNoteId, type TemporaryNote } from '../contracts/temporary-notes.js';

const noteId = z.custom<string>(isTemporaryNoteId);
const note = z.custom<TemporaryNote>(isTemporaryNote);

export const TemporaryNoteChangesSchema = z.object({
  changes: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('save'), note }).strict(),
    z.object({ kind: z.literal('import'), note }).strict(),
    z.object({ kind: z.literal('delete'), id: noteId }).strict(),
  ])).min(1).max(TEMPORARY_NOTES_LIMIT),
}).strict();

export type TemporaryNoteChanges = z.infer<typeof TemporaryNoteChangesSchema>;
export type TemporaryNoteChange = TemporaryNoteChanges['changes'][number];

export const TEMPORARY_NOTES_SCHEMA_SQL = `
  CREATE TABLE user_temporary_notes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, id)
  )
`;
