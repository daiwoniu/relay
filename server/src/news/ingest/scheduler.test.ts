import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openNewsRepository } from '../storage/news-repository.js';
import { createNewsScheduler } from './scheduler.js';
import { fetchSource, GITHUB_RATE_LIMIT_ERROR } from '../sources/fetch-source.js';
import { snapshotFromItem } from '../snapshot/archive.js';
import type { NewsSource, SourceFetchResult } from '../sources/source-types.js';
import type { NewsItemInput } from '../types.js';

function fixtureDirectory(): string {
  const root = path.resolve('..', '.relay-dev', 'news-ingest-tests');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'case-'));
}

function source(id: string): NewsSource {
  return { id, name: id, kind: 'rss_atom', url: `https://example.org/${id}`, allowedHosts: ['example.org'], enabled: true, intervalMinutes: 15, categoryId: 'industry' };
}

function fetched(id: string, at: number): SourceFetchResult {
  return { status: 'ok', etag: null, lastModified: null, candidates: [{ sourceId: id, rawUrl: '/release', baseUrl: `https://example.org/${id}`, title: 'OpenAI releases new model Orion', description: 'AI model', rawPublishedAt: new Date(at).toISOString() }] };
}

test('GitHub 限流会延后同接口的其他来源，也拒绝提前手动采集', async () => {
  const now = Date.parse('2026-11-27T01:00:00Z');
  const sources = ['one', 'two'].map((id) => ({ ...source(id), kind: 'github_releases' as const }));
  const scheduled: Array<[string, number]> = [];
  const calls: string[] = [];
  const scheduler = createNewsScheduler({ sources, clock: () => now, limits: { maxConcurrent: 1 },
    repository: { getSourceState: () => ({ nextFetchAt: now - 1, failureCount: 0 }), recordSourceAttempt: () => undefined,
      scheduleSource: (id: string, at: number) => scheduled.push([id, at]), getGithubRetryAt: () => 0, saveGithubRetryAt: () => undefined } as never,
    fetchSource: async (entry) => {
      calls.push(entry.id);
      return { status: 'rate_limited', candidates: [], etag: null, lastModified: null,
        retryAfterMs: 300_000, error: GITHUB_RATE_LIMIT_ERROR };
    },
  });
  scheduler.start();
  try {
    await scheduler.runDue();
    assert.deepEqual(calls, ['one']);
    assert.deepEqual(scheduled, [['two', now + 300_000]]);
    assert.equal(scheduler.refreshSource('two', { id: 'admin', role: 'admin' }).reason, 'rate_limited');
  } finally { await scheduler.stop(); }
});

