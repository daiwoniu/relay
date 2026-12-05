import { lstat, mkdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { CollectionError, withEdge } from '../../../../scripts/social-collector/edge.mjs';
import { collectDouyin, collectKuaishou, collectXiaohongshu } from '../../../../scripts/social-collector/sources.mjs';
import type { FetchSourceOptions } from './fetch-source.js';
import type { NewsSource, SourceCandidate, SourceFetchResult } from './source-types.js';
import { parseWechatCandidates, wechatKeywordSources } from './wechat-search.js';
import { WechatSearchError, wechatSearchUrl } from './wechat-search-parser.js';
import { windowsLoginWindow, type LoginWindow, type LoginWindowProcess, type LoginWindowState } from './wechat-login-window.js';
import { keywordPlatform, keywordPlatformNames, keywordPlatforms, platformSearchUrl } from './keyword-platforms.js';
import { xiaohongshuKeywords, xiaohongshuPublishedAt } from './xiaohongshu.js';

export const WechatAccountInput = z.object({
  id: z.string().regex(/^[a-z0-9-]{2,64}$/),
  name: z.string().trim().min(1).max(60),
  profile: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional(),
  platform: z.enum(keywordPlatforms).optional(),
  enabled: z.boolean(),
  reset: z.boolean().optional(),
}).strict();

type AccountStatus = 'unchecked' | 'ready' | 'login_required' | 'access_restricted' | 'profile_missing' | 'browser_unavailable';
export type WechatCollectorAccount = Omit<z.infer<typeof WechatAccountInput>, 'reset'> & {
  profile: string;
  status: AccountStatus;
  lastUsedAt: number | null;
  attentionKeyword?: string;
};
type AccountRepository = {
  getCollectorAccounts(): WechatCollectorAccount[];
  saveCollectorAccounts(accounts: WechatCollectorAccount[]): void;
};
type AccountSearchResult = {
  candidates: SourceCandidate[];
  interruption?: { keyword: string; remainingKeywords: string[]; error: WechatSearchError | CollectionError };
};
type ReadAccountPage = (profile: string, source: NewsSource, signal: AbortSignal) => Promise<AccountSearchResult>;
type LoginSession = { folder?: string; browser?: LoginWindowProcess; state: LoginWindowState; closing?: boolean; checkedAt?: number };
const edgePath = () => join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
const browserRetryDelay = 15 * 60_000;

export async function searchAccountKeywords(source: NewsSource, read: (query: NewsSource) => Promise<SourceCandidate[]>): Promise<AccountSearchResult> {
  const candidates = new Map<string, SourceCandidate>();
  const queries = wechatKeywordSources(source);
  for (const [index, query] of queries.entries()) {
    try {
      for (const row of await read(query)) candidates.set(row.rawUrl, row);
    } catch (error) {
      if (!(error instanceof WechatSearchError)) throw error;
      const keyword = new URL(query.url).searchParams.get('query') ?? '';
      const remainingKeywords = queries.slice(index + 1).map(({ url }) => new URL(url).searchParams.get('query') ?? '').filter(Boolean);
      return { candidates: [...candidates.values()], interruption: { keyword, remainingKeywords, error } };
    }
  }
  return { candidates: [...candidates.values()] };
}

async function resolveProfile(root: string, profile: string): Promise<string> {
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(profile)) throw new Error('无效的登录配置');
  const folder = join(root, profile);
  const [rootInfo, folderInfo, resolved, resolvedRoot] = await Promise.all([lstat(root), lstat(folder), realpath(folder), realpath(root)]);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !folderInfo.isDirectory() || folderInfo.isSymbolicLink()
    || dirname(resolved) !== resolvedRoot) throw new Error('无效的登录配置');
  return resolved;
}

