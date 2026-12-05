import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

interface StepUsage {
  sessionId: string;
  turnId: string;
  stepId: string;
  observedAt: number;
  model: string | null;
  provider: string | null;
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
}

const sources = {
  opencode: { source: 'opencode_step', origin: 'opencode_db', attempt: 'opencode-db' },
  codebuddy: { source: 'codebuddy_step', origin: 'codebuddy_log', attempt: 'codebuddy-log' },
} as const;

function optionalCountMatches(recorded: unknown, observed: number | null): boolean {
  return recorded === null || observed === null || recorded === observed;
}

export function reconcileEngineStepHistory(db: DatabaseSync, engine: keyof typeof sources, requests: Iterable<StepUsage>, apply: boolean) {
  if (apply && !db.isTransaction) throw Error('ENGINE_HISTORY_TRANSACTION_REQUIRED');
  const { source, origin, attempt } = sources[engine];
  const bindings = db.prepare(`SELECT id,project_id,owner_user_id,created_at FROM sessions
    WHERE engine=? AND engine_session_id=? AND project_id IS NOT NULL LIMIT 2`);
  const existing = db.prepare(`SELECT input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_input_tokens,reasoning_output_tokens
    FROM ai_token_consumption WHERE engine=? AND engine_session_id=? AND provider_identity=?`);
  const insert = apply ? db.prepare(`INSERT INTO ai_token_consumption
    (engine,engine_session_id,engine_turn_id,source,ingest_origin,counter,provider_identity,session_id,attempt_id,project_id,
     owner_user_id,observed_at,model,provider,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_input_tokens,reasoning_output_tokens)
    VALUES (?,?,?,?,?,(SELECT coalesce(max(counter),0)+1 FROM ai_token_consumption
      WHERE engine=? AND engine_session_id=? AND engine_turn_id=? AND source=?),?,?,?,?,?,?,?,?,?,?,?,?,?,?)`) : null;
  const summary = { insertable: 0, tokens: 0, alreadyRecorded: 0, conflicting: 0, noUniqueSession: 0, beforeSessionCreation: 0 };
  const cache = new Map<string, ReturnType<typeof bindings.all>>();
  for (const item of requests) {
    const { sessionId, turnId, stepId, input, output, cacheRead, cacheWrite, reasoning } = item;
    let sessions = cache.get(sessionId);
    if (!sessions) { sessions = bindings.all(engine, sessionId); cache.set(sessionId, sessions); }
    if (sessions.length !== 1) { summary.noUniqueSession++; continue; }
    const binding = sessions[0]!;
    if (item.observedAt < Number(binding.created_at)) { summary.beforeSessionCreation++; continue; }
    const total = input + output;
    if (!Number.isSafeInteger(total) || total <= 0 || (cacheRead ?? 0) > input || (reasoning ?? 0) > output)
      throw Error('ENGINE_HISTORY_INVALID_AMOUNTS');
    const identity = createHash('sha256').update(stepId).digest('hex');
    const previous = existing.get(engine, sessionId, identity);
    if (previous) {
      if (previous.input_tokens === input && previous.output_tokens === output && previous.total_tokens === total
        && optionalCountMatches(previous.cached_input_tokens, cacheRead) && optionalCountMatches(previous.cache_write_input_tokens, cacheWrite)
        && optionalCountMatches(previous.reasoning_output_tokens, reasoning)) summary.alreadyRecorded++;
      else summary.conflicting++;
      continue;
    }
    insert?.run(engine, sessionId, turnId, source, origin, engine, sessionId, turnId, source,
      identity, binding.id!, `${attempt}:${turnId}`, binding.project_id!, binding.owner_user_id ?? null,
      item.observedAt, item.model, item.provider, input, output, total, cacheRead, cacheWrite, reasoning);
    summary.insertable++;
    summary.tokens += total;
    if (!Number.isSafeInteger(summary.tokens)) throw Error('ENGINE_HISTORY_TOTAL_LIMIT');
  }
  if (apply && summary.conflicting) throw Error('ENGINE_HISTORY_CONFLICTING_LEDGER');
  return summary;
}
