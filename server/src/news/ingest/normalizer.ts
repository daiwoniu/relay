import type { NewsItemInput } from '../types.js';
import type { NewsSource, SourceCandidate } from '../sources/source-types.js';
import { xiaohongshuText } from '../sources/xiaohongshu.js';
import { classifyNews } from './classify-news.js';
import { chooseEventId, newsIdentityHash } from './event-cluster.js';

const AI_TERMS = /\b(ai|a\.i\.|llm|model|models|agent|agents|gpt|claude|gemini|transformer|neural|machine learning|deep learning|inference|openai|anthropic|hugging ?face|ollama|vllm|qwen|deepseek|kimi|glm|minimax|robotics)\b|人工智能|具身智能|大模型|智能体|机器学习|深度学习|神经网络|推理模型|通义千问|豆包|文心一言|智谱|书生·?浦语|月之暗面|深度求索/i;
const TRACKING_KEYS = /^(utm_.+|fbclid|gclid|mc_cid|mc_eid|ref|source)$/i;

export function canonicalNewsUrl(raw: string, baseUrl: string): string {
  const url = new URL(raw, baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('不安全的资讯链接');
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (TRACKING_KEYS.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
}

function publishedTime(raw: SourceCandidate['rawPublishedAt'], fetchedAt: number): { value: number; fallback: boolean } {
  const parsed = typeof raw === 'number' ? (raw < 10_000_000_000 ? raw * 1000 : raw) : raw ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < Date.parse('2000-01-01T00:00:00Z') || parsed > fetchedAt + 86_400_000) return { value: fetchedAt, fallback: true };
  return { value: parsed, fallback: false };
}

export function isLikelyAi(candidate: SourceCandidate, source: NewsSource): boolean {
  if (source.kind === 'github_releases' || ['openai-news', 'deepmind-blog', 'google-ai-blog', 'arxiv-cs-ai-rss', 'arxiv-cs-lg-rss', 'arxiv-cs-ai-api'].includes(source.id)) return true;
  const text = `${candidate.title} ${candidate.description ?? ''}`;
  if (AI_TERMS.test(text)) return true;
  if (source.kind !== 'xiaohongshu_search') return false;
  const searchable = xiaohongshuText(text).toLowerCase();
  return source.keywords?.some((keyword) => {
    const term = xiaohongshuText(keyword).toLowerCase();
    return term.length >= 2 && searchable.includes(term);
  }) ?? false;
}

export function normalizeCandidate(candidate: SourceCandidate, source: NewsSource, fetchedAt: number): NewsItemInput {
  const url = canonicalNewsUrl(candidate.rawUrl, candidate.baseUrl);
  const title = candidate.title.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!title) throw new Error('资讯标题为空');
  const description = candidate.description?.replace(/\s+/g, ' ').trim().slice(0, 1000) || null;
  const time = publishedTime(candidate.rawPublishedAt, fetchedAt);
  const fields = { sourceId: source.id, url, title, description };
  const id = newsIdentityHash(`${source.id}\0${url}`);
  const taxonomy = classifyNews(fields, source, candidate.snapshot?.body);
  const item = {
    id, ...fields, ...taxonomy,
    publishedAt: time.value, firstFetchedAt: fetchedAt,
    language: /[\u4e00-\u9fff]/.test(title) || (description?.match(/[\u4e00-\u9fff]/g)?.length ?? 0) >= 20 ? 'zh' : 'en',
    originalPublisher: candidate.originalPublisher ?? null, timeIsFallback: time.fallback,
  };
  return { ...item, eventId: chooseEventId(item) };
}
