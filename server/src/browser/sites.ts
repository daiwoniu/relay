import type { BrowserBlocker } from './handoff-guidance.js';
import { wechatOfficialAccountSite } from '../integrations/wechat-official-account/browser-site.js';

export interface BrowserSiteProfile {
  directory: string;
  allowsNavigation(url: URL): boolean;
  landingPath: string;
  authenticatedPathPrefix: string;
}

export interface BrowserSiteAdapter {
  origin: string;
  aliases: readonly string[];
  loginQrSelector?: string;
  profile?: BrowserSiteProfile;
  handoffActions?: Partial<Record<BrowserBlocker, string>>;
}

const sites: readonly BrowserSiteAdapter[] = [wechatOfficialAccountSite];

export function findBrowserSite(origin: string): BrowserSiteAdapter | undefined {
  return sites.find(site => site.origin === origin);
}

export function browserSiteTargetFromMessage(content: string): string | undefined {
  const site = sites.find(site => site.aliases.some(alias => content.includes(alias)));
  return site ? `${site.origin}/` : undefined;
}
