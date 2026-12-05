import type { DatabaseSync } from 'node:sqlite';
import { streamCodexLocalUsageEvents, type CodexHistoricalRequest } from '../system/codex-local-usage-stream.js';
import { CODEX_HISTORY_MAX_REQUESTS } from './codex-history-contract.js';

const identity = ({ threadId, usage }: CodexHistoricalRequest) => JSON.stringify([threadId, usage.turnId, usage.threadTotal]);

export async function readCodexTokenHistory(root: string, since: Date, until: Date, signal?: AbortSignal) {
  const requests = new Map<string, CodexHistoricalRequest>();
  let unclassified = 0, duplicate = 0, invalid = 0;
  for await (const event of streamCodexLocalUsageEvents(root, since, until, { includeHistory: true, signal, onInvalidHistoryRecord: () => { invalid++; } })) {
    const request = event.historicalRequest;
    if (!request) { unclassified++; continue; }
    const key = identity(request);
    const previous = requests.get(key);
    if (previous) {
      if (!sameAmounts(previous.usage, request.usage)) throw Error('CODEX_HISTORY_CONFLICTING_REQUEST');
      duplicate++;
      continue;
    }
    if (requests.size >= CODEX_HISTORY_MAX_REQUESTS) throw Error('CODEX_HISTORY_REQUEST_LIMIT');
    requests.set(key, request);
  }
  return { requests: [...requests.values()], unclassified, duplicate, invalid };
}

function sameAmounts(left: CodexHistoricalRequest['usage'], right: CodexHistoricalRequest['usage']) {
  return left.inputTokens === right.inputTokens && left.outputTokens === right.outputTokens && left.totalTokens === right.totalTokens
    && (left.cachedInputTokens === undefined || right.cachedInputTokens === undefined || left.cachedInputTokens === right.cachedInputTokens)
    && (left.reasoningOutputTokens === undefined || right.reasoningOutputTokens === undefined || left.reasoningOutputTokens === right.reasoningOutputTokens)
    && (left.cacheWriteInputTokens === undefined || right.cacheWriteInputTokens === undefined || left.cacheWriteInputTokens === right.cacheWriteInputTokens);
}

export function reconcileCodexTokenHistory(db: DatabaseSync, requests: Iterable<CodexHistoricalRequest>, apply = false) {
  if (apply && !db.isTransaction) throw Error('CODEX_HISTORY_TRANSACTION_REQUIRED');
  const sessions = db.prepare(`SELECT id, project_id, owner_user_id, created_at FROM sessions
    WHERE engine='codex' AND COALESCE(engine_session_id, codex_thread_id)=? AND project_id IS NOT NULL LIMIT 2`);
  const attempts = db.prepare(`SELECT attempt_id FROM engine_terminal_decisions
    WHERE session_id=? AND engine='codex' AND external_turn_id=? LIMIT 2`);
  const existing = db.prepare(`SELECT input_tokens, output_tokens, total_tokens, cached_input_tokens, reasoning_output_tokens, cache_write_input_tokens
    FROM ai_token_consumption WHERE engine='codex' AND engine_session_id=? AND engine_turn_id=? AND source='codex_request' AND counter=?`);
  const insert = apply ? db.prepare(`INSERT INTO ai_token_consumption
    (engine,engine_session_id,engine_turn_id,source,ingest_origin,counter,session_id,attempt_id,project_id,owner_user_id,
     observed_at,model,provider,requested_reasoning_effort,input_tokens,output_tokens,total_tokens,cached_input_tokens,cache_write_input_tokens,reasoning_output_tokens)
    VALUES ('codex',?,?, 'codex_request','codex_rollout',?,?,?,?,?,?,?,'openai',?,?,?,?,?,?,?)`) : null;
  const result = { insertable: 0, tokens: 0, alreadyRecorded: 0, conflicting: 0, noUniqueSession: 0, beforeSessionCreation: 0 };
  const bindingCache = new Map<string, ReturnType<typeof sessions.all>>();
  const attemptCache = new Map<string, string>();
  for (const request of requests) {
    const { threadId, usage } = request;
    let bindings = bindingCache.get(threadId);
    if (!bindings) { bindings = sessions.all(threadId); bindingCache.set(threadId, bindings); }
    if (bindings.length !== 1) { result.noUniqueSession++; continue; }
    const session = bindings[0]!;
    // A fork may include the original thread's historical requests in its child log.
    if (request.observedAt < Number(session.created_at)) { result.beforeSessionCreation++; continue; }
    const previous = existing.get(threadId, usage.turnId, usage.threadTotal);
    if (previous) {
      const normalized = { ...usage, inputTokens: Number(previous.input_tokens), outputTokens: Number(previous.output_tokens),
        totalTokens: Number(previous.total_tokens), cachedInputTokens: previous.cached_input_tokens === null ? undefined : Number(previous.cached_input_tokens),
        reasoningOutputTokens: previous.reasoning_output_tokens === null ? undefined : Number(previous.reasoning_output_tokens),
        cacheWriteInputTokens: previous.cache_write_input_tokens === null ? undefined : Number(previous.cache_write_input_tokens) };
      if (sameAmounts(usage, normalized)) result.alreadyRecorded++;
      else result.conflicting++;
      continue;
    }
    if (insert) {
      const key = JSON.stringify([session.id, usage.turnId]);
      let attempt = attemptCache.get(key);
      if (attempt === undefined) {
        const matches = attempts.all(session.id!, usage.turnId);
        attempt = matches.length === 1 ? String(matches[0]!.attempt_id) : `codex-rollout:${usage.turnId}`;
        attemptCache.set(key, attempt);
      }
      insert.run(threadId, usage.turnId, usage.threadTotal, session.id!, attempt, session.project_id!, session.owner_user_id ?? null,
        request.observedAt, request.model, request.effort, usage.inputTokens, usage.outputTokens, usage.totalTokens,
        usage.cachedInputTokens ?? null, usage.cacheWriteInputTokens ?? null, usage.reasoningOutputTokens ?? null);
    }
    result.insertable++;
    result.tokens += usage.totalTokens;
    if (!Number.isSafeInteger(result.tokens)) throw Error('CODEX_HISTORY_TOTAL_LIMIT');
  }
  if (apply && result.conflicting) throw Error('CODEX_HISTORY_CONFLICTING_LEDGER');
  return result;
}
