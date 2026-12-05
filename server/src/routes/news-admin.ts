import { Hono, type Context } from 'hono';
import { observeNews,type NewsAnalyticsObserver } from '../news/analytics-observation.js';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { getRequestActor, type Actor, type RelayEnv } from '../auth/authorization.js';
import { isAllowedOrigin } from '../security.js';
import { fetchSource } from '../news/sources/fetch-source.js';
import type { NewsSource, SourceFetchResult } from '../news/sources/source-types.js';
import { keywordPlatform } from '../news/sources/keyword-platforms.js';
import type { NewsRepository } from '../news/storage/news-repository.js';
import type { NewsScheduler } from '../news/ingest/scheduler.js';
import { GlobalNewsPolicySchema, matchesGlobalBlock, validateSourceConfig } from '../news/policy/global-policy.js';
import { SOCIAL_PLATFORMS, socialSourceNames, validSocialUrl } from '../news/sources/social-platforms.js';
import { isLocalRsshubUrl } from '../news/sources/rsshub-local.js';
import { normalizeCandidate } from '../news/ingest/normalizer.js';
import { chooseEventId, NEWS_EVENT_WINDOW_MS } from '../news/ingest/event-cluster.js';
import { classifyNews } from '../news/ingest/classify-news.js';
import { snapshotFromItem, type NewsArchive } from '../news/snapshot/archive.js';
import { WechatAccountInput, type WechatAccounts } from '../news/sources/wechat-accounts.js';

const correctionSchema = z.object({
  hidden: z.boolean(), categoryId: z.string().regex(/^[a-z0-9_]{2,64}$/).optional(),
  topicIds: z.array(z.string().regex(/^[a-z0-9_]{2,64}$/)).max(16).optional(),
  entityIds: z.array(z.string().regex(/^[a-z0-9_]{2,64}$/)).max(16).optional(),
  relatedEntityIds: z.array(z.string().regex(/^[a-z0-9_]{2,64}$/)).max(16).optional(),
  eventTypeId: z.string().regex(/^[a-z0-9_]{2,64}$/).nullable().optional(),
}).strict();
type Repo = Pick<NewsRepository, 'getStatus' | 'getSourceState' | 'getSourceItemStats' | 'getSourceConfigTimes' | 'listSources' | 'saveSource' | 'getGlobalPolicy' | 'saveGlobalPolicy' | 'list' | 'listMaintenanceItems' | 'getCorrection' | 'getItemMaintenance' | 'listCorrections' | 'saveCorrection' | 'setItemReviewed' | 'listCategories' | 'saveCategory' | 'listAudit' | 'recordAudit' | 'getStatistics' | 'upsertBatch' | 'hasItemId' | 'getOriginalItem' | 'saveEditorialEvent'>;

const maintenanceQuery = z.object({
  days: z.enum(['1', '7', '30', 'all']).default('7'),
  source: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
  q: z.string().trim().max(120).optional(),
  status: z.enum(['all', 'hidden', 'corrected']).default('all'),
  review: z.enum(['all', 'pending', 'reviewed']).default('all'),
  date: z.enum(['published', 'ingested']).default('published'),
  direction: z.enum(['newest', 'oldest']).default('newest'),
  cursor: z.string().max(256).optional(),
});
const itemReviewSchema = z.object({ reviewed: z.boolean(), publishedAt: z.number().int().min(0).max(Date.UTC(9999, 11, 31)) }).strict();
const eventItem = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/), publishedAt: itemReviewSchema.shape.publishedAt }).strict();
const eventCorrection = z.object({ item: eventItem, target: eventItem.nullable() }).strict();

const sourceEnabledSchema = z.object({ enabled: z.boolean() }).strict();
const refreshErrors: Record<string, string> = {
  forbidden: '仅管理员可以采集',
  source_disabled_or_missing: '请先启用来源',
  running: '这个来源正在采集',
  capacity: '采集任务已满，请稍后再试',
  cooldown: '该来源刚采集过，请在两分钟后再试',
  scheduler_unavailable: '采集服务暂不可用',
};

const socialItemSchema = z.object({
  platform: z.enum(['wechat', 'xiaohongshu', 'douyin', 'kuaishou', 'weibo']),
  url: z.string().url().max(2048),
  title: z.string().trim().min(2).max(300),
  description: z.string().trim().max(1000).optional(),
  author: z.string().trim().min(1).max(120),
  publishedAt: z.number().int(),
}).strict();

