import assert from 'node:assert/strict';
import test from 'node:test';
import { createNewsAdminRouter } from './news-admin.js';
import { SEED_SOURCES } from '../news/sources/seed-sources.js';
import { snapshotFromItem } from '../news/snapshot/archive.js';
import { DEFAULT_GLOBAL_NEWS_POLICY } from '../news/policy/global-policy.js';
import type { NewsBatch } from '../news/storage/news-repository-core.js';

test('手动补录与自动采集共用快照，正文和条目进入同一批次', async () => {
  let batch: NewsBatch | undefined;
  let captures = 0;
  const repository = {
    getStatus: () => ({ available: true }),
    getGlobalPolicy: () => DEFAULT_GLOBAL_NEWS_POLICY,
    hasItemId: () => Boolean(batch),
    getStatistics: () => ({ bytes: 0, freeBytes: null }),
    list: async () => ({ items: [] }),
    upsertBatch: async (next: NewsBatch) => { batch = next; return { inserted: 1, version: 1 }; },
    recordAudit: () => undefined,
  };
  const router = createNewsAdminRouter({
    repository: () => repository as never, getActor: () => ({ userId: 'admin', role: 'admin' }),
    originAllowed: () => true,
    archive: () => ({ capture: async (item) => { captures++; return { ...snapshotFromItem(item), body: '原帖正文', partial: false }; } }),
  });
  const body = JSON.stringify({ platform: 'wechat', url: 'https://mp.weixin.qq.com/s/demo', title: '资讯标题',
    description: '摘要', author: '来源', publishedAt: Date.now() });
  const add = () => router.request('/social-items', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal((await add()).status, 201);
  assert.equal(batch?.snapshots?.[0]?.id, batch?.items[0]?.id);
  assert.equal(batch?.snapshots?.[0]?.body, '原帖正文');
  assert.equal((await add()).status, 200);
  assert.equal(captures, 1);
});

test('admin routes refuse members and cross-site writes, verify before enabling', async () => {
  let role: 'member' | 'admin' = 'member';
  let saves = 0;
  const source = { id: 'sample', name: 'Sample', kind: 'rss_atom', url: 'https://example.com/feed', allowedHosts: ['example.com'], enabled: true, intervalMinutes: 30, categoryId: 'research' };
  const repository = {
    listSources: () => [], getStatus: () => ({ available: true, version: 1, lastSuccessAt: null, loadedShards: [] }),
    getSourceState: () => null, getSourceItemStats: () => ({ counts: { sample: 3 }, latest: {} }), getSourceConfigTimes: () => ({}),
    getGlobalPolicy: () => ({ blockedDomains: [], blockedKeywords: [], blockedUrls: [] }),
    listCategories: () => [], listAudit: () => [],
    saveSource: () => { saves++; },
  };
  const router = createNewsAdminRouter({ repository: () => repository as never, getActor: () => ({ userId: 'u1', role }), verifySource: async () => ({ status: 'ok', candidates: [], etag: null, lastModified: null }), originAllowed: (origin) => !origin || origin === 'https://relay.example' });
  assert.equal((await router.request('/sources')).status, 403);
  role = 'admin';
  assert.equal((await router.request('/sources')).status, 200);
  const body = JSON.stringify(source);
  assert.equal((await router.request('/sources', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body })).status, 403);
  assert.equal(saves, 0);
  assert.equal((await router.request('/sources', { method: 'POST', headers: { origin: 'https://relay.example', 'content-type': 'application/json' }, body })).status, 200);
  assert.equal(saves, 1);
});

