import { canonicalJson, StorageContractError } from './command-boundary.js';
import type { StoragePrincipal } from './contracts.js';
import type { nativeQueries } from './native-queries.js';
import { TURN_PROCESS_CHECKPOINT_BYTES, TurnProcessSnapshotSchema, type TurnProcessSnapshot } from './turn-process-snapshot.js';

type DB = ReturnType<typeof nativeQueries>;
export const TURN_PROCESS_CHECKPOINT_SQL = `CREATE TABLE IF NOT EXISTS turn_process_checkpoints (
  attempt_id TEXT PRIMARY KEY REFERENCES engine_resource_leases(attempt_id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL
)`;
export function writeTurnProcessCheckpoint(db: DB, actor: Extract<StoragePrincipal, {kind: 'runtime'}>,
  turnId: string, sequence: number, snapshot: TurnProcessSnapshot) {
  if (!db.get(`SELECT 1 FROM sessions s JOIN projects p ON p.id=s.project_id
    WHERE s.id=? AND s.active_attempt_id=? AND s.active_turn_id=? AND s.deleted_at IS NULL AND p.deleted_at IS NULL`,
  [actor.sessionId, actor.attemptId, turnId])) throw new StorageContractError('CONFLICT');
  const json = canonicalJson(snapshot, TURN_PROCESS_CHECKPOINT_BYTES);
  db.run(`INSERT INTO turn_process_checkpoints(attempt_id,turn_id,connection_id,sequence,snapshot_json) VALUES(?,?,?,?,?)
    ON CONFLICT(attempt_id) DO UPDATE SET turn_id=excluded.turn_id,connection_id=excluded.connection_id,
      sequence=excluded.sequence,snapshot_json=excluded.snapshot_json
    WHERE connection_id<>excluded.connection_id OR
      (sequence<excluded.sequence AND (turn_id<>excluded.turn_id OR snapshot_json<>excluded.snapshot_json))`,
  [actor.attemptId, turnId, actor.connectionId, sequence, json]);
}

export function readTurnProcessCheckpoint(db: DB, attemptId: string, turnId: string | null): TurnProcessSnapshot | null {
  if (!turnId) return null;
  const row = db.get('SELECT snapshot_json FROM turn_process_checkpoints WHERE attempt_id=? AND turn_id=?',
    [attemptId, turnId]);
  return row ? TurnProcessSnapshotSchema.parse(JSON.parse(row.snapshot_json)) : null;
}
