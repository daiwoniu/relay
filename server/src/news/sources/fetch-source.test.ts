import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchSource } from './fetch-source.js';
import type { NewsSource } from './source-types.js';
import type { RawResponse } from './safe-fetch.js';

const rssSource: NewsSource = {
  id: 'example', name: 'Example', kind: 'rss_atom', url: 'https://example.org/feed.xml',
  allowedHosts: ['example.org'], enabled: true, intervalMinutes: 30, categoryId: 'industry',
};

function raw(status: number, body = '', headers: Record<string, string | null> = {}): RawResponse {
  return { status, body: Buffer.from(body), headers: { etag: null, 'last-modified': null, 'retry-after': null, location: null, ...headers } };
}

test('公众号来源按多个关键词抓取，相同文章归入同一来源且去重', async () => {
  const source: NewsSource = { ...rssSource, kind: 'wechat_search',
    url: 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=AI', allowedHosts: ['www.sogou.com'], keywords: ['AI', '具身智能'] };
  const keywords: Array<string | null> = [];
  const result = await fetchSource(source, { signal: new AbortController().signal, etag: 'old' }, { fetch: async (url, options) => {
    keywords.push(new URL(url).searchParams.get('query'));
    assert.equal(options.etag, undefined);
    return raw(200, '<article class="result-card"><a href="https://mp.weixin.qq.com/s/article-1" data-log=\'{"linkid":"title"}\'>AI 发布</a></article>');
  } });
  assert.deepEqual(keywords, source.keywords);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.candidates.map((item) => item.sourceId), [source.id]);
});

test('RSS 条件请求 304 不生成候选并保留缓存头', async () => {
  const result = await fetchSource(rssSource, { signal: new AbortController().signal, etag: 'old' }, {
    fetch: async (_url, options) => { assert.equal(options.etag, 'old'); return raw(304, '', { etag: 'new' }); },
  });
  assert.equal(result.status, 'not_modified');
  assert.deepEqual(result.candidates, []);
  assert.equal(result.etag, 'new');
});

test('RSS 声明 UTF-8 时允许少量坏字节，保留完好的标题和链接', async () => {
  const request = async () => ({
    ...raw(200),
    body: Buffer.concat([
      Buffer.from('<?xml version="1.0" encoding="UTF-8"?><rss><channel>'
        + '<item><title>好条目</title><link>https://example.org/item</link><description>摘要'),
      Buffer.from([0xff]),
      Buffer.from('正文</description></item><item><title>坏'),
      Buffer.from([0xff]),
      Buffer.from('标题</title><link>https://example.org/bad</link></item></channel></rss>'),
    ]),
  });
  const result = await fetchSource(rssSource, { signal: new AbortController().signal }, { fetch: request });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.candidates.map(({ title, rawUrl, description }) => ({ title, rawUrl, description })),
    [{ title: '好条目', rawUrl: 'https://example.org/item', description: '摘要正文' }]);
});

test('GitHub 429 提供可退避状态且不解析正文', async () => {
  const source: NewsSource = { ...rssSource, kind: 'github_releases', url: 'https://api.github.com/repos/org/repo/releases', allowedHosts: ['api.github.com'] };
  const result = await fetchSource(source, { signal: new AbortController().signal }, { fetch: async () => raw(429, 'error', { 'retry-after': '60' }) });
  assert.equal(result.status, 'rate_limited');
  assert.equal(result.retryAfterMs, 60_000);
  assert.deepEqual(result.candidates, []);
});

test('GitHub 403 区分额度耗尽、二级限流和普通拒绝', async (t) => {
  const now = Date.parse('2026-11-27T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const source: NewsSource = { ...rssSource, kind: 'github_releases', url: 'https://api.github.com/repos/org/repo/releases', allowedHosts: ['api.github.com'] };
  const read = (response: RawResponse) => fetchSource(source, { signal: new AbortController().signal }, { fetch: async () => response });
  const quota = await read(raw(403, '', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 300) }));
  assert.equal(quota.status, 'rate_limited');
  assert.equal(quota.retryAfterMs, 300_000);
  assert.equal((await read(raw(403, '{"message":"You have exceeded a secondary rate limit."}'))).retryAfterMs, 60_000);
  assert.equal((await read(raw(403, '{"message":"Forbidden"}'))).status, 'failed');
});

test('HN 新故事只读取有界详情并映射候选', async () => {
  const source: NewsSource = { ...rssSource, kind: 'hacker_news', url: 'https://hacker-news.firebaseio.com/v0/newstories.json', allowedHosts: ['hacker-news.firebaseio.com'] };
  const visited: string[] = [];
  const result = await fetchSource(source, { signal: new AbortController().signal }, { fetch: async (url) => {
    visited.push(url);
    if (url.endsWith('newstories.json')) return raw(200, JSON.stringify(Array.from({ length: 50 }, (_, i) => i + 1)));
    const id = Number(url.match(/item\/(\d+)/)?.[1]);
    return raw(200, JSON.stringify({ id, type: 'story', title: `AI ${id}`, time: 1_760_000_000, url: `https://example.org/${id}` }));
  } });
  assert.equal(result.status, 'ok');
  assert.equal(result.candidates.length, 20);
  assert.equal(visited.length, 21);
});

test('HN 详情全部失败时不把来源标记为成功', async () => {
  const source: NewsSource = { ...rssSource, kind: 'hacker_news', url: 'https://hacker-news.firebaseio.com/v0/newstories.json', allowedHosts: ['hacker-news.firebaseio.com'] };
  const result = await fetchSource(source, { signal: new AbortController().signal }, { fetch: async (url) => {
    if (url.endsWith('newstories.json')) return raw(200, '[1,2]');
    throw new Error('detail timeout');
  } });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.candidates, []);
});
