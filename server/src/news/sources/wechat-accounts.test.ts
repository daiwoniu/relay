import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WechatAccounts, WechatAccountInput, searchAccountKeywords, type WechatCollectorAccount } from './wechat-accounts.js';
import { WechatSearchError } from './wechat-search-parser.js';
import type { NewsSource } from './source-types.js';

const source: NewsSource = {
  id: 'wechat-test', name: 'Wechat', kind: 'wechat_search', enabled: true,
  url: 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=AI', allowedHosts: ['www.sogou.com'],
  intervalMinutes: 60, categoryId: 'industry',
};

test('旧的浏览器故障账号冷却后自动探测，恢复后可继续采集', async (t) => {
  let now = Date.parse('2026-11-27T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  let saved: WechatCollectorAccount[] = [{ id: 'xhs', name: '小红书', enabled: true, profile: 'xhs-test',
    platform: 'xiaohongshu', status: 'browser_unavailable', lastUsedAt: now }];
  let attempts = 0;
  const accounts = new WechatAccounts({ getCollectorAccounts: () => saved, saveCollectorAccounts: (next) => { saved = next; } },
    'fixture-profile-path', async () => {
      if (++attempts === 1) throw new Error('临时浏览器故障');
      return { candidates: [] };
    });
  const xhs = { ...source, kind: 'xiaohongshu_search' as const, collectorAccountIds: ['xhs'] };
  const options = { signal: new AbortController().signal };
  assert.equal((await accounts.fetch(xhs, options))?.status, 'deferred');
  assert.equal(attempts, 0);
  now += 15 * 60_000;
  assert.equal((await accounts.fetch(xhs, options))?.status, 'failed');
  assert.equal((await accounts.fetch(xhs, options))?.status, 'deferred');
  now += 15 * 60_000;
  assert.equal((await accounts.fetch(xhs, options))?.status, 'ok');
  assert.equal(saved[0]?.status, 'ready');
});

test('绑定账号忙时返回暂缓，释放后可以立即使用', async () => {
  let saved: WechatCollectorAccount[] = [];
  let finish!: (result: { candidates: [] }) => void;
  const accounts = new WechatAccounts({
    getCollectorAccounts: () => saved,
    saveCollectorAccounts: (next) => { saved = next; },
  }, 'fixture-profile-path', async () => new Promise((resolve) => { finish = resolve; }));
  const account = accounts.save({ id: 'collector', name: '采集账号', enabled: true });
  const bound = { ...source, collectorAccountIds: [account.id] };
  const options = { signal: new AbortController().signal };
  const active = accounts.fetch(bound, options);
  assert.match(accounts.temporarilyBlocked(bound) ?? '', /另一来源采集/);
  const next = await accounts.fetch(bound, options);
  assert.equal(next?.status, 'deferred');
  assert.match(next?.error ?? '', /另一来源采集/);
  finish({ candidates: [] });
  assert.equal((await active)?.status, 'ok');
  assert.equal(accounts.temporarilyBlocked(bound), undefined);
});

test('平台账号仅用于绑定的同平台来源，旧账号继续归属公众号', async () => {
  let saved: WechatCollectorAccount[] = [];
  const profiles: string[] = [];
  const accounts = new WechatAccounts({
    getCollectorAccounts: () => saved,
    saveCollectorAccounts: (next) => { saved = next; },
  }, 'fixture-profile-path', async (profile) => {
    profiles.push(profile);
    return { candidates: [] };
  });
  const wechat = accounts.save({ id: 'collect-wechat', name: '旧账号', enabled: true });
  const douyin = accounts.save({ id: 'collect-douyin', name: '抖音', platform: 'douyin', enabled: true });
  const keywordSource = { ...source, kind: 'douyin_search' as const, keywords: ['具身智能'] };
  const options = { signal: new AbortController().signal };
  assert.equal((await accounts.fetch(keywordSource, options))?.status, 'failed');
  assert.equal((await accounts.fetch({ ...keywordSource, collectorAccountIds: [wechat.id] }, options))?.status, 'failed');
  assert.equal((await accounts.fetch({ ...keywordSource, collectorAccountIds: [douyin.id] }, options))?.status, 'ok');
  assert.equal((await accounts.fetch(source, options))?.status, 'ok');
  assert.deepEqual(profiles, [douyin.profile, wechat.profile]);
  assert.throws(() => accounts.save({ ...douyin, platform: 'kuaishou' }), /平台不可修改/);
});

