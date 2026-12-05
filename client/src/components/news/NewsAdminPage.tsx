import { formatDateTime } from '../../utils/date-display.ts';
import {useFeatureView,featureAction} from '../../analytics/features';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import FailureNotice from '../ui/FailureNotice';
import type { NewsAdminSourceDto, NewsGlobalPolicyDto, NewsSourceConfigDto } from '../../generated/relay-contracts';
import { addAdminNewsSocialItem, closeNewsCollectorLogin, getAdminNewsCategories, getAdminNewsItems, getAdminNewsPolicy, getAdminNewsSources, getAdminNewsStats, openNewsCollectorLogin, previewAdminNewsPolicy, refreshAdminNewsSource, saveAdminNewsCategory, saveAdminNewsCorrection, saveAdminNewsEvent, saveAdminNewsPolicy, saveAdminNewsSource, saveNewsCollectorAccount, setAdminNewsItemReviewed, setAdminNewsSourceEnabled, verifyAdminNewsSource, type NewsAdminItems, type NewsAdminStats, type NewsCollectorAccount, type NewsMaintenanceQuery, type NewsSocialItemInput } from '../../api/news';
import { ENTITIES, EVENT_TYPES, TOPICS } from './news-topics';
import { collectorPlatformLabels, NewsCollectorAccounts } from './NewsCollectorAccounts';
import { NewsMasthead } from './NewsMasthead';
import { useAuth } from '../../auth/AuthContext';
import { describeNewsAudit } from './news-admin-audit';
import { collectionStatus, githubReleaseRepository, NEWS_COLLECTION_STATES, NEWS_SOURCE_SORTS, selectNewsSources, type NewsSourceView } from './news-page-state';
import '../../styles/news.css';
import '../../styles/news-admin.css';

const blankSource: NewsSourceConfigDto = { id: '', name: '', kind: 'rss_atom', url: '', allowedHosts: [], enabled: true, intervalMinutes: 60, categoryId: 'industry', region: 'cn' };
const sourceKindLabels: Record<NewsSourceConfigDto['kind'], string> = {
  rss_atom: '网站订阅（RSS）', github_releases: 'GitHub 项目发布', hacker_news: 'Hacker News',
  wechat_search: '微信公众号关键词', xiaohongshu_search: '小红书关键词', kuaishou_search: '快手关键词', douyin_search: '抖音关键词',
};
const sourcePlatform = (kind: NewsSourceConfigDto['kind']) => kind.endsWith('_search')
  ? kind.slice(0, -'_search'.length) as keyof typeof collectorPlatformLabels : undefined;
const customSourceKinds = ['rss_atom', 'github_releases'] as const;
const hnFeed = 'https://hacker-news.firebaseio.com/v0/newstories.json';
const githubRepoPattern = /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/releases/;
const displayTime = (at?: number | null) => at == null ? '—' : formatDateTime(at, { seconds: true });
const intervalLabel = (minutes: number) => minutes === 1440 ? '每天' : minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
function parseUrl(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}
const POLICY_FIELDS = [['blockedDomains', '屏蔽域名'], ['blockedKeywords', '屏蔽关键词'], ['blockedUrls', '屏蔽链接']] as const;
const blankPolicy: Record<keyof NewsGlobalPolicyDto, string> = { blockedDomains: '', blockedKeywords: '', blockedUrls: '' };
const ADMIN_SECTIONS = [
  ['sources', '采集来源'], ['accounts', '采集账号'], ['content', '内容维护'], ['rules', '全站规则'], ['runtime', '运行记录'],
] as const;
const toLines = (items: string[]) => items.join('\n');
const fromLines = (raw: string) => [...new Set(raw.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean))];
const sourceKeywords = (source: NewsSourceConfigDto) =>
  source.keywords ?? [parseUrl(source.url)?.searchParams.get('query') ?? ''].filter(Boolean);

