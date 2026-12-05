import sanitizeHtml from 'sanitize-html';
import { SaxesParser } from 'saxes';
import type { SourceCandidate } from './source-types.js';
import { htmlSnapshot, snapshotUrl } from '../snapshot/source-content.js';
import type { SnapshotDraft } from '../snapshot/types.js';

interface Frame { name: string; text: string; entry: boolean; xhtml: boolean }
const contentFields = ['description', 'summary', 'content', 'encoded'];
const blockTags = new Set(['p', 'div', 'br', 'li', 'section', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'pre']);
const ignoredTags = new Set(['script', 'style', 'noscript', 'iframe']);

function plainText(value: string): string {
  return sanitizeHtml(value, { allowedTags: [], allowedAttributes: {}, parser: { decodeEntities: true } })
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#(?:39|x27);/gi, "'")
    .replace(/\s+/g, ' ').trim();
}

export function parseRssAtom(xml: string, sourceId: string, baseUrl: string): SourceCandidate[] {
  if (Buffer.byteLength(xml, 'utf8') > 2 * 1024 * 1024) throw new RangeError('XML 超过 2 MiB');
  const parser = new SaxesParser({ xmlns: false });
  const frames: Frame[] = [];
  const candidates: SourceCandidate[] = [];
  let current: SourceCandidate | null = null;
  let guid: string | null = null;
  let media: NonNullable<SnapshotDraft['media']> = [];
  let bodies: Array<{ text: string; partial: boolean }> = [];
  parser.on('opentag', (tag) => {
    const name = tag.name.split(':').at(-1)!.toLowerCase();
    const parent = frames.at(-1);
    const entry = !current && (name === 'item' || name === 'entry');
    const xhtml = Boolean(parent?.xhtml || parent?.entry && contentFields.includes(name) && tag.attributes.type === 'xhtml');
    frames.push({ name, text: '', entry, xhtml });
    if (entry) {
      current = { sourceId, rawUrl: '', baseUrl, title: '', description: null, rawPublishedAt: null };
      guid = null;
      media = [];
      bodies = [];
    }
    if (current && parent?.entry && name === 'link') {
      const href = tag.attributes.href;
      const rel = tag.attributes.rel;
      if (typeof href === 'string' && (rel == null || rel === 'alternate')) current.rawUrl = href;
    }
    if (current && media.length < 12) {
      const type = String(tag.attributes.type ?? tag.attributes.medium ?? '');
      const kind = type.startsWith('video') || name === 'video' ? 'video'
        : type.startsWith('image') || name === 'img' || name === 'thumbnail' ? 'image' : null;
      const raw = tag.attributes.url ?? tag.attributes.src ?? (tag.attributes.rel === 'enclosure' ? tag.attributes.href : null);
      if (kind && typeof raw === 'string') media.push({ kind, url: raw });
    }
  });
  parser.on('text', (text) => { if (frames.length) frames[frames.length - 1]!.text += text; });
  parser.on('cdata', (text) => { if (frames.length) frames[frames.length - 1]!.text += text; });
  parser.on('closetag', () => {
    const frame = frames.pop();
    if (!frame) return;
    const parent = frames.at(-1);
    const text = frame.text.trim();
    if (current && parent?.entry) {
      if (frame.name === 'title' && !current.title) current.title = plainText(text);
      else if (frame.name === 'link' && !current.rawUrl) current.rawUrl = text;
      else if (frame.name === 'guid') guid = text;
      else if (['author', 'creator'].includes(frame.name) && !current.originalPublisher) current.originalPublisher = plainText(text) || null;
      else if (contentFields.includes(frame.name) && text) {
        bodies.push({ text, partial: frame.name === 'description' || frame.name === 'summary' });
      }
      else if (['pubdate', 'published', 'updated', 'date'].includes(frame.name) && !current.rawPublishedAt) current.rawPublishedAt = text;
    }
    if (current && frame.entry) {
      if (!current.rawUrl && guid?.startsWith('http')) current.rawUrl = guid;
      const articleUrl = snapshotUrl(current.rawUrl, baseUrl)?.href ?? baseUrl;
      for (const { text, partial } of bodies) {
        const draft = htmlSnapshot(text, articleUrl, partial);
        current.description ??= draft.body.replace(/\s+/g, ' ').trim() || null;
        if (!current.snapshot || current.snapshot.partial && !partial) current.snapshot = draft;
      }
      const attachments = media.flatMap((entry) => {
        const url = snapshotUrl(entry.url, articleUrl);
        return url ? [{ ...entry, url: url.href }] : [];
      });
      if (attachments.length) {
        current.snapshot ??= { body: '', partial: true };
        current.snapshot.media = [...(current.snapshot.media ?? []), ...attachments];
      }
      if (current.title && current.rawUrl && candidates.length < 100) candidates.push(current);
      current = null;
    }
    if (parent && !(frame.xhtml && ignoredTags.has(frame.name))) {
      parent.text += frame.xhtml && blockTags.has(frame.name) ? `\n${frame.text}\n` : frame.text;
    }
  });
  parser.write(xml).close();
  return candidates;
}
