import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enrichSnapshot, NewsArchive, serveArchivedAsset } from './archive.js';
import { decodeSnapshotPage, pageSnapshot } from './source-content.js';
import type { NewsItemInput } from '../types.js';
import { snapshotRetryIsDue, type NewsSnapshot, type SnapshotAsset } from './types.js';

test('识别原文网页的编码，避免将乱码保存为完整正文', () => {
  const bytes = Buffer.concat([Buffer.from('<meta charset="gbk"><article>'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('</article>')]);
  assert.equal(pageSnapshot(decodeSnapshotPage(bytes, 'text/html'), 'https://example.org/article')?.body, '中文');
  assert.throws(() => decodeSnapshotPage(Buffer.from([0xff]), 'text/html; charset=utf-8'), TypeError);
});

test('有限制的快照避免反复请求，出现新内容或临时故障可重新尝试', () => {
  const snapshot: NewsSnapshot = { id: 'note', title: '原文', url: 'https://example.org/post', description: null,
    capturedAt: 1, attemptedAt: 1, body: '摘要', partial: true, assets: [], issues: ['media_count_limit'] };
  const nextDay = 86_400_001;
  assert.equal(snapshotRetryIsDue(snapshot, nextDay), false);
  assert.equal(snapshotRetryIsDue(snapshot, nextDay, undefined, true), true);
  assert.equal(snapshotRetryIsDue({ ...snapshot, layoutAttempted: true }, nextDay, undefined, true), false);
  const failedUpgrade = { ...snapshot, partial: false, layoutAttempted: true, issues: ['original_unavailable' as const] };
  assert.equal(snapshotRetryIsDue(failedUpgrade, nextDay - 1, undefined, true), false);
  assert.equal(snapshotRetryIsDue(failedUpgrade, nextDay, undefined, true), true);
  assert.equal(snapshotRetryIsDue(snapshot, nextDay, { body: '重新提供的正文', partial: false }), true);
  assert.equal(snapshotRetryIsDue({ ...snapshot, issues: ['media_unavailable'] }, nextDay), true);
  assert.equal(snapshotRetryIsDue({ ...snapshot, issues: ['media_unavailable'] }, nextDay - 1), false);
});

test('补齐快照时保留已经发布的媒体索引，新增媒体排在末尾', () => {
  const image: SnapshotAsset = { key: 'a'.repeat(64), kind: 'image', contentType: 'image/png', size: 55 };
  const video: SnapshotAsset = { key: 'b'.repeat(64), kind: 'video', contentType: 'video/mp4', size: 150 };
  const saved: NewsSnapshot = { id: 'note', title: '原帖', url: 'https://example.org/post', description: '摘要',
    capturedAt: 100, body: '摘要', partial: true, assets: [image] };
  const enriched = enrichSnapshot(saved, { ...saved, capturedAt: 200, body: '完整正文', partial: false, assets: [video, image] });
  assert.deepEqual(enriched.assets, [image, video]);
  assert.equal(enriched.body, '完整正文');
  assert.equal(enriched.partial, false);
  const retried = enrichSnapshot(saved, { ...saved, capturedAt: 200, attemptedAt: 200, assets: [] });
  assert.equal(retried.capturedAt, 100);
  assert.equal(retried.attemptedAt, 200);
  assert.deepEqual(retried.assets, [image]);
});

test('快照保存文章正文和媒体引用，移除脚本和站点导航', async () => {
  const url = 'https://example.org/post';
  const draft = pageSnapshot('<main>站点导航<article><h2>小标题</h2><p>第一段</p><script>危险脚本</script><img src="/image.jpg"><img src="http://127.0.0.1/private"><span data-media-index="0">普通文本</span><p>第二段</p></article></main>', url);
  assert.deepEqual(draft, {
    body: '小标题\n第一段\n普通文本\n第二段', partial: false,
    media: [{ url: 'https://example.org/image.jpg', kind: 'image' }],
    blocks: [
      { kind: 'heading', text: '小标题' }, { kind: 'paragraph', text: '第一段' },
      { kind: 'media', url: 'https://example.org/image.jpg' },
      { kind: 'paragraph', text: '普通文本' }, { kind: 'paragraph', text: '第二段' },
    ],
  });
  const item: NewsItemInput = { id: 'note', eventId: 'event', sourceId: 'rss', url, title: '文章标题',
    description: '摘要', publishedAt: 1, firstFetchedAt: 2, categoryId: 'industry', topicIds: [], entityIds: [], eventTypeId: null, language: 'zh' };
  const snapshot = await new NewsArchive('unused').capture(item, draft!, false, new AbortController().signal);
  assert.equal(snapshot.body, '小标题\n第一段\n普通文本\n第二段');
  assert.equal(snapshot.partial, true);
  assert.deepEqual(snapshot.assets, []);
  assert.equal((await new NewsArchive('unused').capture(item, undefined, false, new AbortController().signal)).body, '摘要');
});

test('本地媒体只接受固定资产名，支持视频字节范围', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-news-snapshot-'));
  try {
    const dir = join(root, 'snapshot-media');
    const key = 'a'.repeat(64);
    await mkdir(dir);
    await writeFile(join(dir, key), '0123456789');
    const response = await serveArchivedAsset(root, `${key} video/mp4 10`, 'bytes=3-6');
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 3-6/10');
    assert.equal(await response.text(), '3456');
    const suffix = await serveArchivedAsset(root, `${key} video/mp4 10`, 'bytes=-2');
    assert.equal(await suffix.text(), '89');
    assert.equal((await serveArchivedAsset(root, `${key} video/mp4 10`, 'bytes=10-')).status, 416);
    assert.equal((await serveArchivedAsset(root, '../other text/html 10', null)).status, 404);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('媒体入库落地原始字节，重复文件复用并拒绝网页响应', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-news-archive-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+W4ioAAAAASUVORK5CYII=', 'base64');
  const item: NewsItemInput = { id: 'note', eventId: 'event', sourceId: 'rss', url: 'https://example.org/article', title: '原文',
    description: null, publishedAt: 1, firstFetchedAt: 2, categoryId: 'industry', topicIds: [], entityIds: [], eventTypeId: null, language: 'zh' };
  try {
    const archive = new NewsArchive(root, async (url, options) => {
      assert.deepEqual(options.allowedHosts, ['example.org']);
      return { status: 200, headers: {}, body: url.endsWith('.png') ? png : Buffer.from('<script>failure</script>') };
    });
    const draft = { body: '原文正文', partial: false, media: [
      { url: 'https://example.org/first.png', kind: 'image' as const },
      { url: 'https://example.org/duplicate.png', kind: 'image' as const },
      { url: 'https://example.org/html', kind: 'image' as const },
    ] };
    const snapshot = await archive.capture(item, draft, true, new AbortController().signal);
    assert.equal(snapshot.partial, true);
    assert.deepEqual(snapshot.issues, ['media_unsupported']);
    assert.equal(snapshot.assets.length, 1);
    const asset = snapshot.assets[0]!;
    const response = await serveArchivedAsset(root, `${asset.key} ${asset.contentType} ${asset.size}`, null);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  } finally { await rm(root, { recursive: true, force: true }); }
});