test('来源列表返回累计入库数，逐字段为缺失的历史配置时间提供默认值', async () => {
  const sources = ['a', 'b', 'c'].map((id) => ({ id, name: id, kind: 'rss_atom', url: 'https://example.com/feed', allowedHosts: ['example.com'], enabled: true, intervalMinutes: 30, categoryId: 'industry' }));
  const repository = {
    getStatus: () => ({ available: true }), listSources: () => sources,
    getSourceState: () => null, getSourceItemStats: () => ({ counts: { a: 7 }, latest: { a: 1700000000000 } }),
    getSourceConfigTimes: () => ({ a: { addedAt: 1700000000000, updatedAt: 1700000000300 }, c: { addedAt: null, updatedAt: 1790000000000 } }),
  };
  const router = createNewsAdminRouter({ repository: () => repository as never, getActor: () => ({ userId: 'admin', role: 'admin' }) });
  const response = await router.request('/sources');
  assert.equal(response.status, 200);
  const listed = (await response.json()).sources;
  assert.deepEqual(listed.map((source: { totalItemCount: number }) => source.totalItemCount), [7, 0, 0]);
  assert.deepEqual(listed.map((source: { latestPublishedAt: number | null }) => source.latestPublishedAt), [1700000000000, null, null]);
  const fallback = Date.parse('2026-10-15T15:44:14Z');
  assert.deepEqual(listed.map((source: { addedAt: number; updatedAt: number }) => [source.addedAt, source.updatedAt]),
    [[1700000000000, 1700000000300], [fallback, fallback], [fallback, 1790000000000]]);
});

test('来源可单独停用和启用，开关独立于设定及上游验证', async () => {
  let source = { id: 'sample', name: 'Sample', kind: 'rss_atom', url: 'https://example.com/feed',
    allowedHosts: ['example.com'], enabled: true, manualOnly: true, intervalMinutes: 60, categoryId: 'industry' };
  const updated: boolean[] = [];
  const repository = {
    getStatus: () => ({ available: true }), listSources: () => [source],
    saveSource: (next: typeof source) => { source = next; updated.push(next.enabled); },
  };
  const router = createNewsAdminRouter({ repository: () => repository as never,
    getActor: () => ({ userId: 'admin', role: 'admin' }), originAllowed: () => true,
    verifySource: async () => { throw new Error('不应请求上游'); } });
  for (const enabled of [false, true, true]) {
    const response = await router.request('/sources/sample/enabled', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).source.manualOnly, true);
  }
  assert.deepEqual(updated, [false, true]);
});