test('账号按轮次使用并记住异常，不在同一轮切换账号', async () => {
  let saved: WechatCollectorAccount[] = [];
  const selected: string[] = [];
  const accounts = new WechatAccounts({
    getCollectorAccounts: () => saved,
    saveCollectorAccounts: (next) => { saved = next; },
  }, 'fixture-profile-path', async (profile, source) => {
    selected.push(profile);
    return searchAccountKeywords(source, async () => {
      if (profile === 'profile-a') throw new WechatSearchError('login_required', '登录失效');
      return [];
    });
  });
  const create = (id: string) => accounts.save(WechatAccountInput.parse({ id: `account-${id}`, name: id, profile: `profile-${id}`, enabled: true }));
  create('a'); create('b'); create('c');
  const options = { signal: new AbortController().signal };
  assert.equal((await accounts.fetch(source, options))?.status, 'failed');
  assert.deepEqual(selected, ['profile-a']);
  assert.equal(saved[0]?.status, 'login_required');
  assert.equal((await accounts.fetch(source, options))?.status, 'ok');
  assert.equal((await accounts.fetch(source, options))?.status, 'ok');
  assert.equal((await accounts.fetch(source, options))?.status, 'ok');
  assert.deepEqual(selected, ['profile-a', 'profile-b', 'profile-c', 'profile-b']);
  assert.equal(saved[1]?.status, 'ready');
  assert.throws(() => accounts.save({ id: 'another', name: '重复', profile: 'profile-b', enabled: true }), /已被其他账号使用/);
  assert.equal(WechatAccountInput.safeParse({ id: 'intruder', name: 'Invalid', profile: '../Default', enabled: true }).success, false);
  accounts.save({ id: 'account-a', name: 'A', profile: 'profile-a', enabled: true, reset: true });
  assert.equal(saved[0]?.status, 'unchecked');
  assert.equal((await accounts.fetch({ ...source, kind: 'rss_atom' }, options)), null);
  assert.equal(await accounts.fetch({ ...source, collectorAccountIds: [] }, options), null);
  assert.equal((await accounts.fetch({ ...source, collectorAccountIds: ['account-c'] }, options))?.status, 'ok');
  assert.equal(selected.at(-1), 'profile-c');
  accounts.save({ id: 'account-c', name: 'C', enabled: false });
  assert.equal((await accounts.fetch({ ...source, collectorAccountIds: ['account-c'] }, options))?.status, 'failed');
  const created = accounts.save({ id: 'account-new', name: '新增账号', enabled: true });
  assert.match(created.profile, /^wechat-[0-9a-f]{24}$/);
  assert.equal(accounts.save({ id: created.id, name: '换个备注', enabled: true }).profile, created.profile);
});

test('搜狗验证中止剩余关键词，保留此前结果并标记账号需要验证', async () => {
  let saved: WechatCollectorAccount[] = [];
  const queries: string[] = [];
  const candidate = { sourceId: source.id, rawUrl: 'https://mp.weixin.qq.com/s/article-1', baseUrl: source.url,
    title: 'AI 发布', description: null, rawPublishedAt: null };
  const accounts = new WechatAccounts({
    getCollectorAccounts: () => saved,
    saveCollectorAccounts: (next) => { saved = next; },
  }, 'fixture-profile-path', async (_profile, source) => searchAccountKeywords(source, async (query) => {
    const keyword = new URL(query.url).searchParams.get('query')!;
    queries.push(keyword);
    if (keyword === '国产大模型') throw new WechatSearchError('access_restricted', '搜狗微信搜索需要访问验证');
    return [candidate];
  }));
  accounts.save({ id: 'collector', name: '采集账号', enabled: true });
  const result = await accounts.fetch({ ...source, keywords: ['具身智能', '国产大模型', 'AI智能体'] }, { signal: new AbortController().signal });
  assert.deepEqual(queries, ['具身智能', '国产大模型']);
  assert.equal(result?.status, 'failed');
  assert.deepEqual(result.candidates, [candidate]);
  assert.match(result.error ?? '', /国产大模型.*安全验证.*未采集：AI智能体/);
  assert.equal(saved[0]?.status, 'access_restricted');
  assert.equal(saved[0]?.attentionKeyword, '国产大模型');
  assert.equal((await accounts.fetch(source, { signal: new AbortController().signal }))?.status, 'deferred');
  assert.match(accounts.temporarilyBlocked(source) ?? '', /国产大模型.*安全验证/);
});

test('验证窗口打开到中断关键词，后台窗口确认关闭后才释放账号', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'relay-wechat-login-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  let saved: WechatCollectorAccount[] = [{ id: 'collector', name: '账号', profile: 'fixture', enabled: true,
    status: 'access_restricted', attentionKeyword: '国产大模型', lastUsedAt: null }];
  let windowState: 'open' | 'background' | 'closed' = 'background';
  let keyword: string | null = null;
  const closeAttempts: number[] = [];
  const dedicated = { pid: 1234, marker: 'fixture-marker', onExit() {} };
  const accounts = new WechatAccounts({
    getCollectorAccounts: () => saved, saveCollectorAccounts: (next) => { saved = next; },
  }, root, async () => ({ candidates: [] }), {
    async open(_edge, _folder, url) {
      keyword = new URL(url).searchParams.get('query');
      return dedicated;
    },
    async check(_edge, _folder, browser, close) {
      assert.equal(browser, dedicated);
      if (close) closeAttempts.push(browser.pid);
      return windowState;
    },
  });
  await accounts.openLogin('collector');
  assert.equal(keyword, '国产大模型');
  assert.equal((await accounts.listForAdmin())[0]?.loginWindow, 'background');
  assert.match(accounts.temporarilyBlocked(source) ?? '', /结束登录/);
  await assert.rejects(accounts.closeLogin('collector'), /仍在运行/);
  assert.match(accounts.temporarilyBlocked(source) ?? '', /结束登录/);
  windowState = 'closed';
  assert.equal((await accounts.closeLogin('collector'))?.id, 'collector');
  assert.equal(await accounts.closeLogin('collector'), null);
  assert.deepEqual(closeAttempts, [1234, 1234]);
  assert.equal((await accounts.listForAdmin())[0]?.loginWindow, undefined);
  assert.equal(accounts.temporarilyBlocked(source), undefined);
  assert.equal((await accounts.fetch(source, { signal: new AbortController().signal }))?.status, 'ok');
  assert.equal(saved[0]?.attentionKeyword, undefined);
});
