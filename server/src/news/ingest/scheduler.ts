import { performance } from 'node:perf_hooks';
import {randomUUID} from 'node:crypto';
import type { NewsItemInput } from '../types.js';
import type { NewsRepository } from '../storage/news-repository.js';
import { newsMaintenanceCursor } from '../storage/news-repository-core.js';
import { fetchSource as defaultFetchSource, GITHUB_RATE_LIMIT_ERROR } from '../sources/fetch-source.js';
import { isLocalRsshubUrl } from '../sources/rsshub-local.js';
import { isBrowserSearchKind } from '../sources/browser-search-url.js';
import { keywordPlatform } from '../sources/keyword-platforms.js';
import type { NewsSource, SourceFetchResult } from '../sources/source-types.js';
import { normalizeCandidate, isLikelyAi } from './normalizer.js';
import { chooseEventId, NEWS_EVENT_WINDOW_MS } from './event-cluster.js';
import { classifyNews } from './classify-news.js';
import { inspectCapacity } from './capacity.js';
import { enrichSnapshot, type NewsArchive } from '../snapshot/archive.js';
import { snapshotNeedsLayout, snapshotRetryIsDue, type SnapshotDraft } from '../snapshot/types.js';
import { matchesGlobalBlock } from '../policy/global-policy.js';

export interface NewsSchedulerOptions {
  repository: NewsRepository;
  sources: NewsSource[];
  dataDir?: string;
  fetchSource?: (source: NewsSource, options: { signal: AbortSignal; etag?: string; lastModified?: string }) => Promise<SourceFetchResult>;
  temporaryBlock?: (source: NewsSource) => string | undefined;
  clock?: () => number;
  limits?: { maxConcurrent?: number };
  canWrite?: (items: NewsItemInput[]) => boolean;
  archive?: Pick<NewsArchive, 'capture'>;
  observeManualRefresh?:(fact:{userId:string;factId:string;operationId:string;result:'success'|'error'})=>void;
}

export interface NewsSchedulerStatus {
  active: number;
  sources: Array<{ sourceId: string; nextFetchAt: number; lastError: string | null; failureCount: number }>;
}

type NewsRun = { trigger: 'automatic' | 'manual'; startedAt: number };
type ActiveNewsRun = NewsRun & { task: Promise<boolean>; controller: AbortController };

export class NewsScheduler {
  private readonly options: NewsSchedulerOptions;
  private sources: NewsSource[];
  private readonly clock: () => number;
  private readonly active = new Map<string, ActiveNewsRun>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private duePromise: Promise<void> | null = null;
  private ingestTail: Promise<void> = Promise.resolve();
  private githubRetryAt: number | undefined;
  private readonly backfillCursors = new Map<string, string>();

  constructor(options: NewsSchedulerOptions) {
    this.options = options;
    this.sources = options.sources.filter((source) => source.enabled);
    this.clock = options.clock ?? Date.now;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const now = this.clock();
    this.scheduleNewSources(now);
    this.timer = setInterval(() => { void this.runDue(); }, 60_000);
    this.timer.unref?.();
  }

  replaceSources(sources: NewsSource[]): void {
    const next = sources.filter((source) => source.enabled);
    const enabled = new Map(next.map((source) => [source.id, source]));
    for (const [id, run] of this.active) {
      const current = enabled.get(id);
      const previous = this.sources.find((source) => source.id === id);
      if (!current || (current.manualOnly && run.trigger === 'automatic')
        || current.url !== previous?.url || current.kind !== previous.kind
        || JSON.stringify(current.keywords) !== JSON.stringify(previous.keywords)
        || JSON.stringify(current.collectorAccountIds) !== JSON.stringify(previous.collectorAccountIds)
        || current.allowedHosts.join() !== previous.allowedHosts.join()) run.controller.abort();
    }
    this.sources = next;
    for (const id of this.backfillCursors.keys()) if (!enabled.has(id)) this.backfillCursors.delete(id);
    if (this.started) this.scheduleNewSources(this.clock());
  }

  private scheduleNewSources(now: number): void {
    let offset = 0;
    for (const source of this.sources) {
      if (source.manualOnly || this.options.repository.getSourceState(source.id)) continue;
      this.options.repository.scheduleSource(source.id, now + (++offset) * 60_000);
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const run of this.active.values()) run.controller.abort();
    await Promise.allSettled([...(this.duePromise ? [this.duePromise] : []), ...[...this.active.values()].map((run) => run.task)]);
  }

  activeSources(): Map<string, NewsRun> {
    return new Map([...this.active].map(([id, { trigger, startedAt }]) => [id, { trigger, startedAt }]));
  }

