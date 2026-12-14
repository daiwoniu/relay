import { appPageRoutes, type AnalyticsPage } from '../../../server/src/analytics/pages.ts';
import { getApprovalPageTitle } from '../notifications/attention-policy.ts';

export function browserTitle(page: AnalyticsPage | null | undefined, custom: string | undefined, count: number) {
  if (page === 'news') return 'AI 情报 · Relay';
  if (page === 'tools') return '工具集 · Relay';
  if (!page || !Object.prototype.hasOwnProperty.call(appPageRoutes, page) || page === 'public_share') return 'Relay';
  const label = page === 'chat' ? '' : page === 'news_admin' ? 'AI 情报管理'
    : appPageRoutes[page as keyof typeof appPageRoutes].label;
  const name = custom?.trim() || 'Relay';
  return getApprovalPageTitle(count, label ? `${label} · ${name}` : name);
}
