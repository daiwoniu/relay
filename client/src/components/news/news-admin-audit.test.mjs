import assert from 'node:assert/strict';
import test from 'node:test';
import { describeNewsAudit } from './news-admin-audit.ts';

test('新旧采集记录转换成可读的操作与对象，受理和拒绝区分展示', () => {
  const targets = { sources: [{ id: 'internal-id', name: '微信公众号' }], accounts: [], items: [] };
  const record = { at: 1, actorId: 'operator-key', action: 'source.refresh' };
  assert.deepEqual(describeNewsAudit({ ...record, payload: { id: 'internal-id' } }, targets), {
    title: '手动发起采集', target: '微信公众号', detail: undefined, result: '已提交',
  });
  assert.deepEqual(describeNewsAudit({ ...record, payload: { id: 'internal-id', outcome: 'rejected', detail: '这个来源正在采集' } }, targets), {
    title: '手动发起采集', target: '微信公众号', detail: '这个来源正在采集', result: '未受理',
  });
  assert.equal(describeNewsAudit({ ...record, action: 'legacy.action' }, targets).title, '历史维护操作');
});