async function readAccountPage(root: string, profile: string, source: NewsSource, signal: AbortSignal) {
  let folder: string;
  try {
    folder = await resolveProfile(root, profile);
    const state = await lstat(join(folder, 'Local State'));
    if (!state.isFile() || state.isSymbolicLink()) throw new Error();
  } catch {
    throw new CollectionError('profile_missing', '专用 Edge 配置尚未登录或不存在');
  }
  return withEdge({ edgePath: edgePath(), profile: folder, signal }, async (browser): Promise<AccountSearchResult> => {
    const platform = keywordPlatform(source.kind);
    if (platform && platform !== 'wechat') {
      const candidates = new Map<string, SourceCandidate>();
      const keywords = platform === 'xiaohongshu' ? xiaohongshuKeywords(source.keywords ?? []) : source.keywords ?? [];
      const missedKeywords: string[] = [];
      for (const [index, keyword] of keywords.entries()) {
        try {
          signal.throwIfAborted();
          const result = await browser.withTab((tab) => {
            switch (platform) {
              case 'xiaohongshu': return collectXiaohongshu(tab, keyword, 1, signal, Math.floor(10 / keywords.length));
              case 'kuaishou': return collectKuaishou(tab, keyword, signal);
              case 'douyin': return collectDouyin(tab, keyword, signal);
            }
          });
          const observedAt = Date.now();
          const items = platform === 'xiaohongshu' ? result.items.slice(0, Math.floor(100 / keywords.length)) : result.items;
          for (const item of items) {
            if (!item.title) continue;
            const publishedAt = item.publishedAt ?? (platform === 'xiaohongshu' ? xiaohongshuPublishedAt(item.publishedLabel, observedAt) : null);
            const previous = candidates.get(item.url);
            if (previous) {
              if (!previous.description && item.description) {
                previous.description = item.description;
                previous.title = item.title;
              }
              previous.rawPublishedAt ??= publishedAt;
              previous.originalPublisher ??= item.author;
              if (item.snapshot && (!previous.snapshot || previous.snapshot.partial && !item.snapshot.partial)) previous.snapshot = item.snapshot;
              continue;
            }
            candidates.set(item.url, { sourceId: source.id, rawUrl: item.url, baseUrl: source.url, title: item.title,
              description: item.description ?? null, rawPublishedAt: publishedAt, originalPublisher: item.author, snapshot: item.snapshot });
          }
          if (result.incomplete) throw new CollectionError(result.interruptionStatus ?? 'source_unavailable', result.warning ?? '部分搜索结果暂不可用');
        } catch (error) {
          if (!(error instanceof CollectionError)) throw error;
          if (platform === 'xiaohongshu' && error.status === 'source_unavailable') {
            missedKeywords.push(keyword);
            continue;
          }
          return { candidates: [...candidates.values()], interruption: { keyword, remainingKeywords: keywords.slice(index + 1), error } };
        }
      }
      if (missedKeywords.length) return { candidates: [...candidates.values()], interruption: {
        keyword: '', remainingKeywords: [], error: new CollectionError('source_unavailable', `部分关键词未完整采集：${missedKeywords.join('、')}`),
      } };
      return { candidates: [...candidates.values()] };
    }
    return searchAccountKeywords(source, (query) => browser.withTab(async (tab) => {
        const keyword = new URL(query.url).searchParams.get('query');
        if (!keyword) throw new WechatSearchError('source_unavailable', '来源缺少搜索关键词');
        await tab.call('Page.navigate', { url: wechatSearchUrl(keyword).href });
        let unknown: unknown;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await sleep(650, undefined, { signal });
          const html = await tab.evaluate(() => location.hostname === 'www.sogou.com'
            ? document.documentElement?.outerHTML.slice(0, 2 * 1024 * 1024)
            : null);
          if (!html) continue;
          try { return parseWechatCandidates(html, query); }
          catch (error) {
            if (error instanceof WechatSearchError && error.status !== 'source_unavailable') throw error;
            unknown = error;
          }
        }
        throw unknown ?? new WechatSearchError('source_unavailable', '搜狗未返回可采集的文章页面');
    }));
  });
}

const empty = { candidates: [], etag: null, lastModified: null };

export class WechatAccounts {
  private readonly activeProfiles = new Set<string>();
  private readonly loginSessions = new Map<string, LoginSession>();

  constructor(private readonly repository: AccountRepository, private readonly root: string,
    private readonly readPage: ReadAccountPage = (profile, source, signal) => readAccountPage(root, profile, source, signal),
    private readonly loginWindow: LoginWindow = windowsLoginWindow) {}

  list() { return this.repository.getCollectorAccounts(); }

  async listForAdmin() {
    await Promise.all([...this.loginSessions].map(async ([profile, session]) => {
      if (!session.folder || !session.browser || session.closing || Date.now() - (session.checkedAt ?? 0) < 2500) return;
      session.checkedAt = Date.now();
      try {
        const state = await this.loginWindow.check(edgePath(), session.folder, session.browser);
        if (this.loginSessions.get(profile) !== session || session.closing) return;
        if (state === 'closed') this.loginSessions.delete(profile);
        else session.state = state;
      } catch { session.state = 'checking'; }
    }));
    return this.list().map((account) => ({ ...account, loginWindow: this.loginSessions.get(account.profile)?.state }));
  }

  private isBusy(profile: string) {
    return this.activeProfiles.has(profile) || this.loginSessions.has(profile);
  }