  githubCooldown(source: NewsSource): number | undefined {
    if (source.kind !== 'github_releases') return undefined;
    const at = this.githubRetryAt ??= this.options.repository.getGithubRetryAt();
    return this.clock() < at ? at : undefined;
  }

  observeGithubLimit(source: NewsSource, result: SourceFetchResult): void {
    if (source.kind !== 'github_releases' || result.status !== 'rate_limited') return;
    const next = this.clock() + (result.retryAfterMs ?? 60_000);
    if (next <= (this.githubCooldown(source) ?? 0)) return;
    this.options.repository.saveGithubRetryAt(next);
    this.githubRetryAt = next;
  }

  status(): NewsSchedulerStatus {
    return {
      active: this.active.size,
      sources: this.sources.map((source) => {
        const state = this.options.repository.getSourceState(source.id);
        return { sourceId: source.id, nextFetchAt: source.manualOnly ? 0 : state?.nextFetchAt ?? 0, lastError: state?.lastError ?? null, failureCount: state?.failureCount ?? 0 };
      }),
    };
  }

  runDue(): Promise<void> {
    if (this.duePromise) return this.duePromise;
    const task = this.collectDue();
    this.duePromise = task.finally(() => { this.duePromise = null; });
    return this.duePromise;
  }

  private async collectDue(): Promise<void> {
    if (!this.started) return;
    const now = this.clock();
    const due = this.sources.filter((source) => {
      const state = this.options.repository.getSourceState(source.id);
      return !source.manualOnly && !this.active.has(source.id) && (state?.nextFetchAt ?? Infinity) <= now;
    }).sort((a, b) => (this.options.repository.getSourceState(a.id)?.nextFetchAt ?? 0) - (this.options.repository.getSourceState(b.id)?.nextFetchAt ?? 0));
    const maxConcurrent = Math.min(2, Math.max(1, this.options.limits?.maxConcurrent ?? 2));
    for (let offset = 0; this.started && offset < due.length;) {
      const available = maxConcurrent - this.active.size;
      if (available <= 0) break;
      const dueIds = due.slice(offset, offset + available).map((source) => source.id);
      offset += available;
      const current = dueIds.map((id) => this.sources.find((source) => source.id === id))
        .filter((source): source is NewsSource => Boolean(source && !source.manualOnly && !this.active.has(source.id)));
      await Promise.allSettled(current.map((source) => this.runSource(source, 'automatic')));
    }
  }

  refreshSource(sourceId: string, actor: { id: string; role: string },correlation?:string): { accepted: boolean; reason?: string; error?: string } {
    if (actor.role !== 'admin') return { accepted: false, reason: 'forbidden' };
    const source = this.sources.find((entry) => entry.id === sourceId);
    if (!source) return { accepted: false, reason: 'source_disabled_or_missing' };
    if (this.active.has(sourceId)) return { accepted: false, reason: 'running' };
    if (this.githubCooldown(source)) return { accepted: false, reason: 'rate_limited', error: GITHUB_RATE_LIMIT_ERROR };
    const blocked = this.options.temporaryBlock?.(source);
    if (blocked) return { accepted: false, reason: 'collector_busy', error: blocked };
    if (this.active.size >= Math.min(2, Math.max(1, this.options.limits?.maxConcurrent ?? 2))) return { accepted: false, reason: 'capacity' };
    const state = this.options.repository.getSourceState(sourceId);
    if (state?.lastCheckedAt && this.clock() - state.lastCheckedAt < 120_000) return { accepted: false, reason: 'cooldown' };
    const factId=randomUUID(),operationId=correlation&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(correlation)?correlation:factId;
    const observe=(result:'success'|'error')=>{try{this.options.observeManualRefresh?.({userId:actor.id,factId,operationId,result});}catch{/* No business dependency on analytics. */}};
    void this.runSource(source, 'manual').then((completed)=>observe(!completed||this.options.repository.getSourceState(source.id)?.failureCount?'error':'success')).catch((error: unknown) => {
      observe('error');
      console.warn('[News] 手动采集失败:', error instanceof Error ? error.message : String(error));
    });
    return { accepted: true };
  }

  private runSource(source: NewsSource, trigger: NewsRun['trigger']): Promise<boolean> {
    const existing = this.active.get(source.id);
    if (existing) return existing.task;
    const controller = new AbortController();
    const startedAt = this.clock();
    const task = this.collectSource(source, controller.signal, startedAt, trigger).then((result) => result !== false && !controller.signal.aborted)
      .finally(() => { this.active.delete(source.id); });
    this.active.set(source.id, { task, controller, trigger, startedAt });
    return task;
  }

