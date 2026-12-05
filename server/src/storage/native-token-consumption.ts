import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { TokenConsumptionObservation } from '../engine/token-consumption.js';
import type { nativeQueries } from './native-queries.js';
import { normalizeOpenCodeStep, type OpenCodeHistoryRequest } from './codex-history-contract.js';

export const TOKEN_CONSUMPTION_SCHEMA_SQL = `
  CREATE TABLE ai_token_consumption (
    engine TEXT NOT NULL,
    engine_session_id TEXT NOT NULL,
    engine_turn_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('codex_request', 'zcode_turn', 'opencode_step', 'codebuddy_step')),
    ingest_origin TEXT NOT NULL DEFAULT 'live' CHECK(ingest_origin IN ('live', 'codex_rollout', 'opencode_db', 'codebuddy_log')),
    counter INTEGER NOT NULL,
    provider_identity TEXT,
    session_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    owner_user_id TEXT,
    observed_at INTEGER NOT NULL,
    model TEXT,
    provider TEXT,
    reasoning_effort TEXT,
    requested_model TEXT,
    requested_reasoning_effort TEXT,
    requested_service_tier TEXT,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER,
    cache_write_input_tokens INTEGER,
    reasoning_output_tokens INTEGER,
    PRIMARY KEY (engine, engine_session_id, engine_turn_id, source, counter)
  );
  CREATE INDEX ai_token_consumption_by_time ON ai_token_consumption(observed_at);
  CREATE INDEX ai_token_consumption_by_project_time ON ai_token_consumption(project_id, observed_at);
  CREATE UNIQUE INDEX ai_token_consumption_by_provider_event
    ON ai_token_consumption(engine, engine_session_id, provider_identity) WHERE provider_identity IS NOT NULL;
`;

export const TOKEN_CONSUMPTION_ORIGIN_SQL = `ALTER TABLE ai_token_consumption ADD COLUMN ingest_origin TEXT NOT NULL DEFAULT 'live'
  CHECK(ingest_origin IN ('live', 'codex_rollout', 'opencode_db', 'codebuddy_log'))`;

export function tokenConsumptionNeedsMigration(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ai_token_consumption'").get();
  return !!row && ['opencode_step', 'opencode_db', 'codebuddy_step', 'codebuddy_log'].some(value => !String(row.sql).includes(`'${value}'`));
}

export function migrateTokenConsumptionSchema(db: DatabaseSync): void {
  if (!db.isTransaction) throw Error('TOKEN_CONSUMPTION_MIGRATION_TRANSACTION_REQUIRED');
  const indexes = ['ai_token_consumption_by_time', 'ai_token_consumption_by_project_time', 'ai_token_consumption_by_provider_event'];
  const unexpected = db.prepare(`SELECT name FROM sqlite_master WHERE tbl_name='ai_token_consumption'
    AND ((type='index' AND sql IS NOT NULL AND name NOT IN (?,?,?)) OR type='trigger')`).get(...indexes);
  if (unexpected) throw Error('TOKEN_CONSUMPTION_UNEXPECTED_SCHEMA');
  const count = db.prepare('SELECT count(*) AS n FROM ai_token_consumption').get()?.n;
  const columns = db.prepare('PRAGMA table_info(ai_token_consumption)').all().map(row => String(row.name));
  db.exec('ALTER TABLE ai_token_consumption RENAME TO ai_token_consumption_before_migration');
  for (const index of indexes) db.exec(`DROP INDEX IF EXISTS ${index}`);
  db.exec(TOKEN_CONSUMPTION_SCHEMA_SQL);
  const target = new Set(db.prepare('PRAGMA table_info(ai_token_consumption)').all().map(row => String(row.name)));
  if (columns.some(column => !target.has(column))) throw Error('TOKEN_CONSUMPTION_UNEXPECTED_SCHEMA');
  const fields = columns.map(column => `"${column}"`).join(',');
  db.exec(`INSERT INTO ai_token_consumption (${fields}) SELECT ${fields} FROM ai_token_consumption_before_migration`);
  if (db.prepare('SELECT count(*) AS n FROM ai_token_consumption').get()?.n !== count) throw Error('TOKEN_CONSUMPTION_COPY_MISMATCH');
  db.exec('DROP TABLE ai_token_consumption_before_migration');
}

