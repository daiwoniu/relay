export interface WechatSearchItem {
  title: string;
  author: string | null;
  summary: string | null;
  publishedAt: string | null;
  publishedLabel: string | null;
  url: string;
}

export function wechatSearchUrl(keyword: string): URL {
  const url = new URL('https://www.sogou.com/iweixin');
  url.search = new URLSearchParams({ tab: 'weixin_vertical', query: keyword }).toString();
  return url;
}

export function nextWechatPage(html: string, base: string): URL | null {
  for (const [, attributes, label] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    if (plain(label) !== '下一页' && !/\brel\s*=\s*["']next["']/i.test(attributes)) continue;
    const href = hrefFrom(attributes);
    const url = href ? URL.parse(decodeHtml(href), base) : null;
    if (url?.protocol === 'https:' && ['www.sogou.com', 'weixin.sogou.com'].includes(url.hostname)
      && ['/iweixin', '/weixin'].includes(url.pathname)) return url;
  }
  return null;
}

export class WechatSearchError extends Error {
  readonly status: 'access_restricted' | 'login_required' | 'source_unavailable';

  constructor(status: WechatSearchError['status'], message: string) {
    super(message);
    this.status = status;
  }
}

function wechatTimestamp(value?: string): string | null {
  if (!value) return null;
  const timestamp = Number(value);
  const date = new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp);
  return date.getUTCFullYear() >= 2000 ? date.toISOString() : null;
}

function decodeHtml(value: string) {
  const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', middot: '·', ldquo: '“', rdquo: '”', mdash: '—', hellip: '…' };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, id) => {
    if (!id.startsWith('#')) return Object.hasOwn(named, id.toLowerCase()) ? named[id.toLowerCase()] : entity;
    const point = id[1].toLowerCase() === 'x' ? parseInt(id.slice(2), 16) : Number(id.slice(1));
    return point >= 0 && point < 0x110000 ? String.fromCodePoint(point) : entity;
  });
}

const plain = (html = '') => decodeHtml(html.replace(/<!--[\s\S]*?-->|<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() || null;

function hrefFrom(attributes?: string) {
  return attributes?.match(/\bhref\s*=\s*(["'])(.*?)\1/is)?.[2];
}

function wechatLink(href: string | undefined, base: string) {
  const url = href ? URL.parse(decodeHtml(href), base) : null;
  if (!url || url.username || url.password || url.port || !['http:', 'https:'].includes(url.protocol)) return null;
  if (url.hostname === 'mp.weixin.qq.com' && /^\/s(?:\/|$)/.test(url.pathname)) {
    url.protocol = 'https:';
    return url.href;
  }
  if (url.hostname === 'weixin.sogou.com' && url.protocol === 'https:' && url.pathname === '/link') return url.href;
  return null;
}

export function parseWechat(html: string, pageUrl: string): WechatSearchItem[] {
  const items: WechatSearchItem[] = [];
  for (const [, card] of html.matchAll(/<article\b[^>]*class=["'][^"']*\bresult-card\b[^"']*["'][^>]*>([\s\S]*?)<\/article>/gi)) {
    const links = new Map<string, { attributes: string; content: string }>();
    for (const [, attributes, content] of card.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
      const key = decodeHtml(attributes).match(/"linkid"\s*:\s*"(title|summary|metainfo)"/)?.[1];
      if (key) links.set(key, { attributes, content });
    }
    const titleLink = links.get('title');
    const title = plain(titleLink?.content);
    const url = wechatLink(hrefFrom(titleLink?.attributes), pageUrl);
    if (!title || !url) continue;
    const meta = links.get('metainfo')?.content ?? '';
    const labels = [...meta.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)].map((match) => plain(match[1])).filter((value): value is string => value !== null);
    const publishedLabel = labels.find((value) => /^\d{4}-\d{1,2}-\d{1,2}$/.test(value)) ?? null;
    items.push({ title, author: labels.find((value) => value !== publishedLabel) ?? null,
      summary: plain(links.get('summary')?.content), publishedAt: null, publishedLabel, url });
  }
  if (items.length) return items;
  for (const [card] of html.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)) {
    const match = card.match(/<h3\b[^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a\s*>/i);
    const summary = card.match(/<p\b[^>]*class=["'][^"']*\btxt-info\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)?.[1];
    const publisher = card.match(/<[^>]+class=["'][^"']*\ball-time-y2\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|a)>/i)?.[1];
    const title = plain(match?.[2]);
    const url = wechatLink(hrefFrom(match?.[1]), pageUrl);
    if (!url || !title || (!summary && !publisher)) continue;
    const timestamp = card.match(/(?:timeConvert|vrTimeHandle)\(\s*['"]?(\d{10,13})/)?.[1];
    items.push({ title, author: plain(publisher), summary: plain(summary), publishedAt: wechatTimestamp(timestamp), publishedLabel: null, url });
  }
  if (items.length) return items;
  if (/\/antispider(?:\/|\?|$)/.test(pageUrl) || /验证码用于确认|请输入验证码|访问过于频繁|访问受限|异常访问|需要验证/.test(html)) {
    throw new WechatSearchError('access_restricted', '搜狗微信搜索需要访问验证');
  }
  const text = plain(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')) ?? '';
  if (/请登录后继续查看内容|登录后查看搜索结果/.test(text)) {
    throw new WechatSearchError('login_required', '搜狗微信搜索要求登录，当前未返回文章');
  }
  if (/未能找到|没有找到相关|未找到相关|暂无相关结果|没有为您找到/.test(text)) return [];
  throw new WechatSearchError('source_unavailable', '搜狗微信搜索返回了无法识别的结果');
}
