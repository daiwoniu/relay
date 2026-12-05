import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCandidate, isLikelyAi } from './normalizer.js';
import type { NewsSource } from '../sources/source-types.js';

const source: NewsSource = { id: 'source-a', name: 'AI Feed', kind: 'rss_atom', url: 'https://example.org/feed', allowedHosts: ['example.org'], enabled: true, intervalMinutes: 30, categoryId: 'industry' };

test('相对链接标准化并去掉跟踪参数，形成稳定去重 ID', () => {
  const now = Date.parse('2026-10-15T10:00:00Z');
  const common = { sourceId: source.id, baseUrl: source.url, title: 'New AI agent', description: null, rawPublishedAt: '2026-10-15T09:00:00Z' };
  const first = normalizeCandidate({ ...common, rawUrl: '/post?id=1&utm_source=rss' }, source, now);
  const second = normalizeCandidate({ ...common, rawUrl: 'https://example.org/post?utm_medium=email&id=1' }, source, now);
  assert.equal(first.url, 'https://example.org/post?id=1');
  assert.equal(first.id, second.id);
  const reportedByOtherSource = normalizeCandidate({ ...common, sourceId: 'source-b', rawUrl: '/post?id=1' }, { ...source, id: 'source-b' }, now);
  assert.notEqual(first.id, reportedByOtherSource.id);
  assert.equal(first.eventId, reportedByOtherSource.eventId);
  assert.equal(first.categoryId, 'industry');
  assert.ok(first.topicIds.includes('agent'));
});

test('缺失和明显错误的发布时间回退首次抓取时间并标记', () => {
  const now = Date.parse('2026-10-15T10:00:00Z');
  for (const rawPublishedAt of [null, '1900-01-01', '2035-01-01']) {
    const result = normalizeCandidate({ sourceId: source.id, baseUrl: source.url, rawUrl: '/post', title: 'AI paper', description: null, rawPublishedAt }, source, now);
    assert.equal(result.publishedAt, now);
    assert.equal(result.timeIsFallback, true);
  }
});

test('社区来源仅丢弃明显无关内容，未知但有 AI 线索保留', () => {
  const community: NewsSource = { ...source, kind: 'hacker_news' };
  assert.equal(isLikelyAi({ sourceId: source.id, baseUrl: source.url, rawUrl: '/a', title: 'Claude agent update', description: null, rawPublishedAt: null }, community), true);
  assert.equal(isLikelyAi({ sourceId: source.id, baseUrl: source.url, rawUrl: '/b', title: 'A new bicycle route', description: null, rawPublishedAt: null }, community), false);
});

test('小红书允许管理员配置的具体词命中标题或摘录', () => {
  const xiaohongshu: NewsSource = { ...source, kind: 'xiaohongshu_search', keywords: ['人形机器人'] };
  const candidate = { sourceId: source.id, baseUrl: source.url, rawUrl: '/note', title: '双足步态展示', rawPublishedAt: null };
  assert.equal(isLikelyAi({ ...candidate, description: '这是一段人形机器人的步态演示' }, xiaohongshu), true);
  assert.equal(isLikelyAi({ ...candidate, description: null }, xiaohongshu), false);
});

test('国内模型品牌报道可采集并标注主体', () => {
  const now = Date.parse('2026-10-16T10:00:00Z');
  const candidate = { sourceId: source.id, baseUrl: source.url, rawUrl: '/kimi-update', title: 'Kimi 新版本上线', description: null, rawPublishedAt: now };
  assert.equal(isLikelyAi(candidate, source), true);
  const normalized = normalizeCandidate(candidate, source, now);
  assert.deepEqual(normalized.entityIds, ['kimi']);
  assert.equal(normalized.eventTypeId, 'update');
});

test('按文章内容分栏并区分发布方、对比对象和正文提及', () => {
  const item = normalizeCandidate({
    sourceId: source.id, baseUrl: source.url, rawUrl: '/ergo', rawPublishedAt: null,
    title: '亚马逊发布开放权重 AI 模型 Ergo，宣称比 Kimi K3.1 Pro 更快',
    description: '模型已在 Hugging Face 上线，改善 AI 推理成本。',
  }, source, Date.now());
  assert.equal(item.categoryId, 'models_products');
  assert.equal(item.eventTypeId, 'release');
  assert.deepEqual(item.entityIds, ['amazon']);
  assert.deepEqual(item.relatedEntityIds, ['huggingface', 'kimi']);
  assert.deepEqual(item.topicIds, ['inference']);
});

test('官方论文、项目版本与媒体合作报道使用不同事件类型', () => {
  const now = Date.now();
  const candidate = { sourceId: source.id, baseUrl: source.url, rawUrl: 'https://arxiv.org/abs/2611.41906',
    title: 'A new optimization algorithm', description: null, rawPublishedAt: now };
  const paper = normalizeCandidate(candidate, source, now);
  assert.deepEqual([paper.categoryId, paper.eventTypeId], ['research', 'research']);
  const version = normalizeCandidate({ ...candidate, rawUrl: 'https://github.com/openai/openai-python/releases/tag/v3.61.0', title: 'v3.61.0' }, source, now);
  assert.deepEqual([version.categoryId, version.eventTypeId], ['open_source', 'release']);
  const partnership = normalizeCandidate({ ...candidate, rawUrl: '/partnership', title: 'OpenAI and AWS expand partnership at re:Invent' }, source, now);
  assert.deepEqual([partnership.categoryId, partnership.eventTypeId, partnership.entityIds], ['industry', 'partnership', ['openai', 'amazon']]);
});

test('模型揭晓和正式开放进入发布，泄露与研究发现沿用各自口径', () => {
  const now = Date.now();
  const classify = (title: string) => normalizeCandidate({
    sourceId: source.id, baseUrl: source.url, rawUrl: '/ergo', title, description: null, rawPublishedAt: now,
  }, source, now);
  for (const title of ['AWS Reveals Open-Weight Model Ergo', 'Amazon Ergo open weight foundation model is now available on Amazon Bedrock']) {
    const item = classify(title);
    assert.deepEqual([item.categoryId, item.eventTypeId, item.entityIds], ['models_products', 'release', ['amazon']]);
  }
  assert.equal(classify('Leak reveals Amazon’s next model').eventTypeId, null);
  assert.equal(classify('New study reveals how Claude’s model behaves').eventTypeId, 'research');
});

test('英文版本号附中文官方说明仍标记为中文可读', () => {
  const now = Date.parse('2026-10-16T10:00:00Z');
  const normalized = normalizeCandidate({
    sourceId: source.id, baseUrl: source.url, rawUrl: '/release', title: 'v1.13.0',
    description: '新增多轮模型评测，改进中文数据集支持，优化推理性能和多模态基准测试。', rawPublishedAt: now,
  }, source, now);
  assert.equal(normalized.language, 'zh');
});
