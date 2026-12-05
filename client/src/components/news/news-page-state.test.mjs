import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionStatus, githubReleaseRepository, newsRefreshDelay, safeNewsReturnPath, relativeNewsTime, sameNewsRule, selectNewsSources, snapshotParagraphs } from './news-page-state.ts';

test('快照阅读视图保留正文分段，并省略正文开头重复的标题', () => {
  assert.deepEqual(snapshotParagraphs('## 原帖标题\r\n\r\n第一段\r\n段内换行\r\n \r\n第二段', '原帖标题'), ['第一段\n段内换行', '第二段']);
  assert.deepEqual(snapshotParagraphs('原帖标题：正文同一行', '原帖标题'), ['原帖标题：正文同一行']);
  assert.deepEqual(snapshotParagraphs('原帖标题', '原帖标题'), []);
});

test('visible page version checks are staggered and login return stays local', () => {
  assert.equal(newsRefreshDelay(() => 0), 120_000);
  assert.equal(newsRefreshDelay(() => 0.999), 179_940);
  assert.equal(safeNewsReturnPath('/news'), '/news');
  for (const path of ['//evil.example', 'https://evil.example/news', '/admin', '/news?x=1']) assert.equal(safeNewsReturnPath(path), null);
  assert.equal(relativeNewsTime(1_000_000, 1_000_000), '刚刚');
});

test('快捷关注和规则编辑使用完整条件判断重复', () => {
  const quick = { id: 'quick', kind: 'follow', topic: 'agent' };
  assert.equal(sameNewsRule(quick, { ...quick, id: 'other' }), true);
  assert.equal(sameNewsRule(quick, { ...quick, source: 'another-source' }), false);
  assert.equal(sameNewsRule(quick, { ...quick, kind: 'mute' }), false);
});

test('GitHub 来源兼容项目主页链接和旧的仓库简写', () => {
  for (const input of ['openai/openai-python', ' https://github.com/openai/openai-python/ ', 'https://github.com/openai/openai-python.git', 'https://github.com/openai/openai-python?tab=readme']) {
    assert.equal(githubReleaseRepository(input), 'openai/openai-python');
  }
  for (const input of ['https://github.com.example.org/openai/openai-python', 'https://github.com/openai/openai-python/issues', 'https://github.com/openai', 'openai/..']) {
    assert.equal(githubReleaseRepository(input), null);
  }
});

test('采集状态可与时间排序组合，缺失时间总在末尾', () => {
  const unknown = { id: 'unknown', enabled: true, region: 'cn' };
  const older = { id: 'older', enabled: true, region: 'cn', addedAt: 10, state: { lastCheckedAt: 40 } };
  const newer = { id: 'newer', enabled: true, region: 'cn', addedAt: 30, state: { lastCheckedAt: 50 } };
  const failed = { id: 'failed', enabled: false, region: 'cn', addedAt: 20, state: { lastCheckedAt: 60, lastError: '失败' } };
  const running = { id: 'running', enabled: true, activeRun: { startedAt: 70 }, state: failed.state };
  const sources = [unknown, older, newer, failed, running];
  const view = { region: 'cn', enabled: 'enabled', collection: 'all', sort: 'addedAt', direction: 'newest' };
  assert.deepEqual(selectNewsSources(sources, view).map(({ id }) => id), ['newer', 'older', 'unknown']);
  assert.deepEqual(selectNewsSources(sources, { ...view, direction: 'oldest' }).map(({ id }) => id), ['older', 'newer', 'unknown']);
  assert.deepEqual(selectNewsSources(sources, { ...view, enabled: 'all', collection: 'failed' }).map(({ id }) => id), ['failed']);
  assert.equal(collectionStatus(running), 'running');
});
