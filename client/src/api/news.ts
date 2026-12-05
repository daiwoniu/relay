import type { NewsPublicPageDto, NewsVersionDto, NewsSnapshotDto, NewsAdminSourcesDto, NewsSourceConfigDto, NewsGlobalPolicyDto, NewsPolicyPreviewDto, NewsPersonalPreferencesDto, NewsMemberPageDto } from '../generated/relay-contracts';
import { jsonBody, requestJson } from './client';

export interface NewsQuery {
  from?: number; to?: number; cursor?: string; limit?: number;
  category?: string; topic?: string; entity?: string; eventType?: string;
  source?: string; language?: string; q?: string;
  region?: 'cn' | 'global';
}

export function getNewsSnapshot(id: string, publishedAt: number, signal: AbortSignal): Promise<NewsSnapshotDto> {
  return requestJson(`/api/news/snapshots/${encodeURIComponent(id)}?at=${publishedAt}`, { signal, timeoutMs: 10_000 });
}

async function skipEmptyPages<T extends { items: unknown[]; nextCursor: string | null }>(
  query: NewsQuery, signal: AbortSignal | undefined, fetchPage: (query: NewsQuery, signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  let cursor = query.cursor;
  let page: T;
  for (let attempt = 0; attempt < 3; attempt++) {
    page = await fetchPage({ ...query, cursor }, signal);
    if (page.items.length || !page.nextCursor || attempt === 2) return page;
    cursor = page.nextCursor;
  }
  throw new Error('资讯分页状态异常');
}

function fetchPublicNewsPage(query: NewsQuery = {}, signal?: AbortSignal): Promise<NewsPublicPageDto> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value));
  return requestJson(`/api/public/news${params.size ? `?${params}` : ''}`, { signal, notifyUnauthorized: false, timeoutMs: 15_000 });
}

export function getPublicNews(query: NewsQuery = {}, signal?: AbortSignal): Promise<NewsPublicPageDto> {
  return skipEmptyPages(query, signal, fetchPublicNewsPage);
}

export function getPublicNewsVersion(signal?: AbortSignal): Promise<NewsVersionDto> {
  return requestJson('/api/public/news/version', { signal, notifyUnauthorized: false, timeoutMs: 8_000 });
}

function fetchMemberNewsPage(query: NewsQuery & { view?: 'all' | 'following' } = {}, signal?: AbortSignal): Promise<NewsMemberPageDto> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value));
  return requestJson(`/api/news${params.size ? `?${params}` : ''}`, { signal, timeoutMs: 15_000 });
}
export function getMemberNews(query: NewsQuery & { view?: 'all' | 'following' } = {}, signal?: AbortSignal): Promise<NewsMemberPageDto> {
  return skipEmptyPages(query, signal, fetchMemberNewsPage);
}
export function getNewsPreferences(): Promise<NewsPersonalPreferencesDto> { return requestJson('/api/news/preferences'); }
export interface NewsRuleMatchStats { counts: Record<string, number>; sampled: number; truncated: boolean }
export function getNewsRuleMatches(): Promise<NewsRuleMatchStats> { return requestJson('/api/news/preferences/matches'); }
export function saveNewsPreferences(preferences: NewsPersonalPreferencesDto): Promise<NewsPersonalPreferencesDto> {
  return requestJson('/api/news/preferences', { analytics:{feature:'news',action:'save_preferences',surface:'news'},method: 'PUT', ...jsonBody(preferences) });
}

