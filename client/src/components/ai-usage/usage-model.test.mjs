import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBuckets, compact, group, modelKey, percent, usageOptions } from './usage-model.ts';

test('用量数字按中文万和亿缩写，较小的数字保留原值', () => {
  assert.equal(compact(9_999), '9,999');
  assert.equal(compact(10_000), '1万');
  assert.equal(compact(1_250_000), '125万');
  assert.equal(compact(99_999_999), '1亿');
  assert.equal(compact(1_500_000_000), '15亿');
});

test('按北京时间日期划分周一至周日，保留没有用量的日期', () => {
  const days = ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01'];
  const rows = [
    { day: days[0], engine: 'codex', total: 120 },
    { day: days[0], engine: 'opencode', total: 30 },
    { day: days[2], engine: 'codex', total: 200 },
  ];
  assert.deepEqual(buildBuckets(days, rows, false).map(bucket => bucket.total), [150, 0, 200, 0]);
  const weeks = buildBuckets(days, rows, true);
  assert.deepEqual(weeks.map(bucket => bucket.label), ['11/28–11/29', '11/30–12/1']);
  assert.equal(weeks[0].engines.get('opencode'), 30);
  assert.equal(weeks[1].engines.get('codex'), 200);
});

test('排行按真实项目 ID 区分同名项目，未知模型保留独立选项', () => {
  const rows = [{ projectId: 'p1', project: '同名', total: 20 }, { projectId: 'p2', project: '同名', total: 30 }];
  assert.deepEqual(group(rows, row => row.projectId).map(entry => entry.id), ['p2', 'p1']);
  assert.notEqual(modelKey(null), modelKey('unknown'));
  assert.equal(percent(0, 100), '0.0%');
  assert.equal(percent(0, 0), '—');
});

test('日期范围缩短时，仍显示无记录的已选项目或模型', () => {
  const selected = { value: 'old', label: '近 7 天无记录的项目' };
  const currentRows = [{ projectId: 'other', project: '另一个项目' }];
  assert.deepEqual([...usageOptions(currentRows, row => [row.projectId, row.project], selected)], [
    ['other', '另一个项目'], ['old', '近 7 天无记录的项目'],
  ]);
  assert.deepEqual([...usageOptions([], row => [modelKey(row.model), row.model], { value: 'model:gpt', label: 'gpt' })], [['model:gpt', 'gpt']]);
});