  private enabledFor(source: NewsSource) {
    const platform = keywordPlatform(source.kind);
    return this.list().filter((entry) => entry.enabled && (entry.platform ?? 'wechat') === platform
      && (!source.collectorAccountIds ? platform === 'wechat' : source.collectorAccountIds.includes(entry.id)));
  }

  private isReady(account: WechatCollectorAccount) {
    return account.status === 'unchecked' || account.status === 'ready'
      || (account.status === 'browser_unavailable' && Date.now() >= (account.lastUsedAt ?? 0) + browserRetryDelay);
  }

  private waitReason(accounts: WechatCollectorAccount[]) {
    if (accounts.some((account) => this.isReady(account) && !this.isBusy(account.profile))) return undefined;
    if (accounts.some((account) => this.loginSessions.has(account.profile))) return '登录窗口占用采集账号，请在采集账号中点「结束登录」';
    if (accounts.some((account) => this.activeProfiles.has(account.profile))) return '账号正在为另一来源采集，请稍后再试';
    const restricted = accounts.find((account) => account.status === 'access_restricted' || account.status === 'login_required');
    if (restricted) {
      const name = restricted.platform && restricted.platform !== 'wechat' ? keywordPlatformNames[restricted.platform] : '搜狗';
      const reason = restricted.status === 'access_restricted' ? `${name}要求安全验证` : `${name}要求重新登录`;
      const keyword = restricted.attentionKeyword ? `关键词「${restricted.attentionKeyword}」· ` : '';
      return `${keyword}${reason}，请在采集账号中打开登录窗口`;
    }
    if (accounts.some((account) => account.status === 'browser_unavailable')) return '专用浏览器暂不可用，冷却后将自动重试';
    if (accounts.some((account) => account.status === 'profile_missing')) return '缺少专用浏览器登录配置，请在采集账号中打开登录窗口';
    return undefined;
  }

  temporarilyBlocked(source: NewsSource): string | undefined {
    return keywordPlatform(source.kind) ? this.waitReason(this.enabledFor(source)) : undefined;
  }

  save(input: z.infer<typeof WechatAccountInput>): WechatCollectorAccount {
    const accounts = this.list();
    const current = accounts.find((account) => account.id === input.id);
    const platform = input.platform ?? current?.platform ?? 'wechat';
    if (current && platform !== (current.platform ?? 'wechat')) throw new RangeError('采集账号的平台不可修改');
    const profile = input.profile ?? current?.profile ?? `${platform}-${createHash('sha256').update(input.id).digest('hex').slice(0, 24)}`;
    if (!current && accounts.length >= 12) throw new RangeError('最多配置 12 个采集账号');
    if (accounts.some((account) => account.id !== input.id && account.profile === profile)) throw new RangeError('该浏览器配置已被其他账号使用');
    const sameProfile = current && current.profile === profile;
    if (current && (!sameProfile || input.reset) && this.isBusy(current.profile)) throw new RangeError('账号正在采集或登录，请稍后重试');
    const account: WechatCollectorAccount = {
      id: input.id, name: input.name, profile, enabled: input.enabled,
      ...(platform === 'wechat' ? {} : { platform }),
      status: sameProfile && !input.reset ? current.status : 'unchecked',
      lastUsedAt: sameProfile && !input.reset ? current.lastUsedAt : null,
      attentionKeyword: sameProfile && !input.reset ? current.attentionKeyword : undefined,
    };
    this.repository.saveCollectorAccounts(current ? accounts.map((entry) => entry.id === account.id ? account : entry) : [...accounts, account]);
    return account;
  }

