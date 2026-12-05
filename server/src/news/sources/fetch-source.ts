import { safeFetch } from './safe-fetch.js';
import { parseRssAtom } from './rss-atom.js';
import { parseGithubReleases } from './github-releases.js';
import { parseHackerNewsItem } from './hacker-news.js';
import { fetchLocalRsshub, isLocalRsshubUrl } from './rsshub-local.js';
import { parseWechatCandidates, wechatKeywordSources } from './wechat-search.js';
import { isBrowserSearchKind } from './browser-search-url.js';
import type { NewsSource, SourceCandidate, SourceFetchResult } from './source-types.js';

export const GITHUB_RATE_LIMIT_ERROR = 'GitHub API 限流，等待额度恢复';

export interface FetchSourceOptions {
  signal: AbortSignal;
  etag?: string;
  lastModified?: string;
}

export interface FetchSourceDependencies {
  fetch: typeof safeFetch;
  fetchLocal?: typeof fetchLocalRsshub;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const lenientDecoder = new TextDecoder('utf-8');

function rssCandidates(bytes: Uint8Array, source: NewsSource): SourceCandidate[] {
  let xml: string;
  try { xml = decoder.decode(bytes); }
  catch {
    const recovered = lenientDecoder.decode(bytes);
    const invalidCharacters = recovered.match(/\uFFFD/g)?.length ?? 0;
    if (invalidCharacters > 8 || !/^\s*<\?xml\b[^>]{0,160}\bencoding\s*=\s*(['"])UTF-8\1/i.test(recovered)) {
      throw new Error('RSS 响应包含过多损坏字符或使用了不支持的编码');
    }
    const parsed = parseRssAtom(recovered, source.id, source.url);
    const usable = parsed.filter((item) => !item.rawUrl.includes('\uFFFD') && !item.title.includes('\uFFFD'));
    if (parsed.length && !usable.length) throw new Error('RSS 条目的标题或链接编码损坏');
    return usable.map((item) => ({ ...item, description: item.description?.replaceAll('\uFFFD', '').trim() || null }));
  }
  return parseRssAtom(xml, source.id, source.url);
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 24 * 60 * 60_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 24 * 60 * 60_000)) : undefined;
}

export async function fetchSource(source: NewsSource, options: FetchSourceOptions, dependencies: FetchSourceDependencies = { fetch: safeFetch }): Promise<SourceFetchResult> {
  if (isBrowserSearchKind(source.kind)) {
    return { status: 'failed', candidates: [], etag: null, lastModified: null, error: '专用浏览器采集暂不可用' };
  }
  if (source.kind === 'wechat_search' && (source.keywords?.length ?? 0) > 1) {
    const candidates = new Map<string, SourceCandidate>();
    for (const variant of wechatKeywordSources(source)) {
      const result = await fetchSingleSource(variant, { signal: options.signal }, dependencies);
      if (result.status !== 'ok') return result;
      for (const item of result.candidates) candidates.set(item.rawUrl, item);
    }
    return { status: 'ok', candidates: [...candidates.values()], etag: null, lastModified: null };
  }
  return fetchSingleSource(source, options, dependencies);
}

async function fetchSingleSource(source: NewsSource, options: FetchSourceOptions, dependencies: FetchSourceDependencies): Promise<SourceFetchResult> {
  const empty = { candidates: [] as SourceCandidate[], etag: null, lastModified: null };
  if (!source.enabled) return { status: 'failed', ...empty, error: '来源已停用' };
  try {
    const response = isLocalRsshubUrl(source.url)
      ? await (dependencies.fetchLocal ?? fetchLocalRsshub)(source.url, options.signal)
      : await dependencies.fetch(source.url, {
        allowedHosts: source.allowedHosts, signal: options.signal, etag: options.etag, lastModified: options.lastModified,
        accept: source.kind === 'wechat_search' ? 'text/html,application/xhtml+xml' : undefined,
      });
    const cache = { etag: response.headers.etag ?? null, lastModified: response.headers['last-modified'] ?? null };
    if (response.status === 304) return { status: 'not_modified', candidates: [], ...cache };
    const retryAfter = retryAfterMs(response.headers['retry-after'] ?? null);
    const outOfQuota = response.headers['x-ratelimit-remaining']?.trim() === '0';
    const githubLimited = source.kind === 'github_releases' && (response.status === 429
      || (response.status === 403 && (outOfQuota || retryAfter !== undefined
        || /secondary rate limit|API rate limit exceeded/i.test(response.body.toString('utf8', 0, 2048)))));
    if (githubLimited) {
      const reset = Number(response.headers['x-ratelimit-reset']);
      const resetDelay = outOfQuota && Number.isSafeInteger(reset) ? Math.max(0, Math.min(86_400_000, reset * 1000 - Date.now())) : 0;
      return { status: 'rate_limited', candidates: [], ...cache, retryAfterMs: Math.max(60_000, resetDelay, retryAfter ?? 0),
        error: GITHUB_RATE_LIMIT_ERROR };
    }
    if (response.status === 429) return { status: 'rate_limited', candidates: [], ...cache, retryAfterMs: retryAfter };
    if (response.status < 200 || response.status >= 300) return { status: 'failed', candidates: [], ...cache, error: `HTTP ${response.status}` };
    if (source.kind === 'rss_atom') return { status: 'ok', candidates: rssCandidates(response.body, source), ...cache };
    const body = decoder.decode(response.body);
    if (source.kind === 'wechat_search') return { status: 'ok', candidates: parseWechatCandidates(body, source), ...cache };
    if (source.kind === 'github_releases') return { status: 'ok', candidates: parseGithubReleases(body, source.id, source.url), ...cache };
    if (source.kind === 'hacker_news') {
      const ids: unknown = JSON.parse(body);
      if (!Array.isArray(ids)) throw new TypeError('HN 故事列表不是数组');
      const selected = ids.filter((id): id is number => Number.isSafeInteger(id) && id > 0).slice(0, 20);
      const candidates: SourceCandidate[] = [];
      let successfulDetails = 0;
      for (let offset = 0; offset < selected.length; offset += 2) {
        const items = await Promise.all(selected.slice(offset, offset + 2).map(async (id) => {
          try {
            const detail = await dependencies.fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { allowedHosts: source.allowedHosts, signal: options.signal });
            if (detail.status !== 200) return null;
            const parsed: unknown = JSON.parse(decoder.decode(detail.body));
            successfulDetails += 1;
            return parsed && typeof parsed === 'object' ? parseHackerNewsItem(parsed, source.id) : null;
          } catch { return null; }
        }));
        for (const item of items) if (item) candidates.push(item);
      }
      if (selected.length && successfulDetails === 0) return { status: 'failed', candidates: [], ...cache, error: 'HN 故事详情均不可用' };
      return { status: 'ok', candidates, ...cache, partial: successfulDetails < selected.length };
    }
    return { status: 'failed', candidates: [], ...cache, error: '不支持的来源类型' };
  } catch (error) {
    return { status: 'failed', ...empty, error: error instanceof Error ? error.message : String(error) };
  }
}
