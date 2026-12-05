import type { AiUsageRow } from '../../../../server/src/analytics/ai-usage-contract';
import type { EngineId } from '../../generated/relay-contracts';

export const modelKey = (model: string | null) => model === null ? 'unknown' : `model:${model}`;
export const modelName = (model: string | null) => model ?? '未记录模型';
export const shortDate = (day: string) => day.slice(5).split('-').map(Number).join('/');
export const exact = new Intl.NumberFormat('zh-CN').format;
export const compact = (value: number) => value >= 1e9 ? `${(value / 1e9).toFixed(2)}B` : value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : exact(value);
export const percent = (part: number, total: number) => total ? `${(part / total * 100).toFixed(1)}%` : '—';

export type UsageOption = { value: string; label: string };

export function usageOptions(rows: AiUsageRow[], option: (row: AiUsageRow) => [string, string], selected: UsageOption | null) {
  const options = new Map(rows.map(option));
  if (selected && !options.has(selected.value)) options.set(selected.value, selected.label);
  return options;
}

export const sum = (rows: AiUsageRow[], field: 'total' | 'input' | 'output' | 'cacheRead' | 'cacheCoveredInput' = 'total') =>
  rows.reduce((total, row) => total + row[field], 0);

export function group<T extends string>(rows: AiUsageRow[], key: (row: AiUsageRow) => T) {
  const groups = new Map<T, AiUsageRow[]>();
  for (const row of rows) {
    const id = key(row);
    const items = groups.get(id);
    if (items) items.push(row);
    else groups.set(id, [row]);
  }
  return [...groups.entries()].map(([id, items]) => ({ id, items, total: sum(items) })).sort((a, b) => b.total - a.total);
}

export function buildBuckets(days: string[], rows: AiUsageRow[], weekly: boolean) {
  const buckets: { days: string[]; rows: AiUsageRow[]; total: number; engines: Map<EngineId, number> }[] = [];
  const byDay = new Map<string, typeof buckets[number]>();
  for (const day of days) {
    const isMonday = new Date(`${day}T00:00:00Z`).getUTCDay() === 1;
    if (!weekly || isMonday || !buckets.length) buckets.push({ days: [], rows: [], total: 0, engines: new Map() });
    const bucket = buckets[buckets.length - 1];
    bucket.days.push(day);
    byDay.set(day, bucket);
  }
  for (const row of rows) {
    const bucket = byDay.get(row.day);
    if (!bucket) continue;
    bucket.rows.push(row);
    bucket.total += row.total;
    bucket.engines.set(row.engine, (bucket.engines.get(row.engine) ?? 0) + row.total);
  }
  return buckets.map(bucket => ({ ...bucket, label: bucket.days.length > 1 ? `${shortDate(bucket.days[0])}–${shortDate(bucket.days[bucket.days.length - 1])}` : shortDate(bucket.days[0]) }));
}
