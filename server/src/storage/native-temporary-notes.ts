import { createHash } from 'node:crypto';
import { TEMPORARY_NOTES_LIMIT, type TemporaryNote } from '../contracts/temporary-notes.js';
import type { TemporaryNoteChanges } from './temporary-notes-contract.js';
import type { nativeQueries } from './native-queries.js';

type DB = Pick<ReturnType<typeof nativeQueries>, 'all' | 'run'>;

export function readNativeTemporaryNotes(db: DB, userId: string): TemporaryNote[] {
  return db.all(`SELECT id, content, created_at AS createdAt, updated_at AS updatedAt FROM user_temporary_notes
    WHERE user_id=? ORDER BY created_at DESC, id LIMIT ?`, [userId, TEMPORARY_NOTES_LIMIT]) as TemporaryNote[];
}

export function changeNativeTemporaryNotes(db: DB, userId: string, input: TemporaryNoteChanges) {
  const contents = new Map(readNativeTemporaryNotes(db, userId).map((note) => [note.id, note.content]));
  const rejectedIds: string[] = [];
  for (const change of input.changes) {
    if (change.kind === 'delete') {
      db.run('DELETE FROM user_temporary_notes WHERE user_id=? AND id=?', [userId, change.id]);
      contents.delete(change.id);
      continue;
    }
    const { id, content, createdAt, updatedAt } = change.note;
    let targetId = id;
    if (change.kind === 'import' && contents.has(id)) {
      if (contents.get(id) === content) continue;
      // A different legacy copy deserves its own note, with a stable ID across retries.
      targetId = 'import-' + createHash('sha256').update(JSON.stringify([id, content])).digest('hex');
      if (contents.has(targetId)) continue;
    }
    if (!contents.has(targetId) && contents.size >= TEMPORARY_NOTES_LIMIT) {
      rejectedIds.push(id);
      continue;
    }
    db.run(`INSERT INTO user_temporary_notes(user_id,id,content,created_at,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(user_id,id) DO UPDATE SET content=excluded.content,updated_at=excluded.updated_at`,
    [userId, targetId, content, createdAt, change.kind === 'import' ? updatedAt : Date.now()]);
    contents.set(targetId, content);
  }
  return { rejectedIds };
}
