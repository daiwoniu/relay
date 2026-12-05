import { wechatSearchUrl } from './wechat-search-parser.js';
import { browserSearchPlatforms, browserSearchUrl } from './browser-search-url.js';

export { browserSearchPlatforms } from './browser-search-url.js';
export const keywordPlatforms = ['wechat', ...browserSearchPlatforms] as const;
export type KeywordPlatform = typeof keywordPlatforms[number];

export const keywordPlatformNames: Record<KeywordPlatform, string> = {
  wechat: '微信公众号', xiaohongshu: '小红书', kuaishou: '快手', douyin: '抖音',
};

export function keywordPlatform(kind: string): KeywordPlatform | undefined {
  return keywordPlatforms.find((platform) => kind === `${platform}_search`);
}

export function platformSearchUrl(platform: KeywordPlatform, keyword: string): URL {
  return platform === 'wechat' ? wechatSearchUrl(keyword) : browserSearchUrl(platform, keyword);
}