test('试采集触发的 GitHub 限流跨重启保留，恢复时使用原始额度时间', async () => {
  const dir = fixtureDirectory();
  let repo = await openNewsRepository(dir);
  let now = Date.parse('2026-11-27T01:00:00Z');
  const trial = { ...source('trial'), kind: 'github_releases' as const, enabled: false };
  try {
    const scheduler = createNewsScheduler({ repository: repo, sources: [], clock: () => now });
    scheduler.observeGithubLimit(trial, { status: 'rate_limited', candidates: [], etag: null, lastModified: null, retryAfterMs: 120_000 });
    await repo.close();
    repo = await openNewsRepository(dir);
    const reopened = createNewsScheduler({ repository: repo, sources: [], clock: () => now });
    assert.equal(reopened.githubCooldown(trial), now + 120_000);
    now += 120_000;
    assert.equal(reopened.githubCooldown(trial), undefined);
  } finally { await repo.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('订阅 304 按页补齐近期入库的旧文章快照，不重复写入资讯', async () => {
  const dir = fixtureDirectory();
  const repo = await openNewsRepository(dir);
  let now = Date.parse('2026-11-27T01:00:00Z');
  const entry = source('archive');
  const item: NewsItemInput = { id: 'legacy', eventId: 'legacy', sourceId: entry.id, url: 'https://example.org/old',
    title: 'AI 资讯', description: '摘要', publishedAt: Date.parse('2026-10-15T00:00:00Z'), firstFetchedAt: now - 86_400_000,
    categoryId: 'industry', topicIds: [], entityIds: [], eventTypeId: null, language: 'zh' };
  const archive = { capture: async (candidate: NewsItemInput) => ({ ...snapshotFromItem(candidate, now), attemptedAt: now, body: '补齐原文',
    blocks: [{ kind: 'paragraph' as const, text: '补齐原文' }], bodyComplete: true, layoutAttempted: true }) };
  const scheduler = createNewsScheduler({ repository: repo, sources: [entry], archive, clock: () => now, canWrite: () => true,
    fetchSource: async () => ({ status: 'not_modified', candidates: [], etag: 'same', lastModified: null }) });
  try {
    const covered = Array.from({ length: 50 }, (_, index) => ({ ...item, id: `covered-${index}`, publishedAt: now - 1000, firstFetchedAt: now - 1000 }));
    const waiting = ['later-1', 'later-2'].map((id, index) => ({ ...item, id, firstFetchedAt: item.firstFetchedAt - index - 1 }));
    await repo.upsertBatch({ sourceId: entry.id, fetchedAt: item.firstFetchedAt, nextFetchAt: now - 1, items: [item, ...covered, ...waiting],
      snapshots: [
        ...covered.map((existing) => ({ ...snapshotFromItem(existing), partial: false, layoutAttempted: true })),
        { ...snapshotFromItem(waiting[0]!), partial: false },
      ] });
    scheduler.start();
    await scheduler.runDue();
    assert.equal(repo.getSnapshot(item.id), null);
    now += 15 * 60_000;
    await scheduler.runDue();
    assert.equal(repo.getSnapshot(item.id)?.body, '补齐原文');
    assert.deepEqual(repo.getSnapshot('later-1')?.blocks, [{ kind: 'paragraph', text: '补齐原文' }]);
    assert.equal(repo.getSnapshot('later-2'), null);
    now += 86_400_000;
    await scheduler.runDue();
    assert.equal(repo.getSnapshot('later-2')?.body, '补齐原文');
    assert.equal(repo.getSourceItemCounts()[entry.id], 53);
    assert.equal(repo.getSourceState(entry.id)?.lastInsertedCount, 0);
  } finally { await scheduler.stop(); await repo.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('账号占用时拒绝手动采集，自动任务只短暂延后而不记失败', async () => {
  const base = Date.parse('2026-11-27T00:00:00Z');
  const now = base + 60_000;
  const scheduled: Array<{ id: string; at: number }> = [];
  const entry = source('blocked');
  const scheduler = createNewsScheduler({
    sources: [entry], clock: () => now,
    temporaryBlock: () => '账号的登录窗口仍在运行',
    repository: {
      getSourceState: () => ({ nextFetchAt: base, failureCount: 2 }),
      scheduleSource: (id: string, at: number) => scheduled.push({ id, at }),
      recordSourceAttempt: () => assert.fail('暂缓不能记入采集失败'),
    } as never,
    fetchSource: async () => ({ status: 'deferred', candidates: [], etag: null, lastModified: null }),
  });
  scheduler.start();
  try {
    assert.deepEqual(scheduler.refreshSource(entry.id, { id: 'admin', role: 'admin' }), {
      accepted: false, reason: 'collector_busy', error: '账号的登录窗口仍在运行',
    });
    await scheduler.runDue();
    assert.deepEqual(scheduled, [{ id: entry.id, at: now + 60_000 }]);
  } finally { await scheduler.stop(); }
});

test('微信公众号关键词按计划入库，跟踪参数变化时去重，遇登录限制时保留历史并退避', async () => {
  const dir = fixtureDirectory();
  const repo = await openNewsRepository(dir);
  let now = Date.parse('2026-11-26T10:00:00Z');
  let requests = 0;
  const entry: NewsSource = {
    ...source('wechat-test'), kind: 'wechat_search', region: 'cn',
    url: 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=robotics', allowedHosts: ['www.sogou.com'],
  };
  const scheduler = createNewsScheduler({ repository: repo, sources: [entry], clock: () => now, canWrite: () => true,
    fetchSource: (config, options) => requests === 3
      ? Promise.resolve({ status: 'failed', candidates: [{
        sourceId: config.id, rawUrl: 'https://mp.weixin.qq.com/s/another-article', baseUrl: config.url, title: 'AI 模型发布',
        description: null, rawPublishedAt: '2026-11-26T08:00:00+08:00',
      }], etag: null, lastModified: null, error: '关键词「AI智能体」· 采集账号需要安全验证' })
      : fetchSource(config, options, { fetch: async (url, request) => {
      assert.equal(url, entry.url);
      assert.deepEqual(request.allowedHosts, ['www.sogou.com']);
      assert.match(request.accept ?? '', /text\/html/);
      requests += 1;
      const article = `https://mp.weixin.qq.com/s?__biz=demo&amp;mid=42&amp;idx=1&amp;sn=abc&amp;chksm=${requests}`;
      const html = requests === 3 ? '<p>请登录后继续查看内容</p>' : `<article class="result-card">
        <a href="${article}" data-log='{"linkid":"title"}'>具身智能专题</a>
        <a href="${article}" data-log='{"linkid":"metainfo"}'><span>测试公众号</span><span>2026-11-25</span></a>
      </article>`;
      return { status: 200, body: Buffer.from(html), headers: {} };
    } }) });
  try {
    repo.ensureSources([entry]);
    scheduler.start();
    for (let round = 0; round < 3; round += 1) {
      now = scheduler.status().sources[0]!.nextFetchAt;
      await scheduler.runDue();
      assert.equal(repo.getSourceState(entry.id)?.lastInsertedCount, [1, 0, null][round]);
    }
    const data = await repo.list({ from: now - 2 * 86_400_000, to: now + 1000, limit: 20 });
    assert.equal(requests, 3);
    assert.equal(repo.getSourceItemCounts()[entry.id], 1);
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0]?.sources[0]?.url, 'https://mp.weixin.qq.com/s?__biz=demo&idx=1&mid=42&sn=abc');
    assert.equal(data.items[0]?.sources[0]?.originalPublisher, '测试公众号');
    assert.equal(data.items[0]?.sources[0]?.publishedAt, Date.parse('2026-11-25T00:00:00+08:00'));
    assert.equal(repo.getSourceState(entry.id)?.failureCount, 1);
    assert.match(repo.getSourceState(entry.id)?.lastError ?? '', /要求登录/);
    assert.ok(scheduler.status().sources[0]!.nextFetchAt > now);
    const lastSuccessAt = repo.getSourceState(entry.id)?.lastSuccessAt;
    now = scheduler.status().sources[0]!.nextFetchAt;
    await scheduler.runDue();
    const interrupted = repo.getSourceState(entry.id);
    assert.equal(repo.getSourceItemCounts()[entry.id], 2);
    assert.equal(interrupted?.lastInsertedCount, 1);
    assert.equal(interrupted?.lastSuccessAt, lastSuccessAt);
    assert.equal(interrupted?.failureCount, 2);
    assert.match(interrupted?.lastError ?? '', /AI智能体.*安全验证/);
  } finally {
    await scheduler.stop();
    await repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('手动刷新在真实采集结算后才观察一次，202受理和自动任务不伪造成功',async()=>{
  const facts:Array<{userId:string;factId:string;operationId:string;result:string}>=[],states=new Map<string,any>(),release:Array<(result:SourceFetchResult)=>void>=[];
  let completed!:()=>void;const observed=new Promise<void>(resolve=>{completed=resolve;});
  const scheduler=createNewsScheduler({sources:[source('one'),source('two')],repository:{getSourceState:(id:string)=>states.get(id),recordSourceAttempt:(value:any)=>{states.set(value.sourceId,{failureCount:value.failed?1:0});}} as any,
    fetchSource:()=>new Promise(resolve=>release.push(resolve)),observeManualRefresh:fact=>{facts.push(fact);if(facts.length===2)completed();}});
  const operationId='00000000-0000-4000-8000-000000000001';
  assert.equal(scheduler.refreshSource('one',{id:'admin-owner',role:'admin'},operationId).accepted,true);
  assert.equal(scheduler.refreshSource('two',{id:'admin-owner',role:'admin'},operationId).accepted,true);
  assert.equal(facts.length,0,'受理时尚未完成');
  release[0]({status:'not_modified',candidates:[],etag:null,lastModified:null});
  release[1]({status:'failed',candidates:[],etag:null,lastModified:null,error:'sensitive-failure'});
  await observed;await scheduler.stop();
  assert.equal(facts.length,2);assert.equal(facts[0].operationId,operationId);assert.deepEqual(facts.map(f=>f.result),['success','error']);
  assert.notEqual(facts[0].factId,facts[1].factId,'关联号复用不能合并独立业务事实');
  assert.doesNotMatch(JSON.stringify(facts),/sensitive-failure|example.org/);
});

test('手动来源不会被定时抓取，实时显示手动运行，停用时取消写入', async () => {
  const saved: unknown[] = [];
  const now = Date.parse('2026-11-27T00:00:00Z');
  const entry = { ...source('manual'), manualOnly: true };
  let finish!: (result: SourceFetchResult) => void;
  let signal: AbortSignal | undefined;
  const scheduler = createNewsScheduler({ sources: [entry], clock: () => now,
    repository: { getSourceState: () => ({ nextFetchAt: now - 1 }), recordSourceAttempt: (attempt: unknown) => saved.push(attempt) } as never,
    fetchSource: async (_entry, options) => { signal = options.signal; return new Promise((resolve) => { finish = resolve; }); },
  });
  scheduler.start();
  await scheduler.runDue();
  assert.equal(signal, undefined);
  assert.equal(scheduler.refreshSource(entry.id, { id: 'owner', role: 'admin' }).accepted, true);
  assert.deepEqual(scheduler.activeSources().get(entry.id), { trigger: 'manual', startedAt: now });
  scheduler.replaceSources([{ ...entry, enabled: false }]);
  assert.equal(signal!.aborted, true);
  finish(fetched(entry.id, now));
  await scheduler.stop();
  assert.equal(scheduler.activeSources().size, 0);
  assert.deepEqual(saved, []);
});

test('归并候选会跨过最近 50 条事件', async () => {
  const dir = fixtureDirectory();
  try {
    const now = Date.parse('2026-10-15T10:00:00Z');
    const repo = await openNewsRepository(dir);
    const older: NewsItemInput = {
      id: 'older', eventId: 'shared-event', sourceId: 'one', url: 'https://example.org/older',
      title: 'OpenAI releases new model Orion', description: 'AI model', publishedAt: now - 61 * 60_000,
      firstFetchedAt: now - 61 * 60_000, categoryId: 'industry', topicIds: [], entityIds: ['openai'],
      eventTypeId: 'release', language: 'en',
    };
    const newer = Array.from({ length: 60 }, (_, index): NewsItemInput => ({
      ...older, id: `filler-${index}`, eventId: `filler-${index}`, title: `AI tooling update ${index}`,
      url: `https://example.org/filler-${index}`, publishedAt: now - index * 60_000,
    }));
    await repo.upsertBatch({ sourceId: 'one', fetchedAt: now, nextFetchAt: now, items: [older, ...newer] });
    const scheduler = createNewsScheduler({ repository: repo, sources: [source('two')], clock: () => now,
      fetchSource: async () => fetched('two', now), canWrite: () => true });
    scheduler.start();
    const due = scheduler.status().sources[0]!.nextFetchAt;
    await scheduler.stop();
    const running = createNewsScheduler({ repository: repo, sources: [source('two')], clock: () => due,
      fetchSource: async () => fetched('two', now), canWrite: () => true });
    running.start();
    await running.runDue();
    const page = await repo.list({ from: now - 2 * 60 * 60_000, to: now + 1000, limit: 50 });
    const merged = page.items.find((event) => event.eventId === 'shared-event');
    assert.equal(merged?.sources.length, 2);
    await running.stop();
    await repo.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('首次启动错峰且持久恢复下次抓取，不立即齐发来源', async () => {
  const dir = fixtureDirectory();
  try {
    let now = Date.parse('2026-10-15T10:00:00Z');
    const repo = await openNewsRepository(dir);
    const calls: string[] = [];
    const scheduler = createNewsScheduler({ repository: repo, sources: [source('one'), source('two')], clock: () => now, fetchSource: async (entry) => { calls.push(entry.id); return fetched(entry.id, now); }, limits: { maxConcurrent: 2 }, canWrite: () => true });
    scheduler.start();
    await scheduler.runDue();
    assert.deepEqual(calls, []);
    const due = scheduler.status().sources.map((entry) => entry.nextFetchAt);
    assert.ok(due[0] > now && due[1] > due[0]);
    now = due[0];
    await scheduler.runDue();
    assert.deepEqual(calls, ['one']);
    await scheduler.stop();
    await repo.close();

    const reopened = await openNewsRepository(dir);
    const resumed = createNewsScheduler({ repository: reopened, sources: [source('one'), source('two')], clock: () => now, fetchSource: async () => fetched('one', now), limits: { maxConcurrent: 2 }, canWrite: () => true });
    resumed.start();
    assert.equal(resumed.status().sources.find((entry) => entry.sourceId === 'one')?.nextFetchAt, reopened.getSourceState('one')?.nextFetchAt);
    await resumed.stop();
    await reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('304 不递增资讯版本，429 退避且失败来源不阻断其他来源', async () => {
  const dir = fixtureDirectory();
  try {
    let now = Date.parse('2026-10-15T10:00:00Z');
    const repo = await openNewsRepository(dir);
    let oneCalls = 0;
    const scheduler = createNewsScheduler({ repository: repo, sources: [source('one'), source('two')], clock: () => now, fetchSource: async (entry) => {
      if (entry.id === 'one') { oneCalls += 1; return oneCalls === 1 ? fetched('one', now) : { status: 'not_modified', candidates: [], etag: null, lastModified: null }; }
      return { status: 'rate_limited', candidates: [], etag: null, lastModified: null, retryAfterMs: 3_600_000 };
    }, limits: { maxConcurrent: 2 }, canWrite: () => true });
    scheduler.start();
    now += 15 * 60_000;
    await scheduler.runDue();
    assert.equal(repo.getStatus().version, 1);
    const firstSuccess = repo.getSourceState('one')?.lastSuccessAt;
    assert.equal(repo.getSourceState('two')?.lastSuccessAt, null);
    assert.ok((repo.getSourceState('two')?.nextFetchAt ?? 0) >= now + 3_600_000);
    now += 15 * 60_000;
    await scheduler.runDue();
    assert.equal(repo.getStatus().version, 1);
    assert.equal(repo.getSourceState('one')?.lastSuccessAt, firstSuccess);
    await scheduler.stop();
    await repo.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('磁盘不足暂停新增但保留既有可读内容，管理员刷新受冷却约束', async () => {
  const dir = fixtureDirectory();
  try {
    let now = Date.parse('2026-10-15T10:00:00Z');
    const repo = await openNewsRepository(dir);
    let available = true;
    const scheduler = createNewsScheduler({ repository: repo, sources: [source('one')], clock: () => now, fetchSource: async () => fetched('one', now), limits: { maxConcurrent: 2 }, canWrite: () => available });
    scheduler.start();
    now += 15 * 60_000;
    await scheduler.runDue();
    assert.equal(repo.getStatus().version, 1);
    available = false;
    now += 15 * 60_000;
    await scheduler.runDue();
    assert.equal(repo.getStatus().version, 1);
    assert.equal((await repo.list({ from: now - 60 * 60_000, to: now, limit: 20 })).items.length, 1);
    assert.equal(scheduler.refreshSource('one', { id: 'admin', role: 'admin' }).accepted, false);
    await scheduler.stop();
    await repo.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('两个重叠轮询也不超过全局两源并发上限', async () => {
  const dir = fixtureDirectory();
  try {
    let now = Date.parse('2026-10-15T10:00:00Z');
    const repo = await openNewsRepository(dir);
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const scheduler = createNewsScheduler({ repository: repo, sources: [source('one'), source('two'), source('three')], clock: () => now, fetchSource: async (entry) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return fetched(entry.id, now);
    }, limits: { maxConcurrent: 2 }, canWrite: () => true });
    scheduler.start();
    now += 15 * 60_000;
    const first = scheduler.runDue();
    await new Promise((resolve) => setImmediate(resolve));
    const second = scheduler.runDue();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(peak, 2);
    assert.equal(releases.length, 2);
    while (releases.length) releases.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    while (releases.length) releases.shift()!();
    await Promise.all([first, second]);
    assert.equal(peak, 2);
    await scheduler.stop();
    await repo.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭调度器会取消进行中的来源请求', async () => {
  const dir = fixtureDirectory();
  try {
    let now = Date.parse('2026-10-15T10:00:00Z');
    const repo = await openNewsRepository(dir);
    let cancelled = false;
    const scheduler = createNewsScheduler({ repository: repo, sources: [source('one')], clock: () => now, fetchSource: async (_entry, options) => new Promise((resolve) => {
      options.signal.addEventListener('abort', () => { cancelled = true; resolve({ status: 'failed', candidates: [], etag: null, lastModified: null, error: 'cancelled' }); }, { once: true });
    }), limits: { maxConcurrent: 2 }, canWrite: () => true });
    scheduler.start();
    now += 15 * 60_000;
    const pending = scheduler.runDue();
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.race([scheduler.stop(), new Promise((_, reject) => setTimeout(() => reject(new Error('关闭未取消抓取')), 500))]);
    await pending;
    assert.equal(cancelled, true);
    await repo.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('并发抓取的跨月相似报道串行入库并合成一张卡', async () => {
  const dir = fixtureDirectory();
  try {
    let now = Date.parse('2026-02-01T01:00:00Z');
    const repo = await openNewsRepository(dir);
    const scheduler = createNewsScheduler({ repository: repo, sources: [source('one'), source('two')], clock: () => now, fetchSource: async (entry) => ({
      status: 'ok', etag: null, lastModified: null,
      candidates: [{ sourceId: entry.id, baseUrl: entry.url, rawUrl: `/${entry.id}`, title: 'OpenAI releases new model Orion', description: 'AI model', rawPublishedAt: entry.id === 'one' ? '2026-01-31T23:30:00Z' : '2026-02-01T00:30:00Z' }],
    }), limits: { maxConcurrent: 2 }, canWrite: () => true });
    scheduler.start();
    now += 15 * 60_000;
    await scheduler.runDue();
    const page = await repo.list({ from: Date.parse('2026-01-31T23:00:00Z'), to: now, limit: 20 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.sources.length, 2);
    await scheduler.stop();
    await repo.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
