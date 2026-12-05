import type { NewsAdminSourceDto, NewsPersonalRuleDto } from '../../generated/relay-contracts';

export const NEWS_RULE_FIELDS = [['category', '分类'], ['topic', '话题'], ['entity', '主体'], ['source', '来源'], ['eventType', '事件']] as const;

export function sameNewsRule(left: NewsPersonalRuleDto, right: NewsPersonalRuleDto): boolean {
  return left.kind === right.kind && NEWS_RULE_FIELDS.every(([key]) => left[key] === right[key]);
}

export function snapshotParagraphs(body: string, title: string): string[] {
  const lines = body.trim().split(/\r?\n/);
  const normalize = (text: string) => text.replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ').trim();
  if (lines[0] && normalize(lines[0]) === normalize(title)) lines.shift();
  return lines.join('\n').trim().split(/\n(?:[ \t]*\n)+/).map((text) => text.trim()).filter(Boolean);
}

export function githubReleaseRepository(raw: string): string | null {
  const input = raw.trim();
  const shortName = /^[\w.-]+\/[\w.-]+$/.test(input) ? input : null;
  const link = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/?(?:[?#].*)?$/i.exec(input);
  const repository = shortName ?? (link ? `${link[1]}/${link[2].replace(/\.git$/i, '')}` : '');
  const [owner, name] = repository.split('/');
  return owner && name && ![owner, name].some((part) => part === '.' || part === '..') ? repository : null;
}

export const NEWS_COLLECTION_STATES = [
  ['all', '全部采集状态'], ['running', '正在采集'], ['success', '上次成功'], ['failed', '上次失败'], ['never', '尚未采集'],
] as const;
export const NEWS_SOURCE_SORTS = [
  ['default', '默认顺序'], ['addedAt', '添加时间'], ['updatedAt', '配置更新时间'],
  ['lastCheckedAt', '最近采集时间'], ['latestPublishedAt', '最新文章发布时间'],
] as const;

type CollectionState = (typeof NEWS_COLLECTION_STATES)[number][0];
type NewsSourceSort = (typeof NEWS_SOURCE_SORTS)[number][0];
export type NewsSourceView = {
  region: 'all' | 'cn' | 'global';
  enabled: 'all' | 'enabled' | 'disabled';
  collection: CollectionState;
  sort: NewsSourceSort;
  direction: 'newest' | 'oldest';
};

export function collectionStatus(source: NewsAdminSourceDto): Exclude<CollectionState, 'all'> {
  if (source.activeRun) return 'running';
  if (source.state?.lastError || (source.state?.failureCount ?? 0) > 0) return 'failed';
  return source.state?.lastCheckedAt != null ? 'success' : 'never';
}

export function selectNewsSources(sources: NewsAdminSourceDto[], view: NewsSourceView): NewsAdminSourceDto[] {
  const matches = sources.filter((source) =>
    (view.region === 'all' || (source.region ?? 'global') === view.region)
    && (view.enabled === 'all' || source.enabled === (view.enabled === 'enabled'))
    && (view.collection === 'all' || collectionStatus(source) === view.collection));
  const sort = view.sort;
  if (sort === 'default') return matches;
  const at = (entry: NewsAdminSourceDto) => sort === 'lastCheckedAt' ? entry.state?.lastCheckedAt : entry[sort];
  return matches.sort((left, right) => {
    const a = at(left);
    const b = at(right);
    if (a == null) return b == null ? 0 : 1;
    if (b == null) return -1;
    return view.direction === 'newest' ? b - a : a - b;
  });
}

export const NEWS_REFRESH_MIN_MS = 120_000;
export const NEWS_REFRESH_JITTER_MS = 60_000;

export function newsRefreshDelay(random = Math.random): number {
  return NEWS_REFRESH_MIN_MS + Math.floor(random() * NEWS_REFRESH_JITTER_MS);
}

export function safeNewsReturnPath(raw: string | null): string | null {
  return raw === '/news' ? raw : null;
}

export function relativeNewsTime(timestamp: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}
