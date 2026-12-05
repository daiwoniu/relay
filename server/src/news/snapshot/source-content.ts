import sanitizeHtml from 'sanitize-html';
import type { SnapshotDraft, SnapshotDraftBlock, SnapshotMediaKind } from './types.js';

export const SNAPSHOT_BODY_LIMIT = 48_000;

export function snapshotBody(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, SNAPSHOT_BODY_LIMIT);
}

export function snapshotUrl(raw: string, base: string): URL | null {
  try {
    const url = new URL(raw, base);
    return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') ? url : null;
  } catch { return null; }
}

export function decodeSnapshotPage(bytes: Buffer, contentType: string): string {
  const charset = /(?:^|;)\s*charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta\b[^>]*\bcharset\s*=\s*["']?([\w-]+)/i.exec(bytes.subarray(0, 4096).toString('latin1'))?.[1]
    ?? 'utf-8';
  return new TextDecoder(charset, { fatal: true }).decode(bytes);
}

export function htmlSnapshot(html: string, base: string, partial: boolean): SnapshotDraft {
  const media = new Map<string, { kind: SnapshotMediaKind; index: number }>();
  const mediaUrls: string[] = [];
  const add = (src: string | undefined, kind: SnapshotMediaKind): sanitizeHtml.Tag => {
    const url = src && snapshotUrl(src, base);
    if (!url) return { tagName: 'span', attribs: {} };
    let entry = media.get(url.href);
    if (!entry) {
      if (media.size >= 13) return { tagName: 'span', attribs: {} };
      entry = { kind, index: mediaUrls.push(url.href) - 1 };
      media.set(url.href, entry);
    }
    return { tagName: 'span', attribs: { 'data-media-index': String(entry.index) } };
  };
  const sanitized = sanitizeHtml(html, {
    allowedTags: ['p', 'div', 'br', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'pre', 'figcaption', 'span'],
    allowedAttributes: { span: ['data-media-index'] },
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe'],
    transformTags: {
      span: () => ({ tagName: 'span', attribs: {} }),
      img: (_tag, attr) => add(attr['data-src'] || attr.src, 'image'),
      video: (_tag, attr) => add(attr.src || attr.poster, attr.src ? 'video' : 'image'),
      source: (_tag, attr) => add(attr.type?.startsWith('video/') ? attr.src : undefined, 'video'),
    },
  });
  const blocks: SnapshotDraftBlock[] = [];
  let kind: 'paragraph' | 'heading' | 'quote' = 'paragraph';
  let text = '';
  let offset = 0;
  let remaining = SNAPSHOT_BODY_LIMIT;
  let truncated = false;
  const append = (block: SnapshotDraftBlock) => {
    if (blocks.length < 1024) blocks.push(block);
    else truncated = true;
  };
  const flush = () => {
    const value = text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#(?:39|x27);/gi, "'").replace(/&amp;/g, '&').trim();
    if (value && remaining > 0) append({ kind, text: value.slice(0, remaining) });
    if (value) remaining -= value.length + 1;
    text = '';
  };
  for (const token of sanitized.matchAll(/<span data-media-index="(\d+)"><\/span>|<\/?([a-z][\w-]*)\b[^>]*>/gi)) {
    text += sanitized.slice(offset, token.index);
    offset = token.index + token[0].length;
    if (token[1] !== undefined) {
      flush();
      append({ kind: 'media', url: mediaUrls[Number(token[1])]! });
    } else if (token[2] !== 'span') {
      flush();
      const tag = token[2]!;
      if (/^h[1-4]$/.test(tag)) kind = token[0].startsWith('</') ? 'paragraph' : 'heading';
      if (tag === 'blockquote') kind = token[0].startsWith('</') ? 'paragraph' : 'quote';
    }
  }
  text += sanitized.slice(offset);
  flush();
  const body = snapshotBody(blocks.flatMap((block) => block.kind === 'media' ? [] : [block.text]).join('\n'));
  return { body, partial: partial || truncated || remaining < -1, blocks,
    media: [...media].map(([url, { kind }]) => ({ url, kind })) };
}

export function markdownSnapshot(markdown: string, base: string): SnapshotDraft {
  const body = snapshotBody(markdown);
  const media = [...body.matchAll(/!\[[^\]\n]*\]\(\s*<?([^\s)>]+)/g)].slice(0, 12)
    .flatMap((match) => {
      const url = snapshotUrl(match[1]!, base);
      return url ? [{ url: url.href, kind: 'image' as const }] : [];
    });
  return { body, partial: markdown.length > SNAPSHOT_BODY_LIMIT, media };
}

export function pageSnapshot(html: string, url: string): SnapshotDraft | null {
  const articles = [...html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map((match) => match[1]!);
  const wechat = /<div\b[^>]*\bid=["']js_content["'][^>]*>([\s\S]*?)(?:\bid=["'](?:js_read_area|js_share_appmsg)["']|$)/i.exec(html)?.[1];
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1];
  const regions = wechat ? [wechat] : articles.length ? articles : main ? [main] : [];
  let best: SnapshotDraft | null = null;
  for (const region of regions) {
    const draft = htmlSnapshot(region, url, Boolean(!wechat && !articles.length));
    if (!best || draft.body.length > best.body.length) best = draft;
  }
  return best && (best.body || best.media?.length) ? best : null;
}