export function getAdminNewsSources(signal?: AbortSignal): Promise<NewsAdminSourcesDto> { return requestJson('/api/admin/news/sources', { signal }); }
export function verifyAdminNewsSource(source: NewsSourceConfigDto): Promise<{ valid: boolean; status: string; sampleCount: number; sampleTitles: string[]; error: string | null }> {
  return requestJson('/api/admin/news/sources/validate', { analytics:{feature:'news_admin',action:'verify_source',surface:'admin'},method: 'POST', ...jsonBody(source) });
}
export function saveAdminNewsSource(source: NewsSourceConfigDto, existing = false): Promise<{ source: NewsSourceConfigDto }> {
  return requestJson(`/api/admin/news/sources${existing ? `/${encodeURIComponent(source.id)}` : ''}`, { analytics:{feature:'news_admin',action:'save_source',surface:'admin'},method: existing ? 'PUT' : 'POST', ...jsonBody(source) });
}
export function setAdminNewsSourceEnabled(id: string, enabled: boolean): Promise<{ source: NewsSourceConfigDto }> {
  return requestJson(`/api/admin/news/sources/${encodeURIComponent(id)}/enabled`, { analytics:{feature:'news_admin',action:'save_source',surface:'admin'}, method: 'PATCH', ...jsonBody({ enabled }) });
}
export type NewsCollectorAccount = NonNullable<NewsAdminSourcesDto['accounts']>[number];
export type NewsCollectorAccountInput = Pick<NewsCollectorAccount, 'id' | 'name' | 'enabled' | 'platform'>;
export function saveNewsCollectorAccount(input: NewsCollectorAccountInput): Promise<{ account: NewsCollectorAccount }> {
  return requestJson(`/api/admin/news/collector-accounts/${encodeURIComponent(input.id)}`, { analytics:{feature:'news_admin',action:'save_account',surface:'admin'}, method: 'PUT', ...jsonBody(input) });
}
export function openNewsCollectorLogin(id: string): Promise<{ opened: boolean }> {
  return requestJson(`/api/admin/news/collector-accounts/${encodeURIComponent(id)}/login`, { analytics: { feature: 'news_admin', action: 'open_account_login', surface: 'admin' }, method: 'POST' });
}
export function closeNewsCollectorLogin(id: string): Promise<{ closed: boolean }> {
  return requestJson(`/api/admin/news/collector-accounts/${encodeURIComponent(id)}/login`, { analytics: { feature: 'news_admin', action: 'close_account_login', surface: 'admin' }, method: 'DELETE' });
}
export function refreshAdminNewsSource(id: string): Promise<{ accepted: boolean; reason?: string }> {
  return requestJson(`/api/admin/news/sources/${encodeURIComponent(id)}/refresh`, { analytics:{feature:'news_admin',action:'refresh_source',surface:'admin'},method: 'POST' });
}
export interface NewsSocialItemInput {
  platform: 'wechat' | 'xiaohongshu' | 'douyin' | 'kuaishou' | 'weibo';
  url: string; title: string; description?: string; author: string; publishedAt: number;
}
export function addAdminNewsSocialItem(item: NewsSocialItemInput): Promise<{ itemId: string; inserted: boolean }> {
  return requestJson('/api/admin/news/social-items', { analytics:{feature:'news_admin',action:'add_item',surface:'admin'},method: 'POST', ...jsonBody(item) });
}
export function getAdminNewsPolicy(): Promise<{ policy: NewsGlobalPolicyDto }> { return requestJson('/api/admin/news/policy'); }
export function previewAdminNewsPolicy(policy: NewsGlobalPolicyDto): Promise<NewsPolicyPreviewDto> {
  return requestJson('/api/admin/news/policy/preview', { analytics:{feature:'news_admin',action:'preview_policy',surface:'admin'},method: 'POST', ...jsonBody(policy) });
}
export function saveAdminNewsPolicy(policy: NewsGlobalPolicyDto): Promise<{ policy: NewsGlobalPolicyDto }> {
  return requestJson('/api/admin/news/policy', { analytics:{feature:'news_admin',action:'save_policy',surface:'admin'},method: 'PUT', ...jsonBody(policy) });
}
export function saveAdminNewsCorrection(id: string, correction: NewsAdminCorrection): Promise<unknown> {
  return requestJson(`/api/admin/news/items/${encodeURIComponent(id)}`, { analytics:{feature:'news_admin',action:'correct_item',surface:'admin'},method: 'PUT', ...jsonBody(correction) });
}
export function saveAdminNewsEvent(item: { id: string; publishedAt: number }, target: { id: string; publishedAt: number } | null): Promise<{ ok: boolean }> {
  return requestJson('/api/admin/news/items/event', {
    analytics: { feature: 'news_admin', action: 'correct_item', surface: 'admin' }, method: 'POST',
    ...jsonBody({ item: { id: item.id, publishedAt: item.publishedAt }, target: target && { id: target.id, publishedAt: target.publishedAt } }),
  });
}
export function setAdminNewsItemReviewed(id: string, publishedAt: number, reviewed: boolean): Promise<{ reviewed: boolean }> {
  return requestJson(`/api/admin/news/items/${encodeURIComponent(id)}/review`, {
    analytics: { feature: 'news_admin', action: 'review_item', surface: 'admin' }, method: 'PATCH', ...jsonBody({ publishedAt, reviewed }),
  });
}
export function getAdminNewsCategories(): Promise<{ categories: Array<{ id: string; label: string }> }> { return requestJson('/api/admin/news/categories'); }
export function saveAdminNewsCategory(id: string, label: string): Promise<{ id: string; label: string }> {
  return requestJson(`/api/admin/news/categories/${encodeURIComponent(id)}`, { analytics:{feature:'news_admin',action:'save_category',surface:'admin'},method: 'PUT', ...jsonBody({ label }) });
}
export interface NewsAdminAuditRecord { at: number; actorId: string; action: string; payload?: unknown }
export interface NewsAdminStats { status: { version: number; lastSuccessAt: number | null; loadedShards: string[] }; storage: { itemCount: number; shardCount: number; bytes: number; freeBytes: number | null }; scheduler: { active: number } | null; sources: Array<{ id: string; lastError: string | null; lastDurationMs: number | null; lastFetchedCount: number | null }>; audit: NewsAdminAuditRecord[] }
export function getAdminNewsStats(signal?: AbortSignal): Promise<NewsAdminStats> { return requestJson('/api/admin/news/stats', { signal }); }
type NewsAdminCorrection = { hidden: boolean; categoryId?: string; topicIds?: string[]; entityIds?: string[]; relatedEntityIds?: string[]; eventTypeId?: string | null };
export interface NewsMaintenanceQuery {
  days: '1' | '7' | '30' | 'all';
  status: 'all' | 'hidden' | 'corrected';
  review: 'all' | 'pending' | 'reviewed';
  date: 'published' | 'ingested';
  direction: 'newest' | 'oldest';
  source?: string;
  q?: string;
  cursor?: string;
}
export interface NewsAdminItems {
  items: Array<{ id: string; title: string; url: string; sourceId: string; sourceName: string; categoryId: string; topicIds: string[];
    entityIds: string[]; relatedEntityIds?: string[]; eventTypeId: string | null;
    publishedAt: number; firstFetchedAt: number; timeIsFallback: boolean; reviewed: boolean; correction: NewsAdminCorrection | null }>;
  sources: Array<{ id: string; name: string }>;
  nextCursor: string | null;
}
export function getAdminNewsItems(query: NewsMaintenanceQuery, signal?: AbortSignal): Promise<NewsAdminItems> {
  const params = new URLSearchParams({ view: 'maintenance' });
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  return requestJson(`/api/admin/news/items?${params}`, { signal });
}