export function recordTokenConsumption(db: ReturnType<typeof nativeQueries>, sessionId: string, attemptId: string, observation: TokenConsumptionObservation): void {
  const { usage, observedAt, model, provider, reasoningEffort, requestedModel, requestedReasoningEffort, requestedServiceTier } = observation;
  const engine = usage.source === 'codex_request' ? 'codex' : 'zcode';
  const counter = usage.source === 'codex_request' ? usage.threadTotal : 0;
  if (usage.source === 'codex_request' && counter < usage.totalTokens) return;
  db.run(`INSERT INTO ai_token_consumption (
    engine, engine_session_id, engine_turn_id, source, counter, provider_identity, session_id, attempt_id, project_id, owner_user_id,
    observed_at, model, provider, reasoning_effort, requested_model, requested_reasoning_effort, requested_service_tier,
    input_tokens, output_tokens, total_tokens,
    cached_input_tokens, cache_write_input_tokens, reasoning_output_tokens
  ) SELECT s.engine, COALESCE(s.engine_session_id, s.codex_thread_id), ?, ?, ?, ?, s.id, ?, s.project_id, s.owner_user_id,
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    FROM sessions s WHERE s.id = ? AND s.engine = ? AND s.active_attempt_id = ? AND s.deleted_at IS NULL
      AND (s.active_turn_id IS NULL OR s.active_turn_id = ?) AND s.project_id IS NOT NULL
      AND COALESCE(s.engine_session_id, s.codex_thread_id) IS NOT NULL
    ON CONFLICT DO NOTHING`, [
    usage.turnId, usage.source, counter, usage.source === 'zcode_turn' ? usage.providerIdentity : null,
    attemptId, observedAt, model ?? null, provider ?? null, reasoningEffort ?? null,
    requestedModel ?? null, requestedReasoningEffort ?? null, requestedServiceTier ?? null,
    usage.inputTokens, usage.outputTokens, usage.totalTokens, usage.cachedInputTokens ?? null,
    usage.cacheWriteInputTokens ?? null, usage.reasoningOutputTokens ?? null, sessionId, engine, attemptId, usage.turnId,
  ]);
}

export function recordOpenCodeTurnConsumption(db: DatabaseSync, sessionId: string, attemptId: string, steps: OpenCodeHistoryRequest[]) {
  const first = steps[0];
  if (!first || !db.isTransaction) throw Error('OPENCODE_USAGE_TRANSACTION_REQUIRED');
  const session = db.prepare(`SELECT project_id,owner_user_id,created_at FROM sessions
    WHERE id=? AND active_attempt_id=? AND engine='opencode' AND engine_session_id=? AND project_id IS NOT NULL AND deleted_at IS NULL`)
    .get(sessionId, attemptId, first.sessionId);
  if (!session) return;
  const insert = db.prepare(`INSERT INTO ai_token_consumption
    (engine,engine_session_id,engine_turn_id,source,ingest_origin,counter,provider_identity,session_id,attempt_id,project_id,
      owner_user_id,observed_at,model,provider,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_input_tokens,reasoning_output_tokens)
    VALUES ('opencode',$thread,$turn,'opencode_step','live',
      (SELECT coalesce(max(counter),0)+1 FROM ai_token_consumption
        WHERE engine='opencode' AND engine_session_id=$thread AND engine_turn_id=$turn AND source='opencode_step'),
      $identity,$session,$attempt,$project,$owner,$observedAt,$model,$provider,$input,$output,$total,$cacheRead,$cacheWrite,$reasoning)
    ON CONFLICT(engine,engine_session_id,provider_identity) WHERE provider_identity IS NOT NULL DO NOTHING`);
  for (const step of steps) {
    if (step.sessionId !== first.sessionId || step.turnId !== first.turnId || step.observedAt < Number(session.created_at)) continue;
    const { input, output, total } = normalizeOpenCodeStep(step);
    if (!Number.isSafeInteger(total) || total <= 0) continue;
    const identity = createHash('sha256').update(step.stepId).digest('hex');
    insert.run({
      $thread: step.sessionId, $turn: step.turnId, $identity: identity, $session: sessionId, $attempt: attemptId,
      $project: session.project_id!, $owner: session.owner_user_id ?? null, $observedAt: step.observedAt,
      $model: step.model, $provider: step.provider, $input: input, $output: output, $total: total,
      $cacheRead: step.cacheRead, $cacheWrite: step.cacheWrite, $reasoning: step.reasoning,
    });
  }
}
