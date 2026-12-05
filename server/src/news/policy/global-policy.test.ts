import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesGlobalBlock, validateSourceConfig } from './global-policy.js';

const item = { id: '1', url: 'https://example.com/a', title: 'New AI model', description: null, sourceId: 'example' };

test('global deny rules match old and new items without rewriting shards', () => {
  assert.equal(matchesGlobalBlock(item, { blockedDomains: ['example.com'], blockedKeywords: [], blockedUrls: [] }), 'domain:example.com');
  assert.equal(matchesGlobalBlock(item, { blockedDomains: [], blockedKeywords: ['model'], blockedUrls: [] }), 'keyword:model');
  assert.equal(matchesGlobalBlock(item, { blockedDomains: [], blockedKeywords: [], blockedUrls: ['https://example.com/a'] }), 'url');
  assert.equal(matchesGlobalBlock(item, { blockedDomains: [], blockedKeywords: [], blockedUrls: [] }), null);
});

test('source configuration rejects internal targets and unsupported adapters', () => {
  const base = { id: 'new', name: 'New', kind: 'rss_atom', url: 'https://example.com/feed', allowedHosts: ['example.com'], enabled: true, intervalMinutes: 30, categoryId: 'research' };
  assert.equal(validateSourceConfig(base).id, 'new');
  for (const url of ['http://example.com/feed', 'https://127.0.0.1/feed', 'https://localhost/feed', 'https://example.com:8443/feed', 'https://u:p@example.com/feed']) {
    assert.throws(() => validateSourceConfig({ ...base, url }), url);
  }
  assert.throws(() => validateSourceConfig({ ...base, kind: 'browser' }));
});

test('微信公众号关键词来源固定到公开搜索入口并规范化关键词', () => {
  const url = 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=%20AI%20';
  const source = { id: 'wechat', name: 'Wechat', kind: 'wechat_search', url, allowedHosts: ['www.sogou.com'], enabled: true, intervalMinutes: 60, categoryId: 'industry' };
  assert.equal(validateSourceConfig(source).url, url.replace('%20AI%20', 'AI'));
  assert.equal(validateSourceConfig(source).region, 'cn');
  for (const invalid of [url.replace('/iweixin', '/other'), url + '&query=other', url + '#fragment', url.replace('%20AI%20', ''), url.replace('www.sogou.com', 'example.com')]) {
    assert.throws(() => validateSourceConfig({ ...source, url: invalid, allowedHosts: [new URL(invalid).hostname] }));
  }
  assert.throws(() => validateSourceConfig({ ...source, allowedHosts: ['www.sogou.com', 'example.com'] }));
});
