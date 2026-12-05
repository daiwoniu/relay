import assert from 'node:assert/strict';
import test from 'node:test';
import { xiaohongshuKeywords, xiaohongshuPublishedAt } from './xiaohongshu.js';

test('小红书发布日期以北京时间为准并区分发布时间和编辑时间', () => {
  const now = Date.parse('2026-11-27T01:20:00+08:00');
  assert.equal(xiaohongshuPublishedAt('发布于 昨天 23:30 浙江', now), Date.parse('2026-11-26T23:30:00+08:00'));
  assert.equal(xiaohongshuPublishedAt('3 小时前', now), Date.parse('2026-11-26T22:20:00+08:00'));
  assert.equal(xiaohongshuPublishedAt('2026年11月26日', now), Date.parse('2026-11-26T00:00:00+08:00'));
  assert.equal(xiaohongshuPublishedAt('12-28', now), Date.parse('2025-12-28T00:00:00+08:00'));
  assert.equal(xiaohongshuPublishedAt('2026-11-26T02:30:12.123Z', now), Date.parse('2026-11-26T02:30:12.123Z'));
  for (const label of ['编辑于 昨天', '2026-02-30', '2026-02-30T12:00:00+08:00', '2026-12-01', '昨天 24:01', '上海']) {
    assert.equal(xiaohongshuPublishedAt(label, now), null, label);
  }
});

test('小红书关键词消除全半角、大小写和空格差异导致的重复搜索', () => {
  assert.deepEqual(xiaohongshuKeywords([' ＡＩ　 智能体 ', 'ai 智能体', '具身智能', '  ']), ['AI 智能体', '具身智能']);
});
