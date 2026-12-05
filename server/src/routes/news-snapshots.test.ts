import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import test from 'node:test';
import { DEFAULT_GLOBAL_NEWS_POLICY } from '../news/policy/global-policy.js';
import { archiveAssetHeader } from '../news/snapshot/archive.js';
import { NewsSnapshotDtoSchema } from '../contracts/news.js';
import type { NewsSnapshot } from '../news/snapshot/types.js';
import { createNewsSnapshotsRouter } from './news-snapshots.js';

test('仅已登录用户可读取未隐藏快照，资产存储指针不会进入快照 JSON', async () => {
  const id = 'a'.repeat(32);
  const key = 'b'.repeat(64);
  let hidden = false;
  const snapshot: NewsSnapshot = { id, title: '文章', url: 'https://example.org/post', description: '摘要', body: '正文',
    capturedAt: 100, partial: false, assets: [{ key, kind: 'video', contentType: 'video/mp4', size: 40 }] };
  const repo = {
    getStatus: () => ({ available: true }), getSnapshot: () => snapshot,
    getOriginalItem: () => null, getGlobalPolicy: () => DEFAULT_GLOBAL_NEWS_POLICY,
    getCorrection: () => hidden ? { hidden: true } : null,
  };
  const app = new Hono().route('/api/news', createNewsSnapshotsRouter(() => repo as never, async (request) => {
    if (request.headers.get('x-test-role') !== 'member') throw new HTTPException(403);
  }));
  const path = `/api/news/snapshots/${id}`;
  assert.equal((await app.request(path)).status, 403);
  const headers = { 'x-test-role': 'member' };
  const response = await app.request(path, { headers });
  const { assets, description, ...saved } = snapshot;
  assert.deepEqual(await response.json(), { ...saved, media: [{ index: 0, kind: 'video' }] });
  assert.equal((await app.request(`${path}/media/0`, { headers })).headers.get(archiveAssetHeader), `${key} video/mp4 40`);
  snapshot.assets[0] = { key, kind: 'image', contentType: 'image/png', size: 40 };
  snapshot.blocks = [{ kind: 'heading', text: '小标题' }, { kind: 'media', key }, { kind: 'media', key: 'missing' },
    { kind: 'paragraph', text: '正文' }];
  snapshot.issues = ['video_not_found'];
  const structured = NewsSnapshotDtoSchema.parse(await (await app.request(path, { headers })).json());
  assert.deepEqual(structured.blocks, [{ kind: 'heading', text: '小标题' }, { kind: 'media', index: 0 },
    { kind: 'paragraph', text: '正文' }]);
  assert.equal(structured.videoUnavailable, true);
  hidden = true;
  assert.equal((await app.request(path, { headers })).status, 404);
  assert.equal((await app.request(`${path}/media/0`, { headers })).status, 404);
});
