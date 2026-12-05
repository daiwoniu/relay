import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseEventId } from './event-cluster.js';
import type { NewsItemInput } from '../types.js';

function item(id: string, title: string, publishedAt: number): NewsItemInput {
  return { id, eventId: id, sourceId: 'source-a', url: `https://example.org/${id}`, title, description: null, publishedAt, firstFetchedAt: publishedAt, categoryId: 'industry', topicIds: [], entityIds: [], eventTypeId: 'release', language: 'en' };
}

test('跨月相似事件复用同一事件 ID，远期或不同主题不合并', () => {
  const jan = Date.parse('2026-01-31T23:00:00Z');
  const feb = Date.parse('2026-02-01T01:00:00Z');
  const previous = item('older', 'OpenAI releases new model Orion', jan);
  assert.equal(chooseEventId(item('newer', 'OpenAI releases new model Orion today', feb), [previous]), 'older');
  const different = item('different', 'NVIDIA ships new GPU', feb);
  const late = item('late', 'OpenAI releases new model Orion', feb + 10 * 86_400_000);
  assert.equal(chooseEventId(different, [previous]), chooseEventId(different));
  assert.equal(chooseEventId(late, [previous]), chooseEventId(late));
});

test('Ergo 中英文发布报道合并，比较对象和其他模型版本不会误入', () => {
  const at = Date.UTC(2026, 11, 1);
  const english = { ...item('en', 'Amazon releases its first open-weight model, Ergo', at), entityIds: ['amazon'] };
  const chinese = { ...item('cn', '亚马逊发布开放权重 AI 模型 Ergo，宣称比 Kimi K3.1 Pro 更快', at), entityIds: ['amazon'] };
  assert.equal(chooseEventId(chinese, [english]), english.eventId);
  const other = { ...chinese, title: '月之暗面发布模型 Kimi K3.1 Pro，宣称比 Ergo 更快', entityIds: ['kimi'] };
  assert.equal(chooseEventId(other, [english]), chooseEventId(other));
  const late = { ...chinese, publishedAt: at + 10 * 86_400_000, url: 'https://example.org/later' };
  assert.equal(chooseEventId(late, [english]), chooseEventId(late));
  assert.notEqual(chooseEventId(late), chooseEventId(english));
});

test('中英文同主体同版本同动作可聚合，不同版本不合并', () => {
  const at = Date.parse('2026-10-16T09:00:00Z');
  const official = { ...item('official', 'DeepSeek V4.1 released', at), entityIds: ['deepseek'] };
  const chinese = { ...item('cn', 'DeepSeek 发布 V4.1', at + 60_000), entityIds: ['deepseek'], language: 'zh' };
  assert.equal(chooseEventId(chinese, [official]), 'official');
  const other = { ...chinese, url: 'https://example.org/other', title: 'DeepSeek 发布 V4.2' };
  const update = { ...chinese, url: 'https://example.org/update', eventTypeId: 'update' };
  assert.equal(chooseEventId(other, [official]), chooseEventId(other));
  assert.equal(chooseEventId(update, [official]), chooseEventId(update));
});

test('论文不同 URL 形式共享稳定 ID，即使相关条目不在候选窗口', () => {
  const abstract = { ...item('paper', '论文', 0), url: 'https://arxiv.org/abs/2611.41906v1' };
  const pdf = { ...abstract, url: 'https://arxiv.org/pdf/2611.41906v2.pdf' };
  assert.equal(chooseEventId(abstract), chooseEventId(pdf));
});