export default function NewsAdminPage() {useFeatureView('news_admin',true,'admin');
  const { user } = useAuth();
  const [section, setSection] = useState<(typeof ADMIN_SECTIONS)[number][0]>('sources');
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [sources, setSources] = useState<NewsAdminSourceDto[]>([]);
  const [accounts, setAccounts] = useState<NewsCollectorAccount[]>();
  const [sourceView, setSourceView] = useState<NewsSourceView>({ region: 'all', enabled: 'all', collection: 'all', sort: 'default', direction: 'newest' });
  const [source, setSource] = useState<NewsSourceConfigDto>(blankSource);
  const [editing, setEditing] = useState(false);
  const [sourceEditorOpen, setSourceEditorOpen] = useState(false);
  const [sourceTarget, setSourceTarget] = useState('');
  const [sourceOptions, setSourceOptions] = useState(false);
  const sourceRequests = useRef(0);
  const latestSourceResponse = useRef(0);
  const [policy, setPolicy] = useState(blankPolicy);
  const [preview, setPreview] = useState<{ matches: Array<{ id: string; title: string; reason: string }>; capped: boolean } | null>(null);
  const [stats, setStats] = useState<NewsAdminStats | null>(null);
  const [categories, setCategories] = useState<Array<{ id: string; label: string }>>([]);
  const [categoryId, setCategoryId] = useState('');
  const [categoryLabel, setCategoryLabel] = useState('');
  const [correctionEditor, setCorrectionEditor] = useState<{
    itemId: string; categoryId: string; topicIds: string[]; entityIds: string[]; relatedEntityIds: string[]; eventTypeId: string | null;
  } | null>(null);
  const [eventTarget, setEventTarget] = useState<Pick<NewsAdminItems['items'][number], 'id' | 'publishedAt' | 'title'> | null>(null);
  const [recent, setRecent] = useState<NewsAdminItems['items']>([]);
  const [contentSources, setContentSources] = useState<NewsAdminItems['sources']>([]);
  const [contentQuery, setContentQuery] = useState<NewsMaintenanceQuery>({ days: '7', status: 'all', review: 'pending', date: 'published', direction: 'newest' });
  const [contentSearch, setContentSearch] = useState('');
  const [contentCursor, setContentCursor] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState('');
  const [contentRevision, setContentRevision] = useState(0);
  const contentRequest = useRef(0);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const [storageOpen, setStorageOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [social, setSocial] = useState<Omit<NewsSocialItemInput, 'publishedAt'> & { publishedAt: string }>({ platform: 'wechat', url: '', title: '', description: '', author: '', publishedAt: '' });
  const openSection = (next: typeof section) => {
    if (section === next) return;
    featureAction('news_admin', 'section', 'admin');
    const workspace = workspaceRef.current;
    if (workspace && workspace.getBoundingClientRect().top < 0) workspace.parentElement?.scrollIntoView({ block: 'start' });
    setSection(next);
  };

  const loadSources = useCallback(async (signal?: AbortSignal) => {
    const request = ++sourceRequests.current;
    const result = await getAdminNewsSources(signal);
    if (!signal?.aborted && request > latestSourceResponse.current) {
      latestSourceResponse.current = request;
      setSources(result.sources);
      setAccounts(result.accounts);
    }
  }, []);
  const loadStats = useCallback(async (signal?: AbortSignal) => {
    const result = await getAdminNewsStats(signal);
    if (!signal?.aborted) setStats(result);
  }, []);
  const load = async (syncPolicy = false) => {
    await Promise.all([
      loadSources(),
      syncPolicy ? getAdminNewsPolicy().then(({ policy: saved }) => setPolicy({
        blockedDomains: toLines(saved.blockedDomains), blockedKeywords: toLines(saved.blockedKeywords), blockedUrls: toLines(saved.blockedUrls),
      })) : null,
      getAdminNewsCategories().then(({ categories: saved }) => setCategories(saved)),
    ]);
  };
  useEffect(() => { void load(true).catch((error: unknown) => { setFailure(error); setMessage(error instanceof Error ? error.message : '管理数据加载失败'); }); }, []);
  useEffect(() => {
    if (!message || failure) return;
    const timer = window.setTimeout(() => setMessage(''), 5000);
    return () => window.clearTimeout(timer);
  }, [message, failure]);
  const configuredItemCount = sources.reduce((total, entry) => total + entry.totalItemCount, 0);
  const runtimeVisible = section === 'runtime';
  useEffect(() => {
    const controller = new AbortController();
    void loadStats(controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, [configuredItemCount, runtimeVisible, contentRevision, loadStats]);
  const contentVisible = section === 'content';
  useEffect(() => {
    if (!contentVisible) return;
    const controller = new AbortController();
    const request = ++contentRequest.current;
    setRecent([]); setContentCursor(null);
    setContentLoading(true); setContentError('');
    void getAdminNewsItems(contentQuery, controller.signal).then((page) => {
      if (request !== contentRequest.current) return;
      setRecent(page.items); setContentSources(page.sources); setContentCursor(page.nextCursor);
    }).catch((error: unknown) => {
      if (request === contentRequest.current) setContentError(error instanceof Error ? error.message : '资讯加载失败');
    }).finally(() => { if (request === contentRequest.current) setContentLoading(false); });
    return () => { contentRequest.current += 1; controller.abort(); };
  }, [contentVisible, contentQuery, contentRevision]);

  const updateContentQuery = <Key extends keyof NewsMaintenanceQuery>(key: Key, value: NewsMaintenanceQuery[Key]) => {
    if (contentQuery[key] === value) return;
    const action = key === 'q' ? 'search' : key === 'date' || key === 'direction' ? 'sort' : 'filter';
    featureAction('news_admin', action, 'admin');
    setContentQuery((previous) => ({ ...previous, [key]: value }));
  };
  const loadMoreContent = async () => {
    if (!contentCursor || contentLoading) return;
    const request = ++contentRequest.current;
    featureAction('news_admin', 'load_more', 'admin');
    setContentLoading(true); setContentError('');
    try {
      const page = await getAdminNewsItems({ ...contentQuery, cursor: contentCursor });
      if (request !== contentRequest.current) return;
      setRecent((previous) => {
        const ids = new Set(previous.map(({ id }) => id));
        const merged = [...previous];
        for (const item of page.items) {
          if (ids.has(item.id)) continue;
          ids.add(item.id);
          merged.push(item);
        }
        return merged;
      });
      setContentCursor(page.nextCursor);
    } catch (error) {
      if (request === contentRequest.current) setContentError(error instanceof Error ? error.message : '加载更多失败');
    } finally { if (request === contentRequest.current) setContentLoading(false); }
  };
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (document.visibilityState === 'visible') await loadSources(controller.signal).catch(() => undefined);
      if (!controller.signal.aborted) timer = setTimeout(poll, 2500);
    };
    timer = setTimeout(poll, 2500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [loadSources]);
  const run = async (task: () => Promise<unknown>, success: string, reload: 'all' | 'sources' | 'none' = 'all', onSuccess?: () => void) => {
    if (busy) return;
    setBusy(true); setMessage(''); setFailure(null);
    try {
      const result = await task();
      const feedback = typeof result === 'string' ? result : success;
      setMessage(feedback);
      onSuccess?.();
      if (reload === 'all') setContentRevision((value) => value + 1);
      const refresh = reload === 'all' ? load : reload === 'sources' ? loadSources : null;
      if (refresh) await refresh().catch(() => setMessage(feedback ? `${feedback}，暂时无法刷新列表。` : '暂时无法刷新列表。'));
    }
    catch (error) { setFailure(error); setMessage(error instanceof Error ? error.message : '操作失败'); }
    finally { setBusy(false); }
  };
  const refreshSource = (entry: NewsAdminSourceDto) => run(() => refreshAdminNewsSource(entry.id), '已提交采集请求', 'sources');
  const selectSource = (entry: NewsAdminSourceDto) => {
    const { state: _state, totalItemCount: _totalItemCount, latestPublishedAt: _latest, activeRun: _activeRun, addedAt: _addedAt, updatedAt: _updatedAt, ...config } = entry;
    setSource(config); setEditing(true);
    setSourceTarget(sourcePlatform(config.kind) ? toLines(sourceKeywords(config)) : config.kind === 'github_releases' ? githubRepoPattern.exec(config.url)?.[1] ?? '' : config.url);
    setSourceOptions(false);
    setSourceEditorOpen(true);
  };
  const addSource = () => {
    setSource({ ...blankSource, id: `source-${crypto.randomUUID()}` });
    setSourceTarget(''); setSourceOptions(false); setEditing(false); setSourceEditorOpen(true);
  };
  const sourceConfig = (): NewsSourceConfigDto => {
    const target = source.kind === 'github_releases' ? githubReleaseRepository(sourceTarget) ?? '' : sourceTarget.trim();
    if (source.kind === 'github_releases' && !target) throw new Error('请粘贴 GitHub 项目主页链接，或填写类似 openai/openai-python 的项目名。');
    const platform = sourcePlatform(source.kind);
    const keywords = platform ? fromLines(sourceTarget) : undefined;
    if (keywords && (!keywords.length || keywords.length > 5 || keywords.some((keyword) => keyword.length > 100))) {
      throw new Error('请填 1 至 5 个关键词，每行一个，每个最多 100 字');
    }
    const url = platform ? source.url : source.kind === 'hacker_news' ? hnFeed
      : source.kind === 'github_releases'
        ? githubRepoPattern.exec(source.url)?.[1].toLowerCase() === target.toLowerCase() ? source.url : `https://api.github.com/repos/${target}/releases?per_page=5`
        : target;
    if (source.kind !== 'hacker_news' && !target) throw new Error('请填写订阅地址、关键词或仓库');
    const host = parseUrl(url)?.hostname;
    if (!host) throw new Error('请填写完整的订阅地址，例如 https://example.com/feed.xml');
    const name = source.name.trim() || (platform ? collectorPlatformLabels[platform] : source.kind === 'github_releases' ? target : source.kind === 'hacker_news' ? 'Hacker News' : host);
    const allowedHosts = !platform && host === parseUrl(source.url)?.hostname && source.allowedHosts.includes(host) ? source.allowedHosts : [host];
    const enabled = editing ? sources.find((entry) => entry.id === source.id)?.enabled ?? source.enabled : source.enabled;
    return { ...source, name, url, allowedHosts, enabled, keywords, collectorAccountIds: keywords ? source.collectorAccountIds ?? [] : undefined };
  };
  const sourceSubmit = (event: FormEvent) => { event.preventDefault(); void run(() => saveAdminNewsSource(sourceConfig(), editing), '来源已保存', 'sources', () => setSourceEditorOpen(false)); };
  const changeSourceKind = (kind: NewsSourceConfigDto['kind']) => {
    if (kind === source.kind) return;
    setSource({ ...source, kind, url: '', allowedHosts: [], region: kind === 'rss_atom' ? source.region : 'global' });
    setSourceTarget('');
  };
  const platform = sourcePlatform(source.kind);
  const policyField = (field: keyof NewsGlobalPolicyDto, raw: string) => { setPolicy((previous) => ({ ...previous, [field]: raw })); setPreview(null); };
  const policyPayload = (): NewsGlobalPolicyDto => ({
    blockedDomains: fromLines(policy.blockedDomains),
    blockedKeywords: fromLines(policy.blockedKeywords),
    blockedUrls: fromLines(policy.blockedUrls),
  });
  const socialSubmit = (event: FormEvent) => {
    event.preventDefault();
    const publishedAt = new Date(social.publishedAt).getTime();
    if (!Number.isFinite(publishedAt)) { setMessage('请填写原帖发布时间'); setFailure('请填写原帖发布时间'); return; }
    void run(async () => (await addAdminNewsSocialItem({ ...social, publishedAt })).inserted ? '原帖已收录' : '这条原帖已收录', '原帖已收录', 'all',
      () => setSocial({ platform: social.platform, url: '', title: '', description: '', author: '', publishedAt: '' }));
  };
  const updateSourceView = <Key extends keyof NewsSourceView>(key: Key, value: NewsSourceView[Key]) => {
    if (sourceView[key] === value) return;
    featureAction('news_admin', key === 'sort' || key === 'direction' ? 'sort' : 'filter', 'admin');
    setSourceView((previous) => ({ ...previous, [key]: value }));
  };
  const visibleSources = selectNewsSources(sources, sourceView);
  const summary = {
    enabled: sources.filter((entry) => entry.enabled).length,
    active: sources.filter((entry) => entry.activeRun).length,
    stored: stats?.storage.itemCount,
  };
  const sourceEditor = <form id="news-source-editor" className="news-admin-form" onSubmit={sourceSubmit}>
    <h3>{editing ? `编辑 ${source.name}` : '添加其他来源'}</h3>
    <div className="news-admin-grid">
      {!platform && <label>{editing ? '来源类型' : '想跟踪什么'}<select value={source.kind} onChange={(event) => changeSourceKind(event.target.value as NewsSourceConfigDto['kind'])}>
        {customSourceKinds.map((kind) => <option key={kind} value={kind}>{sourceKindLabels[kind]}</option>)}
        {source.kind === 'hacker_news' && <option value="hacker_news">{sourceKindLabels.hacker_news}</option>}
      </select></label>}
      <label className={platform ? 'wide' : undefined}>显示名称（选填）<input value={source.name} onChange={(event) => setSource({ ...source, name: event.target.value })} maxLength={120} placeholder="留空时自动命名" /></label>
      {platform && <>
        <label className="wide">跟踪关键词（每行一个，最多 5 个）<textarea rows={4} value={sourceTarget} onChange={(event) => setSourceTarget(event.target.value)} required placeholder={'具身智能\n端侧大模型'} /></label>
        <fieldset className="wide news-admin-account-picker"><legend>采集时使用的账号</legend>
          {(accounts ?? []).filter((account) => (account.platform ?? 'wechat') === platform).map((account) => <label key={account.id}><input type="checkbox" checked={source.collectorAccountIds?.includes(account.id) ?? false} onChange={(event) => {
            const ids = source.collectorAccountIds ?? [];
            setSource({ ...source, collectorAccountIds: event.target.checked ? [...ids, account.id] : ids.filter((id) => id !== account.id) });
          }} />{account.name}{account.enabled ? '' : '（已停用）'}</label>)}
          <p>{source.collectorAccountIds?.length ? '采集时在所选账号中轮换。' : platform === 'wechat' ? '目前使用公开搜索。搜狗要求登录时可以绑定账号。' : '启用前请绑定已登录的同平台采集账号。试采集会检查第一条关键词。'}</p>
          <button type="button" onClick={() => openSection('accounts')}>管理采集账号</button>
        </fieldset>
      </>}
      {source.kind === 'github_releases' && <label className="wide">GitHub 项目链接
        <small>复制项目主页链接，Relay 会跟踪它发布的新版本。也可填写项目简写。</small>
        <input value={sourceTarget} onChange={(event) => setSourceTarget(event.target.value)} required placeholder="https://github.com/openai/openai-python" />
      </label>}
      {source.kind === 'rss_atom' && <label className="wide">网站的订阅链接
        <small>到目标网站复制标为 RSS 或 Atom 的订阅链接。可先点「试采集」检查。</small>
        <input type="url" value={sourceTarget} onChange={(event) => setSourceTarget(event.target.value)} required placeholder="https://example.com/feed.xml" />
      </label>}
    </div>
    <button type="button" aria-expanded={sourceOptions} onClick={() => { if (!sourceOptions) featureAction('news_admin','section','admin'); setSourceOptions(!sourceOptions); }}>采集设置</button>
    {sourceOptions && <div className="news-admin-grid">
      <label>采集方式<select value={source.manualOnly ? 'manual' : 'automatic'} onChange={(event) => setSource({ ...source, manualOnly: event.target.value === 'manual' })}><option value="automatic">定时自动采集</option><option value="manual">只在我点「立即采集」时运行</option></select></label>
      {!source.manualOnly && <label>多久采集一次（分钟）<input type="number" min="15" max="1440" value={source.intervalMinutes} onChange={(event) => setSource({ ...source, intervalMinutes: Number(event.target.value) })} /></label>}
      <label>默认分类<select value={source.categoryId} onChange={(event) => setSource({ ...source, categoryId: event.target.value })}>{source.categoryId && !categories.some((entry) => entry.id === source.categoryId) && <option value={source.categoryId}>原分类：{source.categoryId}</option>}{categories.map((entry) => <option value={entry.id} key={entry.id}>{entry.label}</option>)}</select></label>
      {!platform && <label>来源地区<select value={source.region ?? 'global'} onChange={(event) => setSource({ ...source, region: event.target.value as 'cn' | 'global' })}><option value="cn">国内</option><option value="global">海外</option></select></label>}
      {!editing && <label className="news-admin-checkbox"><input type="checkbox" checked={source.enabled} onChange={(event) => setSource({ ...source, enabled: event.target.checked })} />保存后启用此来源</label>}
    </div>}
    <div className="news-admin-actions"><button type="button" disabled={busy} onClick={() => void run(async () => { const result = await verifyAdminNewsSource(sourceConfig()); if (!result.valid) throw new Error(result.error ?? '验证未通过'); return `验证通过，找到 ${result.sampleCount} 条样例`; }, '验证通过', 'none')}>试采集</button><button type="submit" disabled={busy}>{!editing && source.enabled ? '保存并启用' : '保存来源'}</button><button type="button" disabled={busy} onClick={() => {featureAction('news_admin','cancel','admin');setSourceEditorOpen(false);}}>取消</button></div>
  </form>;
  return <div className="news-page news-admin-page">
    <NewsMasthead title="情报管理" tabTitle="AI 情报管理 · Relay"><Link to="/news">返回简报</Link></NewsMasthead>
    <main className="news-main news-admin-main">
      <nav className="news-admin-nav" aria-label="情报管理分区">
        {ADMIN_SECTIONS.map(([id, label]) => <button key={id} type="button" aria-pressed={section === id} onClick={() => openSection(id)}>{label}</button>)}
      </nav>
      <div className="news-admin-workspace" ref={workspaceRef}>
      {message && <div className="news-admin-message news-admin-toast" role={failure ? 'alert' : 'status'}>
        {failure ? <FailureNotice error={failure} /> : <span>{message}</span>}
        <button type="button" aria-label="关闭操作提示" onClick={() => { setMessage(''); setFailure(null); }}>×</button>
      </div>}
      <div hidden={section !== 'sources'}>
        <dl className="news-admin-overview">
          <div><dt>启用来源</dt><dd>{summary.enabled}</dd></div>
          <div><dt>正在采集</dt><dd>{summary.active}</dd></div>
          <div><dt>累计入库</dt><dd>{summary.stored?.toLocaleString('zh-CN') ?? '—'}</dd></div>
        </dl>
      <section className="news-admin-section">
        <div className="news-admin-section-heading">
          <div><h2>采集来源</h2><span className="news-admin-subtitle">常用来源已预置。想跟踪其他网站或项目时，可以自行添加。</span></div>
          <button className="news-admin-primary" disabled={busy} onClick={() => { featureAction('news_admin', 'section', 'admin'); addSource(); }} type="button">添加其他来源</button>
        </div>
        <div className="news-admin-source-filters">
          <label>地区<select value={sourceView.region} onChange={(event) => updateSourceView('region', event.target.value as NewsSourceView['region'])}><option value="all">国内外</option><option value="cn">国内</option><option value="global">海外</option></select></label>
          <label>启用状态<select value={sourceView.enabled} onChange={(event) => updateSourceView('enabled', event.target.value as NewsSourceView['enabled'])}><option value="all">全部</option><option value="enabled">已启用</option><option value="disabled">已停用</option></select></label>
          <label>最近采集状态<select value={sourceView.collection} onChange={(event) => updateSourceView('collection', event.target.value as NewsSourceView['collection'])}>{NEWS_COLLECTION_STATES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>排序方式<select value={sourceView.sort} onChange={(event) => updateSourceView('sort', event.target.value as NewsSourceView['sort'])}>{NEWS_SOURCE_SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          {sourceView.sort !== 'default' && <label>排序方向<select value={sourceView.direction} onChange={(event) => updateSourceView('direction', event.target.value as NewsSourceView['direction'])}><option value="newest">最新在前</option><option value="oldest">最早在前</option></select></label>}
          <span>显示 {visibleSources.length} / {sources.length} 个来源</span>
        </div>
        {sourceEditorOpen && !editing && sourceEditor}
        <div className="news-admin-source-list">
          {visibleSources.map((entry) => <article key={entry.id} className="news-admin-collection-row">
            <div className="news-admin-collection-id">
              <h3>{entry.name}</h3>
              <p>{entry.region === 'cn' ? '国内' : '海外'} · {sourceKindLabels[entry.kind]} · {entry.manualOnly ? '手动采集' : `自动采集 · ${intervalLabel(entry.intervalMinutes)}`}</p>
              {sourcePlatform(entry.kind) && <>
                <div className="news-admin-keywords" aria-label="跟踪关键词">{sourceKeywords(entry).map((keyword) => <span key={keyword}>{keyword}</span>)}</div>
                <p>{entry.collectorAccountIds?.length ? `采集账号 · ${entry.collectorAccountIds.map((id) => {
                  const account = accounts?.find((value) => value.id === id);
                  return account ? `${account.name}${account.enabled ? '' : '（停用）'}` : '账号不可用';
                }).join('、')}` : entry.kind === 'wechat_search' ? '使用公开搜索' : '尚未绑定采集账号'}</p>
              </>}
            </div>
            <div className="news-admin-collection-health">
              <span className="news-admin-state" data-state={!entry.enabled ? 'off' : entry.activeRun ? 'running' : entry.state?.lastError ? 'error' : 'ready'}>
                {entry.enabled ? '已启用' : '已停用'}
              </span>
              {entry.activeRun && <span className="news-admin-source-running" role="status">{entry.enabled ? `正在${entry.activeRun.trigger === 'automatic' ? '自动' : '手动'}采集` : '正在停止采集'} · {displayTime(entry.activeRun.startedAt)}</span>}
              {collectionStatus(entry) === 'success' && <span className="news-admin-state" data-state="ready">
                上次采集完成{entry.state?.lastInsertedCount === 0 ? ' · 无新增' : entry.state?.lastInsertedCount != null ? ` · 新增 ${entry.state.lastInsertedCount} 条` : ''}
              </span>}
              {entry.state?.lastError && <small className="news-admin-source-error">
                {entry.state.lastInsertedCount == null ? '上次采集失败' : `上次采集中断 · 已新增 ${entry.state.lastInsertedCount} 条`} · {entry.state.lastError}
              </small>}
            </div>
            <dl className="news-admin-collection-data">
              <div><dt>添加时间</dt><dd>{displayTime(entry.addedAt)}</dd></div>
              <div><dt>配置更新</dt><dd>{displayTime(entry.updatedAt)}</dd></div>
              <div><dt>最近采集</dt><dd>{displayTime(entry.state?.lastCheckedAt)}</dd></div>
              <div><dt>最近文章发布</dt><dd>{displayTime(entry.latestPublishedAt)}</dd></div>
              <div><dt>累计入库</dt><dd>{entry.totalItemCount} 条</dd></div>
            </dl>
            <div className="news-admin-actions">
              <button type="button" disabled={busy} onClick={() => void run(() => setAdminNewsSourceEnabled(entry.id, !entry.enabled), entry.enabled ? '来源已停用' : '来源已启用', 'sources')}>{entry.enabled ? '停用' : '启用'}</button>
              <button type="button" disabled={busy} aria-expanded={sourceEditorOpen && editing && source.id === entry.id}
                onClick={() => { featureAction('news_admin', 'section', 'admin'); selectSource(entry); }}>{sourcePlatform(entry.kind) ? '关键词与账号' : '编辑'}</button>
              <button type="button" disabled={busy || !entry.enabled || Boolean(entry.activeRun)} onClick={() => void refreshSource(entry)}>立即采集</button>
            </div>
            {sourceEditorOpen && editing && source.id === entry.id && <div className="news-admin-inline-editor">{sourceEditor}</div>}
          </article>)}
          {!visibleSources.length && <p className="news-admin-empty">没有符合筛选条件的来源</p>}
        </div>
      </section>
      </div>
      <div hidden={section !== 'accounts'}>
      {accounts ? <NewsCollectorAccounts accounts={accounts} sources={sources} busy={busy}
        save={(input, onSuccess) => void run(() => saveNewsCollectorAccount(input), '账号设置已保存', 'sources', onSuccess)}
        openLogin={(id) => void run(() => openNewsCollectorLogin(id), '已在 Relay 主机打开登录窗口。看到搜索结果后可点「结束登录」。', 'sources')}
        closeLogin={(id) => void run(() => closeNewsCollectorLogin(id), '专用 Edge 已释放，可以重新采集。', 'sources')} /> : <p className="news-message">暂未读取到采集账号信息。</p>}
      </div>
      <div hidden={section !== 'content'}>
      <section className="news-admin-section">
        <div className="news-admin-section-heading"><h2>资讯维护</h2><span className="news-admin-subtitle">已加载 {recent.length} 条</span></div>
        <p>默认查看近 7 天的待维护资讯。处理或确认后可在「已维护」中找到原文。</p>
        <div className="news-view-tabs news-admin-review-tabs" role="group" aria-label="资讯维护进度">
          {([['pending', '待维护'], ['reviewed', '已维护'], ['all', '全部']] as const).map(([value, label]) =>
            <button key={value} type="button" aria-pressed={contentQuery.review === value} onClick={() => updateContentQuery('review', value)}>{label}</button>)}
        </div>
        <form className="news-search news-admin-content-search" onSubmit={(event) => { event.preventDefault(); updateContentQuery('q', contentSearch.trim() || undefined); }}>
          <input aria-label="搜索已入库资讯" placeholder="搜索标题或摘要" value={contentSearch} onChange={(event) => setContentSearch(event.target.value)} maxLength={120} />
          <button type="submit">搜索</button>
        </form>
        <div className="news-admin-source-filters">
          <label>发布时间范围<select value={contentQuery.days} onChange={(event) => updateContentQuery('days', event.target.value as NewsMaintenanceQuery['days'])}><option value="1">近 24 小时</option><option value="7">近 7 天</option><option value="30">近 30 天</option><option value="all">全部时间</option></select></label>
          <label>资讯来源<select value={contentQuery.source ?? ''} onChange={(event) => updateContentQuery('source', event.target.value || undefined)}><option value="">全部来源</option>{contentSources.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>
          <label>内容状态<select value={contentQuery.status} onChange={(event) => updateContentQuery('status', event.target.value as NewsMaintenanceQuery['status'])}><option value="all">全部</option><option value="hidden">已隐藏</option><option value="corrected">已修正</option></select></label>
          <label>排序时间<select value={contentQuery.date} onChange={(event) => updateContentQuery('date', event.target.value as NewsMaintenanceQuery['date'])}><option value="published">发布时间</option><option value="ingested">首次入库时间</option></select></label>
          <label>排序方向<select value={contentQuery.direction} onChange={(event) => updateContentQuery('direction', event.target.value as NewsMaintenanceQuery['direction'])}><option value="newest">最新在前</option><option value="oldest">最早在前</option></select></label>
        </div>
        {contentError && <div role="alert" className="news-admin-message"><FailureNotice error={contentError} /></div>}
        {eventTarget && <div className="news-admin-message" role="status">
          将其他资讯并入「{eventTarget.title}」所在事件。
          <button type="button" onClick={() => { featureAction('news_admin', 'cancel', 'admin'); setEventTarget(null); }}>取消合并选择</button>
        </div>}
        {!recent.length && !contentError && <p className="news-admin-empty" role="status">{contentLoading ? '正在加载资讯…' : contentQuery.review === 'pending' ? '当前筛选范围内没有待维护资讯。' : '没有符合筛选条件的资讯。'}</p>}
        <div className="news-admin-source-list">
          {recent.map((item) => {
            const editor = correctionEditor?.itemId === item.id ? correctionEditor : null;
            const currentFields = {
              categoryId: item.correction?.categoryId ?? item.categoryId,
              topicIds: item.correction?.topicIds ?? item.topicIds,
              entityIds: item.correction?.entityIds ?? item.entityIds ?? [],
              relatedEntityIds: item.correction?.relatedEntityIds ?? item.relatedEntityIds ?? [],
              eventTypeId: item.correction?.eventTypeId === undefined ? item.eventTypeId ?? null : item.correction.eventTypeId,
            };
            const changedFields = editor ? Object.fromEntries(Object.entries(currentFields)
              .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(editor[key as keyof typeof currentFields]))
              .map(([key]) => [key, editor[key as keyof typeof currentFields]])) : {};
            return <div className="news-admin-source" key={item.id}>
              <div><strong><a className="news-admin-original-link" href={item.url} target="_blank" rel="noopener noreferrer" onClick={() => featureAction('news_admin', 'open_external', 'admin')}>{item.title}</a></strong>
                <small>{item.sourceName} · {categories.find((entry) => entry.id === (item.correction?.categoryId ?? item.categoryId))?.label ?? item.categoryId}{item.correction?.hidden ? ' · 已隐藏' : ''}{item.reviewed && contentQuery.review === 'all' ? ' · 已维护' : ''}</small>
                <small>发布时间 {item.timeIsFallback ? '来源未提供' : displayTime(item.publishedAt)} · 首次入库 {displayTime(item.firstFetchedAt)}</small></div>
              <div className="news-admin-actions">
                <button type="button" disabled={busy} onClick={() => void run(
                  () => setAdminNewsItemReviewed(item.id, item.publishedAt, !item.reviewed),
                  item.reviewed ? '已移回待维护' : '已完成维护',
                )}>{item.reviewed ? '移回待维护' : '标记已维护'}</button>
                <button type="button" disabled={busy} onClick={() => void run(() => saveAdminNewsCorrection(item.id, { ...(item.correction ?? {}), hidden: !item.correction?.hidden }), item.correction?.hidden ? '已恢复资讯' : '已隐藏资讯')}>{item.correction?.hidden ? '恢复' : '隐藏'}</button>
                <button type="button" disabled={busy} onClick={() => { featureAction('news_admin', 'section', 'admin'); setCorrectionEditor({ itemId: item.id, ...currentFields }); }}>编辑分类与标签</button>
                {eventTarget?.id !== item.id && (eventTarget
                  ? <button type="button" disabled={busy} onClick={() => void run(() => saveAdminNewsEvent(item, eventTarget), '已合并事件', 'all', () => setEventTarget(null))}>并入所选事件</button>
                  : <button type="button" disabled={busy} onClick={() => { featureAction('news_admin', 'section', 'admin'); setEventTarget(item); }}>选为合并目标</button>)}
                <button type="button" disabled={busy} onClick={() => void run(() => saveAdminNewsEvent(item, null), '已设为独立事件')}>设为独立事件</button>
              </div>
              {editor && <div className="news-admin-correction-editor">
                <label>分类<select value={editor.categoryId} onChange={(event) => setCorrectionEditor({ ...editor, categoryId: event.target.value })}>
                  {!categories.some((entry) => entry.id === editor.categoryId) && <option value={editor.categoryId}>{editor.categoryId}</option>}
                  {categories.map((entry) => <option value={entry.id} key={entry.id}>{entry.label}</option>)}
                </select></label>
                <label>事件类型<select value={editor.eventTypeId ?? ''} onChange={(event) => setCorrectionEditor({ ...editor, eventTypeId: event.target.value || null })}>
                  <option value="">未判定</option>
                  {editor.eventTypeId && !EVENT_TYPES.some(([id]) => id === editor.eventTypeId) && <option value={editor.eventTypeId}>{editor.eventTypeId}</option>}
                  {EVENT_TYPES.slice(1).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
                </select></label>
                {([['话题', 'topicIds', TOPICS], ['主要主体', 'entityIds', ENTITIES], ['相关主体', 'relatedEntityIds', ENTITIES]] as const).map(([label, field, vocabulary]) => {
                  const options = new Map<string, string>(vocabulary.slice(1));
                  for (const id of editor[field]) if (!options.has(id)) options.set(id, id);
                  const opposite = field === 'entityIds' ? 'relatedEntityIds' : 'entityIds';
                  return <fieldset key={field}><legend>{label}</legend><div className="news-admin-topic-options">
                    {[...options].map(([id, name]) => <label key={id}><input type="checkbox" checked={editor[field].includes(id)}
                      onChange={(event) => setCorrectionEditor({ ...editor,
                        ...(event.target.checked && field !== 'topicIds' ? { [opposite]: editor[opposite].filter((value) => value !== id) } : {}),
                        [field]: event.target.checked ? [...editor[field], id] : editor[field].filter((value) => value !== id),
                      })} />{name}</label>)}
                  </div></fieldset>;
                })}
                <div className="news-admin-actions"><button type="button" disabled={busy || !Object.keys(changedFields).length}
                  onClick={() => void run(() => saveAdminNewsCorrection(item.id, { ...(item.correction ?? {}), hidden: Boolean(item.correction?.hidden), ...changedFields }), '资讯标签已修正', 'all', () => setCorrectionEditor(null))}>保存修正</button>
                  <button type="button" onClick={() => { featureAction('news_admin', 'cancel', 'admin'); setCorrectionEditor(null); }}>取消</button></div>
              </div>}
            </div>;
          })}
        </div>
        {contentCursor && <button type="button" className="news-admin-load-more" disabled={contentLoading} onClick={() => void loadMoreContent()}>{contentLoading ? '正在加载…' : '加载更多'}</button>}
      </section>
      <details className="news-admin-section news-admin-disclosure" onToggle={(event) => { if (event.currentTarget.open) featureAction('news_admin', 'section', 'admin'); }}>
        <summary><span className="news-admin-disclosure-title">单条原帖补录（可选）</span><span>公众号 · 小红书 · 抖音 · 快手 · 微博</span></summary>
        <div className="news-admin-disclosure-body">
          <p>手动收录单条内容，保留作者与原帖链接。</p>
          <form className="news-admin-form" onSubmit={socialSubmit}>
            <div className="news-admin-grid">
              <label>平台<select value={social.platform} onChange={(event) => setSocial({ ...social, platform: event.target.value as NewsSocialItemInput['platform'] })}><option value="wechat">微信公众号</option><option value="xiaohongshu">小红书</option><option value="douyin">抖音</option><option value="kuaishou">快手</option><option value="weibo">微博</option></select></label>
              <label>作者 / 账号<input value={social.author} maxLength={120} required onChange={(event) => setSocial({ ...social, author: event.target.value })}  enterKeyHint="done" /></label>
              <label className="wide">公开原帖链接<input type="url" value={social.url} maxLength={2048} required placeholder="https://..." onChange={(event) => setSocial({ ...social, url: event.target.value })}  enterKeyHint="done" /></label>
              <label className="wide">标题<input value={social.title} maxLength={300} required onChange={(event) => setSocial({ ...social, title: event.target.value })}  enterKeyHint="done" /></label>
              <label className="wide">简述（可选）<textarea value={social.description} maxLength={1000} rows={2} onChange={(event) => setSocial({ ...social, description: event.target.value })}  enterKeyHint="done" /></label>
              <label>原帖发布时间<input type="datetime-local" value={social.publishedAt} required onChange={(event) => setSocial({ ...social, publishedAt: event.target.value })} /></label>
            </div>
            <div className="news-admin-actions"><button type="submit" disabled={busy}>收录原帖</button></div>
          </form>
        </div>
      </details>
      </div>
      <div hidden={section !== 'rules'}>
      <section className="news-admin-section">
        <h2>全站过滤</h2><p>每行一项。规则对历史和新资讯立即生效；预览只看最近 7 天。</p>
        <div className="news-admin-grid">{POLICY_FIELDS.map(([field, label]) => <label key={field}>{label}<textarea rows={5} disabled={busy} value={policy[field]} onChange={(event) => policyField(field, event.target.value)} enterKeyHint="enter" /></label>)}</div>
        <div className="news-admin-actions"><button type="button" disabled={busy} onClick={() => void run(async () => { setPreview(await previewAdminNewsPolicy(policyPayload())); }, '预览已更新', 'none')}>预览命中</button><button type="button" disabled={busy} onClick={() => void run(() => saveAdminNewsPolicy(policyPayload()), '全站规则已保存')}>保存规则</button></div>
        {preview && <div className="news-admin-preview news-admin-policy-results"><strong>{preview.capped ? '已找到' : '命中'} {preview.matches.length} 条{preview.capped ? '，预览范围已达上限' : ''}</strong>{preview.matches.map((entry) => <div key={entry.id}>{entry.title} <small>{entry.reason}</small></div>)}</div>}
      </section>
      <details className="news-admin-section news-admin-disclosure" onToggle={(event) => { if (event.currentTarget.open) featureAction('news_admin', 'section', 'admin'); }}><summary><span className="news-admin-disclosure-title">分类词表</span><span>{categories.length} 个分类</span></summary><div className="news-admin-disclosure-body">
        <div className="news-admin-categories">{categories.map((entry) => <button type="button" key={entry.id} onClick={() => { setCategoryId(entry.id); setCategoryLabel(entry.label); }}>{entry.label}</button>)}<button type="button" onClick={() => { setCategoryId(`category_${crypto.randomUUID().replace(/-/g, '')}`); setCategoryLabel(''); }}>新增分类</button></div>
        {categoryId && <div className="news-admin-category-editor"><label>分类名称<input value={categoryLabel} onChange={(event) => setCategoryLabel(event.target.value)} enterKeyHint="done" placeholder="例如：研究" /></label><button type="button" disabled={busy || !categoryLabel.trim()} onClick={() => void run(() => saveAdminNewsCategory(categoryId, categoryLabel.trim()), '分类已保存', 'all', () => { setCategoryId(''); setCategoryLabel(''); })}>保存分类</button></div>}
      </div></details>
      </div>
      <div hidden={section !== 'runtime'}>
        <section className="news-admin-section">
          <div className="news-admin-section-heading">
            <h2>资讯存储</h2>
            <button type="button" aria-expanded={storageOpen} onClick={() => { if (!storageOpen) featureAction('news_admin', 'section', 'admin'); setStorageOpen(!storageOpen); }}>{storageOpen ? '收起详情' : '查看详情'}</button>
          </div>
          {storageOpen && <dl className="news-admin-overview">
            <div><dt>数据版本</dt><dd>{stats?.status.version ?? '—'}</dd></div>
            <div><dt>历史月份</dt><dd>{stats?.storage.shardCount ?? '—'}</dd></div>
            <div><dt>资讯占用</dt><dd>{stats ? `${(stats.storage.bytes / 1024 ** 2).toFixed(1)} MiB` : '—'}</dd></div>
            <div><dt>磁盘可用</dt><dd>{stats?.storage.freeBytes == null ? '—' : `${(stats.storage.freeBytes / 1024 ** 3).toFixed(1)} GiB`}</dd></div>
          </dl>}
        </section>
      <section className="news-admin-section"><h2>最近操作</h2><div className="news-admin-audit">
        {stats?.audit.map((entry, index) => {
          const operation = describeNewsAudit(entry, { sources, accounts: accounts ?? [], items: recent, categories });
          return <article key={`${entry.at}-${index}`}>
            <div><strong>{operation.title}</strong>{operation.target && <p>{operation.target}</p>}{operation.detail && <small>{operation.detail}</small>}</div>
            <span className="news-admin-state" data-state={operation.result === '未受理' ? 'error' : 'ready'}>{operation.result}</span>
            <small>{entry.actorId === user?.id ? '你' : '管理员'} · {displayTime(entry.at)}</small>
          </article>;
        })}
        {stats?.audit.length === 0 && <p className="news-admin-empty">暂无操作记录。</p>}
      </div></section>
      </div>
      </div>
    </main>
  </div>;
}