test('微信公众号是内置来源，可以更新关键词但不能新增或者切换类型', async () => {
  const wechat = { id: 'cn-wechat-embodied-ai', name: '微信公众号', kind: 'wechat_search',
    url: 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=AI', allowedHosts: ['www.sogou.com'],
    enabled: true, intervalMinutes: 60, categoryId: 'industry', keywords: ['AI'], collectorAccountIds: [] };
  const rss = { id: 'custom-rss', name: 'RSS', kind: 'rss_atom', url: 'https://example.com/feed',
    allowedHosts: ['example.com'], enabled: true, intervalMinutes: 60, categoryId: 'industry' };
  const saves: unknown[] = [];
  const repository = {
    getStatus: () => ({ available: true }), listSources: () => [wechat, rss],
    saveSource: (next: unknown) => { saves.push(next); },
  };
  const router = createNewsAdminRouter({ repository: () => repository as never,
    getActor: () => ({ userId: 'admin', role: 'admin' }), originAllowed: () => true,
    verifySource: async () => { throw new Error('编辑内置关键词无需验证上游'); } });
  const send = (path: string, method: string, input: unknown) => router.request(path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const newSource = { ...wechat, id: 'new-wechat', keywords: ['具身智能'] };
  assert.equal((await send('/sources', 'POST', newSource)).status, 409);
  assert.equal((await send('/sources/new-wechat', 'PUT', newSource)).status, 409);
  assert.equal((await send('/sources/custom-rss', 'PUT', { ...wechat, id: rss.id })).status, 409);
  assert.equal((await send(`/sources/${wechat.id}`, 'PUT', { ...rss, id: wechat.id })).status, 409);
  assert.equal(saves.length, 0);
  const updated = { ...wechat, keywords: ['AI', '具身智能'] };
  assert.equal((await send(`/sources/${wechat.id}`, 'PUT', updated)).status, 200);
  assert.deepEqual(saves, [{ ...updated, region: 'cn' }]);
});

test('社交关键词来源只允许绑定同平台账号，绑定前无法启用', async () => {
  let source = SEED_SOURCES.find((entry) => entry.kind === 'douyin_search')!;
  const repository = {
    getStatus: () => ({ available: true }), listSources: () => [source],
    saveSource: (next: typeof source) => { source = next; },
  };
  const accounts = [{ id: 'old-account', enabled: true }, { id: 'douyin-account', enabled: true, platform: 'douyin' }];
  const router = createNewsAdminRouter({ repository: () => repository as never,
    collectorAccounts: () => ({ list: () => accounts }) as never,
    getActor: () => ({ userId: 'admin', role: 'admin' }), originAllowed: () => true });
  const path = `/sources/${source.id}`;
  const send = (url: string, method: string, input: unknown) => router.request(url, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  assert.equal((await send(`${path}/enabled`, 'PATCH', { enabled: true })).status, 400);
  assert.equal((await send(path, 'PUT', { ...source, collectorAccountIds: ['old-account'] })).status, 400);
  assert.equal((await send(path, 'PUT', { ...source, keywords: ['机器人'], collectorAccountIds: ['douyin-account'] })).status, 200);
  assert.equal(decodeURIComponent(new URL(source.url).pathname), '/search/机器人');
  assert.equal((await send(`${path}/enabled`, 'PATCH', { enabled: true })).status, 200);
  assert.equal(source.enabled, true);
  assert.equal((await send(path, 'PUT', { ...source, collectorAccountIds: [] })).status, 400);
});

test('资讯管理结果只记录一次，成功受理采集时等待实际调度结果', async () => {
  let refreshAccepted = false;
  const facts: Array<{ action: string; result: string }> = [];
  const source = { id: 'sample', name: 'Sample', kind: 'rss_atom', url: 'https://example.com/feed', allowedHosts: ['example.com'], enabled: true, intervalMinutes: 60, categoryId: 'industry' };
  const repository = {
    getStatus: () => ({ available: true }), listSources: () => [source],
    saveSource: () => undefined, recordAudit: () => undefined,
  };
  const scheduler = {
    replaceSources: () => undefined,
    refreshSource: () => refreshAccepted ? { accepted: true } : { accepted: false, reason: 'cooldown' },
  };
  const router = createNewsAdminRouter({ repository: () => repository as never, scheduler: () => scheduler as never,
    getActor: () => ({ userId: 'admin', role: 'admin' }), originAllowed: () => true,
    observe: (_c, { action, result }) => { facts.push({ action, result }); },
  });
  const send = (path: string, method: string, input?: unknown) => router.request(path, { method,
    ...(input ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) } : {}) });
  assert.equal((await send('/sources/sample/enabled', 'PATCH', { enabled: 'off' })).status, 400);
  assert.equal((await send('/sources/sample/enabled', 'PATCH', { enabled: false })).status, 200);
  assert.equal((await send('/sources/sample/refresh', 'POST')).status, 409);
  refreshAccepted = true;
  assert.equal((await send('/sources/sample/refresh', 'POST')).status, 202);
  assert.deepEqual(facts, [
    { action: 'save_source', result: 'rejected' },
    { action: 'save_source', result: 'success' },
    { action: 'refresh_source', result: 'rejected' },
  ]);
});