  private async collectSource(source: NewsSource, signal: AbortSignal, checkedAt: number, trigger: NewsRun['trigger']): Promise<void | false> {
    const githubCooldown = this.githubCooldown(source);
    if (githubCooldown) {
      if (!source.manualOnly) this.options.repository.scheduleSource(source.id, githubCooldown);
      return false;
    }
    const startedAt = performance.now();
    const state = this.options.repository.getSourceState(source.id);
    const intervalMs = Math.max(15, source.intervalMinutes) * 60_000;
    const fetcher = this.options.fetchSource ?? defaultFetchSource;
    const result = await fetcher(source, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(isBrowserSearchKind(source.kind)
        ? 80_000 : source.kind === 'wechat_search' || isLocalRsshubUrl(source.url) ? 30_000 : 8_000)]),
      etag: trigger === 'manual' && this.options.archive ? undefined : state?.etag ?? undefined,
      lastModified: trigger === 'manual' && this.options.archive ? undefined : state?.lastModified ?? undefined,
    }).catch((error: unknown): SourceFetchResult => ({ status: 'failed', candidates: [], etag: null, lastModified: null, error: error instanceof Error ? error.message : String(error) }));
    if (signal.aborted) return;
    if (result.status === 'deferred') {
      if (!source.manualOnly) this.options.repository.scheduleSource(source.id, checkedAt + 60_000);
      return false;
    }
    const durationMs = Math.round(performance.now() - startedAt);
    const failed = result.status === 'rate_limited' || result.status === 'failed';
    let nextFetchAt = checkedAt + intervalMs;
    if (failed) {
      const backoff = Math.min(intervalMs * 2 ** Math.min(state?.failureCount ?? 0, 5), 6 * 60 * 60_000);
      nextFetchAt = checkedAt + Math.max(backoff, result.retryAfterMs ?? 0);
      if (source.kind === 'github_releases' && result.status === 'rate_limited') {
        this.observeGithubLimit(source, result);
        nextFetchAt = Math.max(nextFetchAt, this.githubCooldown(source) ?? 0);
      }
      if (!result.candidates.length) {
        this.options.repository.recordSourceAttempt({ sourceId: source.id, checkedAt, nextFetchAt, failed: true, error: result.error ?? result.status, durationMs, fetchedCount: 0 });
        return;
      }
    }
    if (result.status === 'not_modified') {
      this.options.repository.recordSourceAttempt({ sourceId: source.id, checkedAt, nextFetchAt: checkedAt + intervalMs, failed: false, durationMs, fetchedCount: 0, insertedCount: 0, etag: result.etag, lastModified: result.lastModified });
      if (this.options.archive && !keywordPlatform(source.kind)) {
        await this.serializeIngest(() => this.backfillSnapshots(source, checkedAt, signal, new Set()));
      }
      return;
    }
    await this.serializeIngest(async () => {
      if (signal.aborted) return;
      const recent: NewsItemInput[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
        const page = await this.options.repository.list({ from: checkedAt - NEWS_EVENT_WINDOW_MS, to: checkedAt + 86_400_000, limit: 50, cursor });
        recent.push(...page.items.flatMap((event) => event.sources));
        if (signal.aborted) return;
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const normalized: NewsItemInput[] = [];
      const drafts = new Map<string, SnapshotDraft>();
      const seen = new Set<string>();
      for (const candidate of result.candidates.slice(0, 100)) {
        if (!isLikelyAi(candidate, source)) continue;
        try {
          const item = normalizeCandidate(candidate, source, checkedAt);
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          normalized.push(item);
          if (candidate.snapshot) drafts.set(item.id, candidate.snapshot);
        } catch { /* 单条无效链接或标题不影响其他条目 */ }
      }
      const canWrite = this.options.canWrite ?? ((items: NewsItemInput[]) => inspectCapacity(this.options.dataDir ?? '', items).allowed);
      if (!canWrite(normalized)) {
        this.options.repository.recordSourceAttempt({ sourceId: source.id, checkedAt, nextFetchAt: checkedAt + intervalMs, failed: true, error: '磁盘剩余空间不足，已暂停新增采集', durationMs, fetchedCount: 0 });
        return;
      }
      const snapshots = [];
      const snapshotAttempts = new Set<string>();
      const archive = this.options.archive;
      if (archive) {
        const policy = this.options.repository.getGlobalPolicy();
        const upgradeLayout = !keywordPlatform(source.kind) && source.kind !== 'github_releases';
        const captureSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
        const candidates = normalized.filter((item) => !matchesGlobalBlock(item, policy) && !this.options.repository.getCorrection(item.id)?.hidden)
          .map((item) => ({ item, saved: this.options.repository.getSnapshot(item.id) }))
          .sort((left, right) => (left.saved?.attemptedAt ?? 0) - (right.saved?.attemptedAt ?? 0));
        let enrichRemaining = 8;
        for (const { item, saved } of candidates) {
          if (signal.aborted) return;
          const enrich = enrichRemaining > 0 && !captureSignal.aborted;
          const draft = drafts.get(item.id);
          const missingLayout = saved && upgradeLayout && snapshotNeedsLayout(saved);
          if (saved && (!enrich || (!snapshotRetryIsDue(saved, checkedAt, draft, upgradeLayout)
            && !(trigger === 'manual' && (saved.partial || missingLayout))))) continue;
          if (enrich) enrichRemaining--;
          const snapshot = await archive.capture(item, missingLayout && !draft?.blocks?.length ? undefined : draft, enrich, captureSignal);
          if (enrich) snapshotAttempts.add(item.id);
          const captured = enrichSnapshot(saved, snapshot);
          snapshots.push(captured);
          if (captured.body) Object.assign(item, classifyNews(item, source, captured.body));
        }
      }
      if (signal.aborted) return;
      for (const item of normalized) {
        item.eventId = chooseEventId(item, recent);
        recent.push(item);
      }
      const totalDurationMs = Math.round(performance.now() - startedAt);
      const { inserted } = await this.options.repository.upsertBatch({
        sourceId: source.id, fetchedAt: checkedAt, nextFetchAt, items: normalized,
        ...(snapshots.length ? { snapshots } : {}),
        enrichExisting: source.kind === 'xiaohongshu_search' || undefined,
        etag: result.etag ?? undefined, lastModified: result.lastModified ?? undefined,
        interruption: failed ? { error: result.error ?? result.status, durationMs: totalDurationMs } : undefined,
      });
      if (!failed) this.options.repository.recordSourceAttempt({ sourceId: source.id, checkedAt, nextFetchAt, failed: false, durationMs: totalDurationMs, fetchedCount: normalized.length, insertedCount: inserted, etag: result.etag, lastModified: result.lastModified });
      if (!failed) await this.backfillSnapshots(source, checkedAt, signal, snapshotAttempts);
    });
  }

  private async backfillSnapshots(source: NewsSource, checkedAt: number, signal: AbortSignal, seen: Set<string>): Promise<void> {
    const { archive, repository } = this.options;
    if (!archive || signal.aborted || keywordPlatform(source.kind)) return;
    const canWrite = this.options.canWrite ?? ((items: NewsItemInput[]) => inspectCapacity(this.options.dataDir ?? '', items).allowed);
    if (!canWrite([])) return;
    const policy = repository.getGlobalPolicy();
    const page = repository.listMaintenanceItems({
      from: checkedAt - 7 * 86_400_000, to: checkedAt, source: source.id,
      date: 'ingested', direction: 'newest', status: 'all', limit: 50, cursor: this.backfillCursors.get(source.id),
    });
    const captureSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const captures = [];
    let pageFinished = true;
    let lastInspected: NewsItemInput | undefined;
    for (const item of page.items) {
      if (captureSignal.aborted || captures.length >= 2) {
        pageFinished = false;
        break;
      }
      lastInspected = item;
      if (seen.has(item.id) || !item.url.startsWith('https://') || repository.getCorrection(item.id)?.hidden || matchesGlobalBlock(item, policy)) continue;
      seen.add(item.id);
      const saved = repository.getSnapshot(item.id);
      if (saved && !snapshotRetryIsDue(saved, checkedAt, undefined, source.kind !== 'github_releases')) continue;
      const snapshot = await archive.capture(item, undefined, true, captureSignal);
      captures.push({ item, snapshot: enrichSnapshot(saved, snapshot) });
    }
    if (signal.aborted) return;
    await repository.saveSnapshotBackfill(source.id, checkedAt, captures);
    if (pageFinished) {
      if (page.nextCursor) this.backfillCursors.set(source.id, page.nextCursor);
      else this.backfillCursors.delete(source.id);
    } else if (lastInspected) {
      this.backfillCursors.set(source.id, newsMaintenanceCursor(lastInspected, 'ingested'));
    }
  }

  private async serializeIngest(work: () => Promise<void>): Promise<void> {
    const previous = this.ingestTail;
    let release!: () => void;
    this.ingestTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { await work(); }
    finally { release(); }
  }
}

export function createNewsScheduler(options: NewsSchedulerOptions): NewsScheduler {
  return new NewsScheduler(options);
}
