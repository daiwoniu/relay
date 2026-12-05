import type { NewsSource } from '../sources/source-types.js';
import type { NewsItemInput } from '../types.js';
import { classifyNews, sameNewsTaxonomy, type NewsTaxonomy } from './classify-news.js';
import { chooseEventId, NEWS_EVENT_WINDOW_MS } from './event-cluster.js';

export const NEWS_TAXONOMY_VERSION = '2026-12-02-r3';
export const NEWS_TAXONOMY_WINDOW = 30 * 86_400_000;

export type TaxonomyCorrection = Partial<NewsTaxonomy & Pick<NewsItemInput, 'eventId'>>;
export interface NewsTaxonomyEntry { month: string; item: NewsItemInput }
export interface NewsTaxonomyUpdate extends NewsTaxonomyEntry { previous: NewsItemInput }

export function planNewsTaxonomyBackfill(
  entries: NewsTaxonomyEntry[], cutoff: number, sources: readonly NewsSource[],
  bodyFor: (id: string) => string | undefined, correctionFor: (id: string) => TaxonomyCorrection | null,
): NewsTaxonomyUpdate[] {
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const sorted = [...entries].sort((a, b) => a.item.publishedAt - b.item.publishedAt || a.item.id.localeCompare(b.item.id));
  const window: NewsItemInput[] = [];
  const updates: NewsTaxonomyUpdate[] = [];
  let start = 0;
  for (const { month, item: previous } of sorted) {
    while (start < window.length && previous.publishedAt - window[start]!.publishedAt > NEWS_EVENT_WINDOW_MS) start++;
    if (previous.firstFetchedAt < cutoff) {
      window.push(previous);
      continue;
    }
    const source = sourceById.get(previous.sourceId);
    const fields = classifyNews(previous, source, bodyFor(previous.id));
    const correction = correctionFor(previous.id);
    const item = { ...previous, ...fields };
    // Editorial overrides also inform matching, while the original correction remains separately stored.
    const matchItem = { ...item, ...correction };
    if (correction?.eventId) item.eventId = correction.eventId;
    else item.eventId = chooseEventId(matchItem, window.slice(start));
    matchItem.eventId = item.eventId;
    window.push(matchItem);
    if (sameNewsTaxonomy(item, previous) && item.eventId === previous.eventId) continue;
    updates.push({ month, previous, item });
  }
  return updates;
}