test('打开和结束采集账号登录窗口仅允许管理员，并记录操作对象', async () => {
  let role: 'member' | 'admin' = 'member';
  const calls: string[] = [];
  const audit: unknown[] = [];
  const account = { id: 'account-id', name: '主账号', profile: 'internal-profile', enabled: true, status: 'unchecked' as const, lastUsedAt: null };
  const router = createNewsAdminRouter({
    repository: () => ({ getStatus: () => ({ available: true }), recordAudit: (...entry: unknown[]) => audit.push(entry) }) as never,
    getActor: () => ({ userId: 'operator', role }), originAllowed: () => true,
    collectorAccounts: () => ({
      list: () => [], listForAdmin: async () => [], save: () => { throw new Error('登录不走账号保存'); },
      openLogin: async (id) => {
        calls.push(id);
        return account;
      },
      closeLogin: async (id) => { calls.push(`close:${id}`); return account; },
    }),
  });
  assert.equal((await router.request('/collector-accounts/account-id/login', { method: 'POST' })).status, 403);
  assert.equal((await router.request('/collector-accounts/account-id/login', { method: 'DELETE' })).status, 403);
  role = 'admin';
  const response = await router.request('/collector-accounts/account-id/login', { method: 'POST' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { opened: true });
  const closed = await router.request('/collector-accounts/account-id/login', { method: 'DELETE' });
  assert.equal(closed.status, 200);
  assert.deepEqual(await closed.json(), { closed: true });
  assert.deepEqual(calls, ['account-id', 'close:account-id']);
  assert.deepEqual(audit, [
    ['operator', 'collector-account.login', { id: 'account-id', name: '主账号' }],
    ['operator', 'collector-account.login-close', { id: 'account-id', name: '主账号' }],
  ]);
});

test('资讯维护状态通过独立操作更新，并登记业务结果', async () => {
  const itemId = '0123456789abcdef0123456789abcdef';
  const publishedAt = Date.parse('2026-11-27T01:00:00Z');
  const calls: unknown[] = [];
  const facts: unknown[] = [];
  const router = createNewsAdminRouter({
    repository: () => ({
      getStatus: () => ({ available: true }),
      setItemReviewed: (...args: unknown[]) => { calls.push(args); return true; },
    }) as never,
    getActor: () => ({ userId: 'operator', role: 'admin' }), originAllowed: () => true,
    observe: (_c, fact) => facts.push(fact),
  });
  const response = await router.request(`/items/${itemId}/review`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewed: true, publishedAt }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reviewed: true });
  assert.deepEqual(calls, [[itemId, publishedAt, true, 'operator']]);
  assert.deepEqual(facts, [{ feature: 'news_admin', action: 'review_item', result: 'success' }]);
});

test('policy preview marks a limited scan as incomplete', async () => {
  let calls = 0;
  const repository = {
    getStatus: () => ({ available: true, version: 1, lastSuccessAt: null, loadedShards: [] }),
    list: async () => { calls++; return { items: [], nextCursor: `page-${calls}`, version: 1 }; },
  };
  const router = createNewsAdminRouter({ repository: () => repository as never,
    getActor: () => ({ userId: 'admin', role: 'admin' }), originAllowed: () => true });
  const response = await router.request('/policy/preview', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ blockedDomains: [], blockedKeywords: ['spam'], blockedUrls: [] }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).capped, true);
  assert.equal(calls, 10);
});

test('管理员可补录 AI 社交原帖，拒绝非官方域名和普通成员', async () => {
  let role: 'member' | 'admin' = 'member';
  let known = false;
  const inserted: Array<{ sourceId: string; items: Array<{ url: string; originalPublisher: string | null }> }> = [];
  const repository = {
    getStatus: () => ({ available: true, version: 1, lastSuccessAt: null, loadedShards: [] }),
    getStatistics: () => ({ itemCount: 0, shardCount: 0, bytes: 0, freeBytes: 1024 ** 3 }),
    list: async () => ({ items: [], nextCursor: null, version: 1 }),
    hasItemId: () => known,
    upsertBatch: async (batch: { sourceId: string; items: Array<{ url: string; originalPublisher: string | null }> }) => {
      inserted.push(batch); known = true; return { inserted: 1, version: 2 };
    },
    recordAudit: () => undefined,
  };
  const router = createNewsAdminRouter({ repository: () => repository as never,
    getActor: () => ({ userId: 'u1', role }), originAllowed: () => true });
  const body = JSON.stringify({ platform: 'weibo', url: 'https://weibo.com/123456/ABC', title: '某 AI 模型正式发布', author: '发布者', publishedAt: Date.now() - 60_000 });
  assert.equal((await router.request('/social-items', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 403);
  role = 'admin';
  assert.equal((await router.request('/social-items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body.replace('weibo.com', 'evil.example') })).status, 400);
  assert.equal(inserted.length, 0);
  assert.equal((await router.request('/social-items', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 201);
  assert.equal(inserted[0]?.sourceId, 'social-weibo');
  assert.equal(inserted[0]?.items[0]?.originalPublisher, '发布者');
  assert.equal((await router.request('/social-items', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 200);
  assert.equal(inserted.length, 1);
});
