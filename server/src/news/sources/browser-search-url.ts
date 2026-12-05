export const browserSearchPlatforms = ['xiaohongshu', 'kuaishou', 'douyin'] as const;
type BrowserSearchPlatform = typeof browserSearchPlatforms[number];

export function isBrowserSearchKind(kind: string): boolean {
  return browserSearchPlatforms.some((platform) => kind === `${platform}_search`);
}

export function browserSearchUrl(platform: BrowserSearchPlatform, keyword: string): URL {
  switch (platform) {
    case 'xiaohongshu': {
      const url = new URL('https://www.xiaohongshu.com/search_result');
      url.searchParams.set('keyword', keyword);
      return url;
    }
    case 'kuaishou': return new URL(`https://www.kuaishou.com/search/${encodeURIComponent(keyword)}`);
    case 'douyin': {
      const url = new URL(`https://www.douyin.com/search/${encodeURIComponent(keyword)}`);
      url.searchParams.set('type', 'video');
      return url;
    }
  }
}