  async openLogin(id: string): Promise<WechatCollectorAccount> {
    const account = this.list().find((entry) => entry.id === id);
    if (!account) throw new RangeError('采集账号不存在');
    if (this.loginWindow === windowsLoginWindow && process.platform !== 'win32') throw new RangeError('请在支持 Edge 登录窗口的 Windows 主机配置采集账号');
    if (this.isBusy(account.profile)) throw new RangeError('账号正在采集或登录，请稍后重试');
    const session: LoginSession = { state: 'checking' };
    this.loginSessions.set(account.profile, session);
    try {
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(account.profile)) throw new Error();
      await mkdir(this.root, { recursive: true });
      if ((await lstat(this.root)).isSymbolicLink()) throw new Error();
      await mkdir(join(this.root, account.profile), { recursive: true });
      session.folder = await resolveProfile(this.root, account.profile);
      session.browser = await this.loginWindow.open(edgePath(), session.folder,
        platformSearchUrl(account.platform ?? 'wechat', account.attentionKeyword || '具身智能').href);
      session.browser.onExit(() => {
        if (this.loginSessions.get(account.profile) === session && !session.closing) this.loginSessions.delete(account.profile);
      });
      this.update(account, account.lastUsedAt, 'unchecked', account.attentionKeyword);
      return { ...account, status: 'unchecked' };
    } catch {
      if (!session.browser) this.loginSessions.delete(account.profile);
      throw new RangeError('无法在 Relay 主机打开 Edge 登录窗口');
    }
  }

  async closeLogin(id: string): Promise<WechatCollectorAccount | null> {
    const account = this.list().find((entry) => entry.id === id);
    if (!account) throw new RangeError('采集账号不存在');
    const session = this.loginSessions.get(account.profile);
    if (!session) return null;
    if (!session.folder || !session.browser || session.closing) throw new RangeError('登录窗口正在打开或关闭，请稍后再试');
    session.closing = true;
    try {
      const state = await this.loginWindow.check(edgePath(), session.folder, session.browser, true);
      if (state !== 'closed') {
        session.state = state;
        throw new RangeError('登录窗口仍在运行，请在 Relay 主机关闭窗口后再试');
      }
      this.loginSessions.delete(account.profile);
      return account;
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new RangeError('无法确认专用 Edge 已关闭，请在 Relay 主机关闭窗口后再试');
    } finally {
      session.closing = false;
    }
  }

  async fetch(source: NewsSource, options: FetchSourceOptions): Promise<SourceFetchResult | null> {
    const platform = keywordPlatform(source.kind);
    if (!platform || !source.enabled) return null;
    const bound = source.collectorAccountIds;
    if (platform !== 'wechat' && !bound?.length) return { ...empty, status: 'failed', error: '请先在「关键词与账号」绑定对应平台的采集账号' };
    if (bound?.length === 0) return null;
    const enabled = this.enabledFor(source);
    if (!enabled.length && !bound?.length) return null;
    const chosen = enabled.filter((entry) => this.isReady(entry) && !this.isBusy(entry.profile))
      .sort((left, right) => (left.lastUsedAt ?? 0) - (right.lastUsedAt ?? 0) || left.id.localeCompare(right.id))[0];
    if (!chosen) {
      const reason = this.waitReason(enabled);
      return reason ? { ...empty, status: 'deferred', error: reason }
        : { ...empty, status: 'failed', error: '暂无可用的采集账号，请检查账号状态' };
    }
    options.signal.throwIfAborted();
    this.activeProfiles.add(chosen.profile);
    const at = Math.max(Date.now(), ...enabled.map((entry) => (entry.lastUsedAt ?? 0) + 1));
    try {
      this.update(chosen, at, chosen.status, chosen.attentionKeyword);
      const { candidates, interruption } = await this.readPage(chosen.profile, source, options.signal);
      options.signal.throwIfAborted();
      if (interruption) {
        const { keyword, remainingKeywords, error } = interruption;
        if (error.status === 'login_required' || error.status === 'access_restricted') this.update(chosen, at, error.status, keyword || undefined);
        const reason = error.status === 'login_required' ? '采集账号需要重新登录'
          : error.status === 'access_restricted' ? '采集账号需要安全验证' : error.message;
        const detail = keyword ? `关键词「${keyword}」· ${reason}` : reason;
        return { ...empty, status: 'failed', candidates, error: remainingKeywords.length
          ? `${detail}。未采集：${remainingKeywords.join('、')}` : detail };
      }
      this.update(chosen, at, 'ready');
      return { ...empty, status: 'ok', candidates };
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (error instanceof CollectionError && (error.status === 'profile_missing' || error.status === 'browser_unavailable')) {
        this.update(chosen, at, error.status);
        return { ...empty, status: 'failed', error: error.status === 'profile_missing'
          ? '缺少专用浏览器登录配置，请在采集账号中打开登录窗口'
          : '专用浏览器暂不可用，冷却后将自动重试' };
      }
      this.update(chosen, at, 'browser_unavailable');
      return { ...empty, status: 'failed', error: '专用浏览器暂不可用，冷却后将自动重试' };
    } finally {
      this.activeProfiles.delete(chosen.profile);
    }
  }

  private update(chosen: WechatCollectorAccount, at: number | null, status: AccountStatus, attentionKeyword?: string): void {
    const accounts = this.list();
    const current = accounts.find((entry) => entry.id === chosen.id);
    if (!current || current.profile !== chosen.profile) return;
    this.repository.saveCollectorAccounts(accounts.map((entry) => entry.id === chosen.id ? { ...entry, lastUsedAt: at, status, attentionKeyword } : entry));
  }
}
