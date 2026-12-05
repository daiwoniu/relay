import type { NewsSource, SourceCandidate } from './source-types.js';
import { parseWechat, WechatSearchError, wechatSearchUrl } from './wechat-search-parser.js';

export function wechatKeywordSources(source: NewsSource): NewsSource[] {
  return source.keywords?.length
    ? source.keywords.map((keyword) => ({ ...source, keywords: undefined, url: wechatSearchUrl(keyword).href }))
    : [source];
}

function articleUrl(rawUrl: string): string | null {
  const url = new URL(rawUrl);
  if (url.hostname !== 'mp.weixin.qq.com') return null;
  if (/^\/s\/[\w-]+\/?$/.test(url.pathname)) return `https://mp.weixin.qq.com${url.pathname.replace(/\/$/, '')}`;
  if (url.pathname !== '/s') return null;
  const canonical = new URL('https://mp.weixin.qq.com/s');
  for (const key of ['__biz', 'mid', 'idx', 'sn']) {
    const value = url.searchParams.get(key);
    if (!value) return null;
    canonical.searchParams.set(key, value);
  }
  return canonical.href;
}

export function parseWechatCandidates(html: string, source: NewsSource): SourceCandidate[] {
  const rows = parseWechat(html, source.url);
  const candidates = new Map<string, SourceCandidate>();
  for (const row of rows) {
    const url = articleUrl(row.url);
    if (!url || candidates.has(url)) continue;
    const date = row.publishedLabel?.split('-').map((part) => part.padStart(2, '0')).join('-');
    candidates.set(url, {
      sourceId: source.id, rawUrl: url, baseUrl: source.url, title: row.title, description: row.summary,
      rawPublishedAt: row.publishedAt ?? (date ? `${date}T00:00:00+08:00` : null),
      originalPublisher: row.author,
    });
  }
  if (rows.length && !candidates.size) throw new WechatSearchError('source_unavailable', '微信公众号搜索结果没有可用的文章直链');
  return [...candidates.values()];
}
