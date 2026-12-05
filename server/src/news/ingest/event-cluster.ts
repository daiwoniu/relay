import { createHash } from 'node:crypto';
import type { NewsItemInput } from '../types.js';

export const NEWS_EVENT_WINDOW_MS = 72 * 60 * 60_000;
const STOP_WORDS = new Set(['a', 'an', 'and', 'for', 'in', 'of', 'on', 'the', 'to', 'with', 'new', 'today']);

function words(title: string): Set<string> {
  const parts = title.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z\d]+/gu) ?? [];
  return new Set(parts.flatMap((word) => {
    if (word.length <= 1 || STOP_WORDS.has(word)) return [];
    if (!/\p{Script=Han}/u.test(word)) return [word];
    const chars = [...word];
    return chars.slice(0, -1).map((char, index) => char + chars[index + 1]);
  }));
}

function similarity(left: Set<string>, right: Set<string>): number {
  let intersection = 0;
  for (const word of left) if (right.has(word)) intersection++;
  const union = left.size + right.size - intersection;
  return union ? intersection / union : 0;
}

function versions(title: string): Set<string> {
  return new Set((title.toLowerCase().match(/\bv?\d+(?:\.\d+){1,3}\b/g) ?? []).map((value) => value.replace(/^v/, '')));
}

export function newsIdentityHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

type EventCandidate = Omit<NewsItemInput, 'eventId'>;

export function newsDocumentKey(url: string): string | null {
  const paper = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?(?:\.pdf)?(?:[?#]|$)/i.exec(url);
  if (paper) return `arxiv:${paper[1]}`;
  const repository = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/tag\/([^?#]+)/i.exec(url);
  return repository ? `github:${repository[1]!.toLowerCase()}:${repository[2]}` : null;
}

function modelKey(item: EventCandidate): string | null {
  if (!['release', 'update'].includes(item.eventTypeId ?? '')) return null;
  const title = item.title.normalize('NFKC').split(/，|；|,\s+(?![a-z]\w+\b)|宣称比|相比|对比/i, 1)[0]!;
  const knownModel = /\b(ergo|deepseek|cellgemma|gpt|qwen|gemini|claude)(?:[-\s]+(?:(?:发布|推出)\s*)?v?(\d+(?:\.\d+)*)(?:[-\s]+(pro|max|flash|mini|lite|turbo|opus|sonnet|haiku|cyber))?)?\b/i.exec(title);
  if (!knownModel) return null;
  const [, product, version, edition] = knownModel.map((value) => value?.toLowerCase());
  const owner = ({ ergo: 'amazon', deepseek: 'deepseek', cellgemma: 'google', gpt: 'openai', qwen: 'qwen', gemini: 'google', claude: 'anthropic' } as Record<string, string>)[product!]!;
  if (!item.entityIds.includes(owner) || (!version && product !== 'ergo' && product !== 'cellgemma')) return null;
  return [item.eventTypeId, owner, product, version, edition].join(':');
}

const factCache = new WeakMap<EventCandidate, { document: string | null; model: string | null; versions: Set<string>; words: Set<string> }>();
function matchingFacts(item: EventCandidate) {
  const saved = factCache.get(item);
  if (saved) return saved;
  const facts = { document: newsDocumentKey(item.url), model: modelKey(item), versions: versions(item.title), words: words(item.title) };
  factCache.set(item, facts);
  return facts;
}

export function chooseEventId(candidate: EventCandidate, recent: readonly NewsItemInput[] = []): string {
  const candidateFacts = matchingFacts(candidate);
  let best: NewsItemInput | null = null;
  let bestScore = 0;
  for (const existing of recent) {
    if (candidate.url === existing.url) return existing.eventId;
    const existingFacts = matchingFacts(existing);
    if (candidateFacts.document && existingFacts.document) {
      if (candidateFacts.document === existingFacts.document) return existing.eventId;
      continue;
    }
    if (Math.abs(candidate.publishedAt - existing.publishedAt) > NEWS_EVENT_WINDOW_MS) continue;
    if (candidateFacts.model && existingFacts.model) {
      if (candidateFacts.model === existingFacts.model) return existing.eventId;
      continue;
    }
    if (candidate.eventTypeId && existing.eventTypeId && candidate.eventTypeId !== existing.eventTypeId) continue;
    if (candidate.entityIds.length && existing.entityIds.length && !candidate.entityIds.some((id) => existing.entityIds.includes(id))) continue;
    if (candidateFacts.versions.size && existingFacts.versions.size
      && ![...candidateFacts.versions].some((version) => existingFacts.versions.has(version))) continue;
    const score = similarity(candidateFacts.words, existingFacts.words);
    if (score >= 0.82 && score > bestScore) { best = existing; bestScore = score; }
  }
  return best?.eventId ?? newsIdentityHash(candidateFacts.document ?? candidate.url);
}