// First committed AI news reading page (ac393418).
const LEGACY_SOURCE_CONFIG_AT = Date.parse('2026-10-15T23:44:14+08:00');

export function createNewsAdminRouter(options: {
  observe?:NewsAnalyticsObserver;
  repository: () => Repo | null;
  scheduler?: () => Pick<NewsScheduler, 'replaceSources' | 'refreshSource' | 'status' | 'activeSources'> | null;
  getActor?: (context: Parameters<typeof getRequestActor>[0]) => Actor | Promise<Actor>;
  verifySource?: (source: NewsSource) => Promise<SourceFetchResult>;
  originAllowed?: (origin?: string | null) => boolean;
  collectorAccounts?: () => Pick<WechatAccounts, 'list' | 'listForAdmin' | 'save' | 'openLogin' | 'closeLogin'> | null;
  archive?: () => Pick<NewsArchive, 'capture'> | null;
}) {
  const router = new Hono<RelayEnv>();
  const trackFailure = (action: string, handler: (c: Context<RelayEnv>) => Response | Promise<Response>) => async (c: Context<RelayEnv>) => {
    try {
      const response = await handler(c);
      if (response.status >= 400) observeNews(options.observe, c, action, response.status >= 500 ? 'error' : 'rejected');
      return response;
    } catch (error) {
      observeNews(options.observe, c, action, error instanceof HTTPException && error.status < 500 ? 'rejected' : 'error');
      throw error;
    }
  };
  const actor = async (c: Parameters<typeof getRequestActor>[0]) => {
    const current = await (options.getActor ?? getRequestActor)(c);
    if (current.role !== 'admin') throw new HTTPException(403, { message: '仅管理员可操作资讯配置' });
    return current;
  };
  const originAllowed = options.originAllowed ?? isAllowedOrigin;
  const verifySource = options.verifySource ?? ((source: NewsSource) => fetchSource({ ...source, enabled: true }, { signal: AbortSignal.timeout(isLocalRsshubUrl(source.url) ? 30_000 : 8_000) }));
  const readSource = async (c: Context<RelayEnv>) => {
    try { return { source: validateSourceConfig(await c.req.json()) }; }
    catch (error) { return { error: error instanceof Error ? error.message : '来源配置无效' }; }
  };
  const commitSource = (c: Context<RelayEnv>, repo: Repo, source: NewsSource, userId: string) => {
    repo.saveSource(source, userId);
    options.scheduler?.()?.replaceSources(repo.listSources());
    observeNews(options.observe, c, 'save_source');
    return c.json({ source });
  };
  const withAccountScope = (source: NewsSource, previous?: NewsSource): NewsSource =>
    source.kind === 'wechat_search' && !source.collectorAccountIds
      ? { ...source, collectorAccountIds: previous?.collectorAccountIds ?? [] }
      : source;
  router.use('*', async (c, next) => {
    const current = await actor(c);
    if (current.role !== 'admin') return c.json({ error: '仅管理员可操作资讯配置' }, 403);
    if (!['GET', 'HEAD'].includes(c.req.method) && !originAllowed(c.req.header('origin'))) return c.json({ error: '不允许的请求来源' }, 403);
    if (!options.repository()?.getStatus().available) return c.json({ error: '资讯存储暂不可用' }, 503);
    c.header('Cache-Control', 'private, no-store');
    await next();
  });

  router.get('/sources', async (c) => {
    const repo = options.repository()!;
    const accounts = await options.collectorAccounts?.()?.listForAdmin() ?? [];
    const { counts, latest } = repo.getSourceItemStats();
    const configTimes = repo.getSourceConfigTimes();
    const active = options.scheduler?.()?.activeSources();
    return c.json({ accounts, sources: repo.listSources().map((source) => ({
      ...source, state: repo.getSourceState(source.id), totalItemCount: counts[source.id] ?? 0,
      latestPublishedAt: latest[source.id] ?? null, activeRun: active?.get(source.id) ?? null,
      addedAt: configTimes[source.id]?.addedAt ?? LEGACY_SOURCE_CONFIG_AT,
      updatedAt: configTimes[source.id]?.updatedAt ?? LEGACY_SOURCE_CONFIG_AT,
    })) });
  });
  router.put('/collector-accounts/:id', trackFailure('save_account', async (c) => {
    const parsed = WechatAccountInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.id !== c.req.param('id')) return c.json({ error: '请填写有效的账号名称' }, 400);
    const current = await actor(c);
    const accounts = options.collectorAccounts?.();
    if (!accounts) return c.json({ error: '采集账号服务暂不可用' }, 503);
    try {
      const previous = accounts.list().find((entry) => entry.id === parsed.data.id);
      const account = accounts.save(parsed.data);
      const change = !previous ? 'created' : previous.enabled !== account.enabled ? account.enabled ? 'enabled' : 'disabled'
        : previous.name !== account.name ? 'renamed' : 'edited';
      options.repository()!.recordAudit(current.userId, 'collector-account.save', { id: account.id, name: account.name, enabled: account.enabled, change });
      observeNews(options.observe,c,'save_account');
      return c.json({ account });
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: error.message }, 409);
      throw error;
    }
  }));
  router.post('/collector-accounts/:id/login', trackFailure('open_account_login', async (c) => {
    const id = c.req.param('id');
    if (!id) return c.json({ error: '采集账号不存在' }, 404);
    const current = await actor(c);
    const accounts = options.collectorAccounts?.();
    if (!accounts) return c.json({ error: '采集账号服务暂不可用' }, 503);
    try {
      const account = await accounts.openLogin(id);
      options.repository()!.recordAudit(current.userId, 'collector-account.login', { id: account.id, name: account.name });
      observeNews(options.observe, c, 'open_account_login');
      return c.json({ opened: true });
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: error.message }, 409);
      throw error;
    }
  }));
  router.delete('/collector-accounts/:id/login', trackFailure('close_account_login', async (c) => {
    const id = c.req.param('id');
    if (!id) return c.json({ error: '采集账号不存在' }, 404);
    const current = await actor(c);
    const accounts = options.collectorAccounts?.();
    if (!accounts) return c.json({ error: '采集账号服务暂不可用' }, 503);
    try {
      const account = await accounts.closeLogin(id);
      if (account) options.repository()!.recordAudit(current.userId, 'collector-account.login-close', { id: account.id, name: account.name });
      observeNews(options.observe, c, 'close_account_login');
      return c.json({ closed: true });
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: error.message }, 409);
      throw error;
    }
  }));
  router.post('/sources/validate', trackFailure('verify_source', async (c) => {
    const { source, error } = await readSource(c);
    if (!source) return c.json({ error }, 400);
    const previous = source.kind === 'wechat_search' && !source.collectorAccountIds
      ? options.repository()!.listSources().find((entry) => entry.id === source.id)
      : undefined;
    const result = await verifySource(withAccountScope(source, previous));
    observeNews(options.observe,c,'verify_source',result.status==='ok'?'success':'error');
    return c.json({ valid: result.status === 'ok', status: result.status, sampleCount: result.candidates.length, sampleTitles: result.candidates.slice(0, 3).map((item) => item.title), error: result.error ?? null });
  }));
  const saveSource = async (c: Context<RelayEnv>, expectedId?: string) => {
    const { source, error } = await readSource(c);
    if (!source) return c.json({ error }, 400);
    if (source.id.startsWith('social-')) return c.json({ error: '社交平台来源标识由系统保留' }, 400);
    if (expectedId && expectedId !== source.id) return c.json({ error: '来源 ID 不可修改' }, 400);
    const repo = options.repository()!;
    const previous = repo.listSources().find((entry) => entry.id === source.id);
    const platform = keywordPlatform(source.kind);
    if (source.kind === 'wechat_search' && (!expectedId || previous?.kind !== 'wechat_search')) {
      return c.json({ error: '微信公众号是内置来源，请在来源列表中点「关键词与账号」修改。' }, 409);
    }
    if (previous?.kind === 'wechat_search' && source.kind !== 'wechat_search') {
      return c.json({ error: '微信公众号来源的类型固定，可修改关键词和采集账号。' }, 409);
    }
    if (platform && platform !== 'wechat' && (!expectedId || previous?.kind !== source.kind)) {
      return c.json({ error: '请在内置来源中编辑该平台的关键词和采集账号。' }, 409);
    }
    if (previous && keywordPlatform(previous.kind) && previous.kind !== source.kind) {
      return c.json({ error: '内置关键词来源的平台不可修改。' }, 409);
    }
    if (!expectedId && previous) return c.json({ error: '来源 ID 已存在，请编辑该来源' }, 409);
    const knownAccounts = options.collectorAccounts?.()?.list() ?? [];
    if (source.collectorAccountIds?.some((id) => !knownAccounts.some((entry) => entry.id === id && (entry.platform ?? 'wechat') === platform))) {
      return c.json({ error: '选择的采集账号不存在或与平台不匹配' }, 400);
    }
    if (platform && platform !== 'wechat' && source.enabled && !source.collectorAccountIds?.length) {
      return c.json({ error: '请为已启用的来源保留至少一个同平台采集账号' }, 400);
    }
    if (!platform && source.enabled && (!previous?.enabled || previous.url !== source.url || previous.kind !== source.kind
      || previous.allowedHosts.join() !== source.allowedHosts.join())) {
      const result = await verifySource(source);
      if (result.status !== 'ok') return c.json({ error: result.error ?? `来源验证失败：${result.status}` }, 422);
    }
    return commitSource(c, repo, withAccountScope(source, previous), (await actor(c)).userId);
  };
  router.post('/sources', trackFailure('save_source', (c) => saveSource(c)));
  router.put('/sources/:id', trackFailure('save_source', (c) => saveSource(c, c.req.param('id'))));
  router.patch('/sources/:id/enabled', trackFailure('save_source', async (c) => {
    const parsed = sourceEnabledSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '请选择启用或停用' }, 400);
    const current = await actor(c);
    const repo = options.repository()!;
    const existing = repo.listSources().find((entry) => entry.id === c.req.param('id'));
    if (!existing) return c.json({ error: '来源不存在' }, 404);
    if (existing.enabled === parsed.data.enabled) {
      observeNews(options.observe,c,'save_source');
      return c.json({ source: existing });
    }
    const platform = keywordPlatform(existing.kind);
    if (parsed.data.enabled && platform && platform !== 'wechat'
      && !options.collectorAccounts?.()?.list().some((account) => account.enabled && account.platform === platform && existing.collectorAccountIds?.includes(account.id))) {
      return c.json({ error: '请先在「关键词与账号」绑定一个已启用的同平台采集账号' }, 400);
    }
    return commitSource(c, repo, { ...existing, enabled: parsed.data.enabled }, current.userId);
  }));
  router.post('/sources/:id/refresh', async (c) => {
    const current = await actor(c);
    const result = options.scheduler?.()?.refreshSource(c.req.param('id'), { id: current.userId, role: current.role },c.req.header('x-relay-analytics-operation')) ?? { accepted: false, reason: 'scheduler_unavailable', error: undefined };
    const repository = options.repository()!;
    const source = repository.listSources().find((entry) => entry.id === c.req.param('id'));
    if (!result.accepted) {
      const detail = result.error ?? refreshErrors[result.reason ?? ''] ?? '暂时无法采集';
      observeNews(options.observe,c,'refresh_source',result.reason === 'scheduler_unavailable' ? 'error' : 'rejected');
      if (source) repository.recordAudit(current.userId, 'source.refresh', { id: source.id, name: source.name, outcome: 'rejected', detail });
      return c.json({ ...result, error: detail }, 409);
    }
    repository.recordAudit(current.userId, 'source.refresh', { id: c.req.param('id'), name: source?.name, outcome: 'accepted' });
    return c.json(result, 202);
  });

  router.post('/social-items', trackFailure('add_item', async (c) => {
    const parsed = socialItemSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '原帖信息不完整' }, 400);
    const input = parsed.data;
    const checkedAt = Date.now();
    if (!validSocialUrl(input.platform, input.url)) return c.json({ error: '请填写对应平台的公开 HTTPS 原帖链接' }, 400);
    if (input.publishedAt < checkedAt - 30 * 86_400_000 || input.publishedAt > checkedAt + 86_400_000) return c.json({ error: '原帖时间需在最近 30 天内' }, 400);
    const repo = options.repository()!;
    const id = `social-${input.platform}`;
    const inputSource = { id, name: SOCIAL_PLATFORMS[input.platform].name, kind: 'rss_atom' as const, url: input.url,
      allowedHosts: [new URL(input.url).hostname], enabled: false, intervalMinutes: 1440, categoryId: 'industry' };
    const item = normalizeCandidate({
      sourceId: id, rawUrl: input.url, baseUrl: input.url, title: input.title,
      description: input.description ?? null, rawPublishedAt: input.publishedAt,
      originalPublisher: input.author,
    }, inputSource, checkedAt);
    const alreadyAdded = () => repo.hasItemId(item.id, checkedAt - 30 * 86_400_000, checkedAt + 86_400_000);
    const duplicateResponse = () => {
      observeNews(options.observe,c,'add_item','rejected');
      return c.json({ itemId: item.id, inserted: false });
    };
    if (alreadyAdded()) return duplicateResponse();
    const storage = repo.getStatistics();
    if (storage.freeBytes != null && storage.freeBytes < Math.max(256 * 1024 ** 2, storage.bytes * 2)) return c.json({ error: '资讯磁盘空间不足' }, 507);
    const page = await repo.list({ from: checkedAt - NEWS_EVENT_WINDOW_MS, to: checkedAt + 86_400_000, limit: 50 });
    const archive = options.archive?.();
    const snapshots = archive && !matchesGlobalBlock(item, repo.getGlobalPolicy())
      ? [await archive.capture(item, undefined, true, AbortSignal.timeout(8_000)).catch(() => snapshotFromItem(item))]
      : [];
    if (snapshots[0]?.body) Object.assign(item, classifyNews(item, inputSource, snapshots[0].body));
    item.eventId = chooseEventId(item, page.items.flatMap((event) => event.sources));
    const current = await actor(c);
    if (alreadyAdded()) return duplicateResponse();
    const result = await repo.upsertBatch({ sourceId: id, fetchedAt: checkedAt, nextFetchAt: checkedAt + 86_400_000, items: [item],
      ...(snapshots.length ? { snapshots } : {}) });
    if (result.inserted) repo.recordAudit(current.userId, 'social-item.add', { id: item.id, platform: input.platform, title: item.title });
    observeNews(options.observe,c,'add_item',result.inserted ? 'success' : 'rejected');
    return c.json({ itemId: item.id, inserted: result.inserted > 0 }, result.inserted ? 201 : 200);
  }));

  router.get('/policy', (c) => c.json({ policy: options.repository()!.getGlobalPolicy() }));
  router.post('/policy/preview', trackFailure('preview_policy', async (c) => {
    const parsed = GlobalNewsPolicySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '规则无效' }, 400);
    const repo = options.repository()!;
    const now = Date.now();
    const matches: Array<{ id: string; title: string; reason: string }> = [];
    let cursor: string | undefined;
    let hasMore = false;
    for (let index = 0; index < 10 && matches.length < 100; index++) {
      const page = await repo.list({ from: now - 7 * 86_400_000, to: now, limit: 50, cursor });
      for (const event of page.items) {
        const reasons = event.sources.map((source) => matchesGlobalBlock(source, parsed.data));
        const reason = reasons.every(Boolean) ? reasons[0] : null;
        if (reason) matches.push({ id: event.id, title: event.title, reason });
        if (matches.length >= 100) break;
      }
      hasMore = Boolean(page.nextCursor);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    observeNews(options.observe,c,'preview_policy');
    return c.json({ matches, capped: matches.length >= 100 || hasMore });
  }));
  router.put('/policy', trackFailure('save_policy', async (c) => {
    const parsed = GlobalNewsPolicySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '规则无效' }, 400);
    options.repository()!.saveGlobalPolicy(parsed.data, (await actor(c)).userId);
    observeNews(options.observe,c,'save_policy');
    return c.json({ policy: parsed.data });
  }));

  router.put('/items/:id', trackFailure('correct_item', async (c) => {
    const id = c.req.param('id');
    const parsed = correctionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || !id || !/^[a-f0-9]{32}$/.test(id)) return c.json({ error: '纠错内容无效' }, 400);
    options.repository()!.saveCorrection(id, parsed.data, (await actor(c)).userId);
    observeNews(options.observe,c,'correct_item');
    return c.json({ correction: parsed.data });
  }));
  router.post('/items/event', trackFailure('correct_item', async (c) => {
    const parsed = eventCorrection.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.item.id === parsed.data.target?.id) return c.json({ error: '请选择不同的资讯' }, 400);
    const current = await actor(c);
    const repo = options.repository()!;
    const { item: selected, target: destination } = parsed.data;
    const item = repo.getOriginalItem(selected.id, selected.publishedAt);
    const target = destination ? repo.getOriginalItem(destination.id, destination.publishedAt) : null;
    if (!item || (destination && !target)) return c.json({ error: '找不到该条资讯' }, 404);
    repo.saveEditorialEvent(item, target, current.userId);
    observeNews(options.observe, c, 'correct_item');
    return c.json({ ok: true });
  }));
  router.patch('/items/:id/review', trackFailure('review_item', async (c) => {
    const id = c.req.param('id');
    const parsed = itemReviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || !id || !/^[a-f0-9]{32}$/.test(id)) return c.json({ error: '维护状态无效' }, 400);
    const { reviewed, publishedAt } = parsed.data;
    const current = await actor(c);
    if (!options.repository()!.setItemReviewed(id, publishedAt, reviewed, current.userId)) return c.json({ error: '找不到该条资讯' }, 404);
    observeNews(options.observe, c, 'review_item');
    return c.json({ reviewed });
  }));
  router.get('/items', async (c) => {
    const repo = options.repository()!;
    const now = Date.now();
    if (c.req.query('view') === 'maintenance') {
      const parsed = maintenanceQuery.safeParse(c.req.query());
      if (!parsed.success) return c.json({ error: '资讯维护筛选条件无效' }, 400);
      const { days, ...query } = parsed.data;
      const sources = [...repo.listSources().map(({ id, name }) => ({ id, name })), ...socialSourceNames().map(([id, name]) => ({ id, name }))];
      const sourceLabels = new Map(sources.map(({ id, name }) => [id, name]));
      try {
        const page = repo.listMaintenanceItems({ ...query,
          from: days === 'all' ? undefined : now - Number(days) * 86_400_000,
          to: days === 'all' ? Number.MAX_SAFE_INTEGER : now, limit: 20,
        });
        return c.json({
          sources, nextCursor: page.nextCursor,
          items: page.items.map((item) => ({
            id: item.id, title: item.title, url: item.url, sourceId: item.sourceId, sourceName: sourceLabels.get(item.sourceId) ?? '历史来源',
            categoryId: item.categoryId, topicIds: item.topicIds, entityIds: item.entityIds, eventTypeId: item.eventTypeId,
            relatedEntityIds: item.relatedEntityIds, publishedAt: item.publishedAt, firstFetchedAt: item.firstFetchedAt,
            timeIsFallback: item.timeIsFallback ?? false, ...repo.getItemMaintenance(item.id),
          })),
        });
      } catch (error) {
        if (error instanceof RangeError) return c.json({ error: error.message }, 400);
        throw error;
      }
    }
    const page = await repo.list({ from: now - 7 * 86_400_000, to: now, limit: 50 });
    return c.json({ items: page.items.map((event) => ({ id: event.id, title: event.title, sourceId: event.sourceId, categoryId: event.categoryId, correction: repo.getCorrection(event.id) })), corrections: repo.listCorrections() });
  });
  router.get('/categories', (c) => c.json({ categories: options.repository()!.listCategories() }));
  router.put('/categories/:id', trackFailure('save_category', async (c) => {
    const id = c.req.param('id');
    const parsed = z.object({ label: z.string().trim().min(1).max(80) }).strict().safeParse(await c.req.json().catch(() => null));
    if (!id || !/^[a-z0-9_]{2,64}$/.test(id) || !parsed.success) return c.json({ error: '分类无效' }, 400);
    options.repository()!.saveCategory(id, parsed.data.label, (await actor(c)).userId);
    observeNews(options.observe,c,'save_category');
    return c.json({ id, label: parsed.data.label });
  }));
  router.get('/stats', (c) => {
    const repo = options.repository()!;
    return c.json({ status: repo.getStatus(), storage: repo.getStatistics(), scheduler: options.scheduler?.()?.status() ?? null, sources: repo.listSources().map((source) => ({ id: source.id, ...repo.getSourceState(source.id) })), audit: repo.listAudit(20) });
  });
  return router;
}
