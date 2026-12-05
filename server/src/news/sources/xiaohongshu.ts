const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SHANGHAI_OFFSET = 8 * HOUR_MS;

function calendarTime(year: number, month: number, day: number, hour = 0, minute = 0): number | null {
  if (year < 2000 || hour >= 24 || minute >= 60) return null;
  const time = Date.UTC(year, month - 1, day, hour, minute);
  const roundTrip = new Date(time);
  return roundTrip.getUTCMonth() === month - 1 && roundTrip.getUTCDate() === day ? time : null;
}

export function xiaohongshuText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export function xiaohongshuKeywords(keywords: string[]): string[] {
  const unique = new Map<string, string>();
  for (const input of keywords) {
    const keyword = xiaohongshuText(input);
    const key = keyword.toLowerCase();
    if (key && !unique.has(key)) unique.set(key, keyword);
  }
  return [...unique.values()];
}

export function xiaohongshuPublishedAt(label: string | null | undefined, observedAt: number): number | null {
  if (!label || /^\s*编辑于/.test(label)) return null;
  const text = xiaohongshuText(label).replace(/^发布于\s*/, '')
    .replace(/\s+(?!(?:分钟|小时|天|周)前$)[\p{Script=Han}]{2,7}$/u, '');
  const local = new Date(observedAt + SHANGHAI_OFFSET);
  const localYear = local.getUTCFullYear();
  const midnight = Date.UTC(localYear, local.getUTCMonth(), local.getUTCDate()) - SHANGHAI_OFFSET;
  if (text === '刚刚') return observedAt;
  const day = /^(今天|昨天|前天)(?:\s+(\d{1,2}):(\d{2}))?$/.exec(text);
  if (day && Number(day[2] ?? 0) < 24 && Number(day[3] ?? 0) < 60) {
    const offset = day[1] === '昨天' ? 1 : day[1] === '前天' ? 2 : 0;
    const timestamp = midnight - offset * DAY_MS + Number(day[2] ?? 0) * HOUR_MS + Number(day[3] ?? 0) * 60_000;
    return timestamp <= observedAt ? timestamp : null;
  }
  const elapsed = /^(\d{1,3})\s*(分钟|小时|天|周)前$/.exec(text);
  if (elapsed) {
    const unit = { 分钟: 60_000, 小时: HOUR_MS, 天: DAY_MS, 周: 7 * DAY_MS }[elapsed[2]!]!;
    return observedAt - Number(elapsed[1]) * unit;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(text);
  if (iso) {
    if (calendarTime(Number(iso[1]), Number(iso[2]), Number(iso[3]), Number(iso[4]), Number(iso[5])) === null) return null;
    const timestamp = Date.parse(text);
    return Number.isFinite(timestamp) && timestamp <= observedAt ? timestamp : null;
  }
  const date = /^(?:(\d{4})[-/.年])?(\d{1,2})[-/.月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2}))?$/.exec(text);
  if (!date) return null;
  let year = Number(date[1] ?? localYear);
  const month = Number(date[2]);
  const monthDay = Number(date[3]);
  const hours = Number(date[4] ?? 0);
  const minutes = Number(date[5] ?? 0);
  if (!date[1] && Date.UTC(year, month - 1, monthDay, hours, minutes) - SHANGHAI_OFFSET > observedAt) year--;
  const value = calendarTime(year, month, monthDay, hours, minutes);
  if (value === null) return null;
  const timestamp = value - SHANGHAI_OFFSET;
  return timestamp <= observedAt ? timestamp : null;
}
