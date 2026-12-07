import type { DatabaseSync } from 'node:sqlite';
import { AI_USAGE_ENGINES, type AiUsageDays, type AiUsageReport, type AiUsageRow } from '../analytics/ai-usage-contract.js';
import { StorageContractError } from './command-boundary.js';

const DAY = 86_400_000;
const BEIJING_OFFSET = 8 * 3_600_000;
const MAX_GROUPS = 8_000;

export function readAiUsage(db: DatabaseSync, days: AiUsageDays, now = Date.now()): AiUsageReport {
  const today = Math.floor((now + BEIJING_OFFSET) / DAY) * DAY;
  const firstDay = today - (days - 1) * DAY;
  const labels = Array.from({ length: days }, (_, index) => new Date(firstDay + index * DAY).toISOString().slice(0, 10));
  // Like other admin project reads, only active projects are visible. The join
  // excludes usage left behind by project deletion or permanent removal.
  const rows = db.prepare(`
    SELECT strftime('%Y-%m-%d', (u.observed_at + ?) / 1000, 'unixepoch') AS day,
      p.id AS projectId, p.name AS project, u.engine, NULLIF(trim(u.model), '') AS model,
      SUM(u.input_tokens) AS input, SUM(u.output_tokens) AS output, SUM(u.total_tokens) AS total,
      SUM(CASE WHEN u.cached_input_tokens BETWEEN 0 AND u.input_tokens THEN u.cached_input_tokens ELSE 0 END) AS cacheRead,
      SUM(CASE WHEN u.cached_input_tokens BETWEEN 0 AND u.input_tokens THEN u.input_tokens ELSE 0 END) AS cacheCoveredInput
    FROM ai_token_consumption AS u JOIN projects AS p ON p.id = u.project_id AND p.deleted_at IS NULL
    WHERE u.observed_at >= ? AND u.observed_at < ? AND u.engine IN (${AI_USAGE_ENGINES.map(() => '?').join(',')})
    GROUP BY day, p.id, u.engine, NULLIF(trim(u.model), '')
    ORDER BY day, p.id, u.engine, model LIMIT ?
  `).all(BEIJING_OFFSET, firstDay - BEIJING_OFFSET, now + 1, ...AI_USAGE_ENGINES, MAX_GROUPS + 1);
  if (rows.length > MAX_GROUPS) throw new StorageContractError('PAYLOAD_TOO_LARGE');
  return { days: labels, rows: rows as unknown as AiUsageRow[] };
}
