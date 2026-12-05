import { useState } from 'react';
import type { NewsCollectorAccount, NewsCollectorAccountInput } from '../../api/news';
import { formatDateTime } from '../../utils/date-display.ts';
import { featureAction } from '../../analytics/features';
import type { NewsAdminSourceDto } from '../../generated/relay-contracts';

const statusLabels: Record<NewsCollectorAccount['status'], string> = {
  unchecked: '待采集确认', ready: '可采集', login_required: '需要重新登录', access_restricted: '需要安全验证',
  profile_missing: '尚未登录', browser_unavailable: '暂时无法使用',
};
const loginLabels = { open: '登录窗口打开', background: '专用 Edge 后台占用', checking: '正在检查登录窗口' };
export const collectorPlatformLabels = { wechat: '微信公众号', xiaohongshu: '小红书', kuaishou: '快手', douyin: '抖音' };

type Props = {
  accounts: NewsCollectorAccount[];
  sources: NewsAdminSourceDto[];
  busy: boolean;
  save: (input: NewsCollectorAccountInput, onSuccess?: () => void) => void;
  openLogin: (id: string) => void;
  closeLogin: (id: string) => void;
};

function config(account: NewsCollectorAccount): NewsCollectorAccountInput {
  return { id: account.id, name: account.name, enabled: account.enabled, platform: account.platform };
}

export function NewsCollectorAccounts({ accounts, sources, busy, save, openLogin, closeLogin }: Props) {
  const [draft, setDraft] = useState<NewsCollectorAccountInput | null>(null);
  const needsAttention = accounts.filter((account) => account.enabled && !['ready', 'unchecked'].includes(account.status)).length;
  const editing = Boolean(draft && accounts.some((account) => account.id === draft.id));
  return <section className="news-admin-section">
    <div className="news-admin-section-heading"><div><h2>采集账号</h2><span className="news-admin-subtitle">{needsAttention ? `${needsAttention} 个需要处理` : `${accounts.length} 个账号`}</span></div>
      <button className="news-admin-primary" type="button" disabled={busy} onClick={() => { featureAction('news_admin', 'section', 'admin'); setDraft({ id: crypto.randomUUID(), name: '', enabled: true }); }}>添加账号</button>
    </div>
    <p>给账号起个备注名，保存后点「打开登录窗口」。在运行 Relay 的电脑上看到搜索结果后，可回到这里点「结束登录」，释放账号用于采集。</p>
      {draft && <form className="news-admin-form" onSubmit={(event) => { event.preventDefault(); save({ ...draft, name: draft.name.trim() }, () => setDraft(null)); }}>
        <h3>{editing ? '编辑账号备注' : '添加采集账号'}</h3>
        <div className="news-admin-grid">
          {!editing && <label>平台<select value={draft.platform ?? 'wechat'} onChange={(event) => setDraft({
            ...draft, platform: event.target.value as NewsCollectorAccountInput['platform'],
          })}>{Object.entries(collectorPlatformLabels).map(([platform, label]) => <option key={platform} value={platform}>{label}</option>)}</select></label>}
          <label>账号备注<input required maxLength={60} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
        </div>
        <div className="news-admin-actions"><button type="submit" disabled={busy}>保存账号</button><button type="button" onClick={() => { featureAction('news_admin', 'cancel', 'admin'); setDraft(null); }}>取消</button></div>
      </form>}
      <div className="news-admin-source-list news-admin-account-list">
        {accounts.map((account) => {
          const linkedSources = sources.filter((source) => source.collectorAccountIds?.includes(account.id));
          return <div className="news-admin-source" key={account.id}>
          <div><strong>{account.name}</strong><span>{collectorPlatformLabels[account.platform ?? 'wechat']} · {account.enabled ? '已启用' : '已停用'} · {account.loginWindow ? loginLabels[account.loginWindow] : statusLabels[account.status]}</span>
            {account.attentionKeyword && !['ready', 'unchecked'].includes(account.status) && <span>需要检查的关键词 · {account.attentionKeyword}</span>}
            <span>{linkedSources.length ? `用于 ${linkedSources.map((source) => `${source.name}${source.enabled ? '' : '（停用）'}`).join('、')}` : '尚未绑定采集来源'}</span>
            <small>最近使用 {account.lastUsedAt == null ? '—' : formatDateTime(account.lastUsedAt, { seconds: true })}</small></div>
          <div className="news-admin-actions">
            {account.loginWindow
              ? <button type="button" disabled={busy} onClick={() => closeLogin(account.id)}>结束登录</button>
              : <button type="button" disabled={busy} onClick={() => openLogin(account.id)}>打开登录窗口</button>}
            <button type="button" disabled={busy} onClick={() => { featureAction('news_admin', 'section', 'admin'); setDraft(config(account)); }}>编辑备注</button>
            <button type="button" disabled={busy} onClick={() => save({ ...config(account), enabled: !account.enabled })}>{account.enabled ? '停用' : '启用'}</button>
          </div>
        </div>;
        })}
        {!accounts.length && <p className="news-admin-empty">尚未配置采集账号。</p>}
      </div>
  </section>;
}
