import type { DatabaseSync } from 'node:sqlite';
import { reconcileCodexTokenHistory } from './codex-token-history.js';
import { reconcileOpenCodeTokenHistory } from './opencode-token-history.js';
import { reconcileCodeBuddyTokenHistory } from './codebuddy-token-history.js';
import { StorageContractError } from './command-boundary.js';
import type { CodexHistoryCommit, CodexHistoryStage, CodexHistoryRequest, OpenCodeHistoryRequest, CodeBuddyHistoryRequest } from './codex-history-contract.js';

type HistoricalRequest = CodexHistoryRequest | OpenCodeHistoryRequest | CodeBuddyHistoryRequest;

export const CODEX_HISTORY_STAGE_SQL = `CREATE TABLE codex_history_stage (
  job_id TEXT NOT NULL, page_index INTEGER NOT NULL, request_count INTEGER NOT NULL, data_json TEXT NOT NULL,
  PRIMARY KEY(job_id, page_index)
)`;

export function stageCodexHistory(db: DatabaseSync, input: CodexHistoryStage) {
  if (input.index === 0) db.exec('DELETE FROM codex_history_stage');
  else if (!db.prepare('SELECT 1 FROM codex_history_stage WHERE job_id=? AND page_index=?').get(input.jobId, input.index - 1)) {
    throw new StorageContractError('CONFLICT');
  }
  db.prepare('INSERT INTO codex_history_stage VALUES (?,?,?,?)')
    .run(input.jobId, input.index, input.requests.length, JSON.stringify(input.requests));
  return { staged: input.requests.length };
}

export function commitCodexHistory(db: DatabaseSync, input: CodexHistoryCommit) {
  const summary = db.prepare(`SELECT count(*) AS pages, max(page_index) AS last_page, sum(request_count) AS requests
    FROM codex_history_stage WHERE job_id=?`).get(input.jobId);
  if (summary?.pages !== input.pageCount || summary.last_page !== input.pageCount - 1 || summary.requests !== input.requestCount) {
    throw new StorageContractError('CONFLICT');
  }
  const pages = db.prepare('SELECT data_json FROM codex_history_stage WHERE job_id=? ORDER BY page_index');
  function* requests<T extends HistoricalRequest>(check: (record: HistoricalRequest) => record is T): Iterable<T> {
    for (const page of pages.iterate(input.jobId)) {
      for (const record of JSON.parse(String(page.data_json)) as HistoricalRequest[]) {
        if (!check(record)) throw new StorageContractError('CONFLICT');
        yield record;
      }
    }
  }
  let result: ReturnType<typeof reconcileCodexTokenHistory>;
  try {
    switch (input.engine) {
      case 'opencode': result = reconcileOpenCodeTokenHistory(db, requests((record): record is OpenCodeHistoryRequest => 'engine' in record && record.engine === 'opencode'), true); break;
      case 'codebuddy': result = reconcileCodeBuddyTokenHistory(db, requests((record): record is CodeBuddyHistoryRequest => 'engine' in record && record.engine === 'codebuddy'), true); break;
      default: result = reconcileCodexTokenHistory(db, requests((record): record is CodexHistoryRequest => 'usage' in record), true);
    }
  }
  catch (error) {
    if (error instanceof Error && ['CODEX_HISTORY_CONFLICTING_LEDGER', 'ENGINE_HISTORY_CONFLICTING_LEDGER'].includes(error.message))
      throw new StorageContractError('CONFLICT');
    throw error;
  }
  db.prepare('DELETE FROM codex_history_stage WHERE job_id=?').run(input.jobId);
  return result;
}
