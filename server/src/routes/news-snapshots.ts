import { Hono, type Context } from 'hono';
import { isAllowedOrigin } from '../security.js';
import { matchesGlobalBlock } from '../news/policy/global-policy.js';
import { archiveAssetHeader, snapshotFromItem } from '../news/snapshot/archive.js';
import type { NewsSnapshotDto } from '../contracts/news.js';
import type { NewsRepository } from '../news/storage/news-repository.js';
import type { NewsSnapshot } from '../news/snapshot/types.js';

type Repository = Pick<NewsRepository, 'getStatus' | 'getSnapshot' | 'getOriginalItem' | 'getCorrection' | 'getGlobalPolicy'>;

export function createNewsSnapshotsRouter(repository: () => Repository | null, authorize: (request: Request) => Promise<unknown>) {
  const router = new Hono();
  router.use('/snapshots/*', async (c, next) => {
    if (!isAllowedOrigin(c.req.header('origin'))) return c.json({ error: '不允许的请求来源' }, 403);
    await authorize(c.req.raw);
    c.header('Cache-Control', 'private, no-store');
    await next();
  });
  const visibleSnapshot = (id: string, publishedAt?: string): NewsSnapshot | null => {
    if (!/^[a-f0-9]{32}$/.test(id)) return null;
    const repo = repository();
    if (!repo?.getStatus().available || repo.getCorrection(id)?.hidden) return null;
    let snapshot = repo.getSnapshot(id);
    if (!snapshot && publishedAt && /^\d{1,14}$/.test(publishedAt)) {
      const item = repo.getOriginalItem(id, Number(publishedAt));
      if (item) snapshot = snapshotFromItem(item);
    }
    return snapshot && !matchesGlobalBlock(snapshot, repo.getGlobalPolicy()) ? snapshot : null;
  };
  const missing = (c: Context) => c.json({ error: '该资讯快照暂不可用' }, 404);
  router.get('/snapshots/:id', (c) => {
    const snapshot = visibleSnapshot(c.req.param('id'), c.req.query('at'));
    if (!snapshot) return missing(c);
    const { id, title, url, capturedAt, body, partial, assets } = snapshot;
    const media = assets.map(({ kind }, index) => ({ kind, index }));
    const blocks = snapshot.blocks?.flatMap<NonNullable<NewsSnapshotDto['blocks']>[number]>((block) => {
      if (block.kind !== 'media') return [block];
      const index = assets.findIndex(({ key }) => key === block.key);
      return index < 0 ? [] : [{ kind: 'media', index }];
    });
    const videoUnavailable = Boolean((snapshot.videoExpected || snapshot.issues?.includes('video_not_found'))
      && !media.some(({ kind }) => kind === 'video'));
    return c.json({ id, title, url, capturedAt, body, partial, media,
      ...(blocks?.length ? { blocks } : {}), ...(videoUnavailable ? { videoUnavailable } : {}) } satisfies NewsSnapshotDto);
  });
  router.get('/snapshots/:id/media/:index', (c) => {
    const snapshot = visibleSnapshot(c.req.param('id'));
    const index = c.req.param('index');
    const asset = /^\d{1,2}$/.test(index) ? snapshot?.assets[Number(index)] : undefined;
    if (!asset) return missing(c);
    c.header(archiveAssetHeader, `${asset.key} ${asset.contentType} ${asset.size}`);
    return c.body(null, 200);
  });
  return router;
}
