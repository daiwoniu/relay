import type { SQLiteDB } from '../db/index.js';
import { ProjectConversationDefaultDtoSchema, type ProjectConversationDefaultPatch } from '../contracts/dto.js';

type DB = Pick<SQLiteDB, 'all' | 'run'>;

export const PROJECT_CONVERSATION_DEFAULTS_SCHEMA_SQL = `
  CREATE TABLE user_project_conversation_defaults (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    engine TEXT NOT NULL,
    model_id TEXT,
    reasoning_effort TEXT,
    service_tier TEXT,
    PRIMARY KEY (user_id, project_id)
  );
  CREATE INDEX user_project_conversation_defaults_project ON user_project_conversation_defaults(project_id);
`;

export function listProjectConversationDefaults(db: DB, userId: string) {
  return db.all(`SELECT d.project_id, d.engine, d.model_id, d.reasoning_effort, d.service_tier
    FROM user_project_conversation_defaults d
    JOIN projects p ON p.id = d.project_id AND p.deleted_at IS NULL
    LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = d.user_id
    WHERE d.user_id = ? AND (p.owner_user_id = d.user_id OR m.role IN ('collaborator', 'manager'))
    ORDER BY d.project_id`, [userId]).map(row => ProjectConversationDefaultDtoSchema.parse({
    projectId: row.project_id,
    preferences: { engine: row.engine, modelId: row.model_id, reasoningEffort: row.reasoning_effort, serviceTier: row.service_tier },
  }));
}

export function saveProjectConversationDefault(db: DB, userId: string, { projectId, preferences }: ProjectConversationDefaultPatch) {
  if (preferences === null) {
    db.run('DELETE FROM user_project_conversation_defaults WHERE user_id = ? AND project_id = ?', [userId, projectId]);
  } else {
    db.run(`INSERT INTO user_project_conversation_defaults (user_id, project_id, engine, model_id, reasoning_effort, service_tier)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, project_id) DO UPDATE SET engine = excluded.engine, model_id = excluded.model_id,
        reasoning_effort = excluded.reasoning_effort, service_tier = excluded.service_tier`,
    [userId, projectId, preferences.engine, preferences.modelId, preferences.reasoningEffort, preferences.serviceTier]);
  }
  return { projectId };
}
