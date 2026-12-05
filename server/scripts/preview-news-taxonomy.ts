import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NEWS_TAXONOMY_WINDOW, planNewsTaxonomyBackfill, type TaxonomyCorrection } from '../src/news/ingest/taxonomy-backfill.js';
import { NEWS_EVENT_WINDOW_MS } from '../src/news/ingest/event-cluster.js';
import type { NewsSource } from '../src/news/sources/source-types.js';
import { parseItem } from '../src/news/storage/news-repository-core.js';

const root = resolve(process.argv[2] ?? 'data/news');
const cutoff = Date.now() - NEWS_TAXONOMY_WINDOW;
const db = new DatabaseSync(join(root, 'news.db'), { readOnly: true });
try {
  const sources = db.prepare('SELECT payload FROM news_sources').all()
    .map(({ payload }) => JSON.parse(String(payload)) as NewsSource);
  const bodies = db.prepare('SELECT json_extract(payload,\'$.body\') AS body FROM news_snapshots WHERE item_id = ?');
  const corrections = db.prepare('SELECT payload FROM news_item_corrections WHERE item_id = ?');
  const entries = readdirSync(root).filter((name) => /^news-\d{4}-\d{2}\.db$/.test(name)).flatMap((name) => {
    const shard = new DatabaseSync(join(root, name), { readOnly: true });
    try {
      return shard.prepare('SELECT * FROM news_items WHERE first_fetched_at >= ?').all(cutoff - NEWS_EVENT_WINDOW_MS)
        .map((row) => ({ month: name.slice(5, 12), item: parseItem(row) }));
    } finally { shard.close(); }
  });
  const updates = planNewsTaxonomyBackfill(entries, cutoff, sources, (id) => {
    const row = bodies.get(id);
    return typeof row?.body === 'string' ? row.body : undefined;
  }, (id) => {
    const row = corrections.get(id);
    return row ? JSON.parse(String(row.payload)) as TaxonomyCorrection : null;
  });
  const matching = new Map(updates.map(({ month, item }) => [`${month}:${item.id}`, item]));
  const scope = entries.filter(({ item }) => item.firstFetchedAt >= cutoff);
  const revised = scope.map(({ month, item }) => matching.get(`${month}:${item.id}`) ?? item);
  const clusters = Map.groupBy(revised, ({ eventId }) => eventId);
  console.log(JSON.stringify({
    since: new Date(cutoff).toISOString(),
    scanned: scope.length, changed: updates.length,
    categories: Object.fromEntries([...Map.groupBy(revised, ({ categoryId }) => categoryId)].map(([id, items]) => [id, items.length])),
    withTopic: revised.filter(({ topicIds }) => topicIds.length).length,
    withPrimary: revised.filter(({ entityIds }) => entityIds.length).length,
    withEventType: revised.filter(({ eventTypeId }) => eventTypeId).length,
    crossSourceEvents: [...clusters.values()].filter((items) => new Set(items.map(({ sourceId }) => sourceId)).size > 1).length,
    samples: revised.filter(({ title }) => /(?:Amazon|亚马逊).{0,65}Ergo|告别读屏|OpenAI and AWS expand partnership/.test(title)).map(
      ({ sourceId, title, categoryId, topicIds, entityIds, relatedEntityIds, eventTypeId, eventId }) =>
        ({ sourceId, title, categoryId, topicIds, entityIds, relatedEntityIds, eventTypeId, event: eventId.slice(0, 8) }),
    ).slice(0, 12),
  }, null, 2));
} finally { db.close(); }
