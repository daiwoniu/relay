import type { NewsAdminAuditRecord } from '../../api/news';

type AuditTargets = {
  sources: Array<{ id: string; name: string }>;
  accounts: Array<{ id: string; name: string }>;
  items: Array<{ id: string; title: string }>;
  categories?: Array<{ id: string; label: string }>;
};

export function describeNewsAudit(record: NewsAdminAuditRecord, targets: AuditTargets) {
  const data = record.payload && typeof record.payload === 'object' ? record.payload as Record<string, unknown> : {};
  const text = (key: string) => typeof data[key] === 'string' ? data[key] : undefined;
  const count = (key: string) => typeof data[key] === 'number' && Number.isFinite(data[key]) ? data[key] : undefined;
  const id = text('id');
  const change = text('change');
  switch (record.action) {
    case 'source.save': {
      const title = change === 'created' ? '新增采集来源' : change === 'enabled' ? '启用采集来源'
        : change === 'disabled' ? '停用采集来源' : data.keywordsChanged && data.accountsChanged ? '修改关键词和账号'
        : data.keywordsChanged ? '修改跟踪关键词' : data.accountsChanged ? '修改采集账号绑定' : '更新采集来源';
      const keywords = count('keywordCount');
      const accounts = count('accountCount');
      const detail = [
        keywords != null ? `${keywords} 个关键词` : null,
        accounts === 0 ? '公开搜索' : accounts != null ? `${accounts} 个采集账号` : null,
      ].filter(Boolean).join(' · ');
      return { title, target: text('name') ?? targets.sources.find((source) => source.id === id)?.name ?? '历史采集来源', detail, result: '已保存' };
    }
    case 'source.refresh': {
      const rejected = data.outcome === 'rejected';
      return { title: '手动发起采集', target: text('name') ?? targets.sources.find((source) => source.id === id)?.name ?? '历史采集来源',
        detail: rejected ? text('detail') ?? '请查看来源状态。' : undefined, result: rejected ? '未受理' : '已提交' };
    }
    case 'collector-account.save':
    case 'collector-account.login':
      return {
        title: record.action.endsWith('.login') ? '打开账号登录窗口'
          : change === 'created' ? '添加采集账号' : change === 'enabled' ? '启用采集账号'
          : change === 'disabled' ? '停用采集账号' : change === 'renamed' ? '修改账号备注' : '保存采集账号',
        target: text('name') ?? targets.accounts.find((account) => account.id === id)?.name ?? '历史采集账号',
        detail: typeof data.enabled === 'boolean' ? data.enabled ? '账号已启用' : '账号已停用' : undefined,
        result: record.action.endsWith('.login') ? '已打开' : '已保存',
      };
    case 'collector-account.login-close':
      return { title: '结束账号登录', target: text('name') ?? targets.accounts.find((account) => account.id === id)?.name ?? '历史采集账号', result: '已释放' };
    case 'social-item.add':
      return { title: '补录原帖', target: text('title') ?? targets.items.find((item) => item.id === id)?.title ?? '历史原帖', result: '已收录' };
    case 'item.review':
      return { title: data.reviewed === true ? '标记已维护' : '移回待维护',
        target: text('title') ?? targets.items.find((item) => item.id === text('itemId'))?.title ?? '历史资讯',
        result: '已保存' };
    case 'policy.save': {
      const ruleCount = (count('blockedDomains') ?? 0) + (count('blockedKeywords') ?? 0) + (count('blockedUrls') ?? 0);
      return { title: '保存全站过滤规则', target: '对所有读者生效', detail: `${ruleCount} 条屏蔽规则`, result: '已保存' };
    }
    case 'item.correct': {
      const correction = data.correction as { hidden?: boolean; categoryId?: string } | undefined;
      const title = change === 'hide' || (!change && correction?.hidden) ? '隐藏资讯' : change === 'restore' ? '恢复资讯'
        : change === 'category' ? '调整资讯分类' : change === 'topics' ? '调整资讯主题'
          : change === 'event_merge' ? '合并资讯事件' : change === 'event_split' ? '拆分资讯事件' : '修正资讯';
      return { title, target: targets.items.find((item) => item.id === text('itemId'))?.title ?? '历史资讯',
        detail: change === 'category' ? targets.categories?.find((category) => category.id === correction?.categoryId)?.label : undefined, result: '已保存' };
    }
    case 'category.save':
      return { title: '保存资讯分类', target: text('label') ?? targets.categories?.find((category) => category.id === id)?.label ?? '历史分类', result: '已保存' };
    default:
      return { title: '历史维护操作', target: '无可用详情', result: '已记录' };
  }
}
