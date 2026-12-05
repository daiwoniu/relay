import type { RightPanelTab } from '../../stores/chat';
import type { Element, Root, RootContent } from 'hast';
import type { VFile } from 'vfile';
import { isLargeCodePreview } from './file-preview-lines.ts';

export type FilePreviewView = 'preview' | 'source' | 'git-diff';

export function isMarkdownPreview(tab: Pick<RightPanelTab, 'language'> | undefined): boolean {
  return /^(md|markdown|mdown|mkd)$/i.test(tab?.language ?? '');
}

export function supportsRenderedPreview(tab: RightPanelTab): boolean {
  return isMarkdownPreview(tab) || tab.language === 'html' || tab.language === 'htm';
}

export function getFilePreviewView(tab: RightPanelTab): FilePreviewView {
  if (!tab.language) return 'source';
  if (tab.previewView === 'git-diff' && !tab.textPreviewTruncated) return 'git-diff';
  if (!supportsRenderedPreview(tab) || isLargeCodePreview(tab.contentSize) || tab.textPreviewTruncated) return 'source';
  if (tab.previewView) return tab.previewView;
  if (isMarkdownPreview(tab)) return 'preview';
  return tab.htmlPreviewMode === 'visualization' ? 'preview' : 'source';
}

export type MarkdownReference = { kind: 'anchor' | 'external' | 'file' | 'blocked'; target: string };

/** Resolve locally without widening file access; the normal filesystem API still authorizes each target. */
export function resolveMarkdownReference(sourcePath: string, reference: string): MarkdownReference {
  const value = reference.trim();
  if (!value) return { kind: 'blocked', target: '' };
  if (value.startsWith('#')) return { kind: 'anchor', target: value };
  if (/^(https?:|mailto:)/i.test(value)) return { kind: 'external', target: value };
  if (value.startsWith('//')) return { kind: 'external', target: `https:${value}` };
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
    return { kind: 'blocked', target: '' };
  }
  let decoded: string;
  try { decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]); }
  catch { return { kind: 'blocked', target: '' }; }
  if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return { kind: 'blocked', target: '' };
  const source = sourcePath.replace(/\\/g, '/');
  const path = decoded.replace(/\\/g, '/');
  const absolute = /^(?:[a-z]:\/|\/)/i.test(path);
  const combined = absolute ? path : `${source.slice(0, source.lastIndexOf('/') + 1)}${path}`;
  const prefix = combined.startsWith('//') ? '//' : combined.startsWith('/') ? '/' : '';
  const parts: string[] = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    const last = parts[parts.length - 1];
    if (part === '..' && parts.length && !last.endsWith(':') && last !== '..') parts.pop();
    else if (part !== '..' || (!prefix && !/^[a-z]:/i.test(parts[0] ?? ''))) parts.push(part);
  }
  return { kind: 'file', target: prefix + parts.join('/') };
}

export function markdownHeadingId(value: string): string {
  return value.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}

type MarkdownNode = { type?: string; value?: string; alt?: string; children?: MarkdownNode[]; data?: { hProperties?: Record<string, unknown> } };

export function markdownHeadingIds() {
  return (tree: MarkdownNode) => {
    const used = new Set<string>();
    const text = (node: MarkdownNode): string => node.value ?? node.alt ?? node.children?.map(text).join('') ?? '';
    const visit = (node: MarkdownNode) => {
      if (node.type === 'heading') {
        const base = markdownHeadingId(text(node)) || 'section';
        let id = base;
        for (let suffix = 1; used.has(id); suffix += 1) id = `${base}-${suffix}`;
        used.add(id);
        node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id } };
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

export function markdownLinkedImages() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode, linked = false) => {
      if (linked && (node.type === 'image' || node.type === 'imageReference')) {
        node.data = { ...node.data, hProperties: { ...node.data?.hProperties, dataPreviewLinkedImage: true } };
      }
      node.children?.forEach((child) => visit(child, linked || node.type === 'link' || node.type === 'linkReference'));
    };
    visit(tree);
  };
}

const LINE_TARGET_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'blockquote', 'pre', 'hr', 'tr']);

export function markdownPreviewLine(line?: number) {
  return (tree: Root, file: VFile) => {
    const source = String(file);
    type Block = { node: Element; start: number; end: number };
    let containing: Block | undefined;
    let following: Block | undefined;
    let preceding: Block | undefined;
    const visit = (node: RootContent) => {
      if (node.type !== 'element') return;
      if (node.position && LINE_TARGET_TAGS.has(node.tagName)) {
        const { start: { line: start, offset }, end: { line: end } } = node.position;
        node.properties.dataPreviewSourceLine = start;
        if (node.tagName === 'pre' && offset !== undefined) {
          const opening = source.slice(offset, offset + 3);
          node.properties.dataPreviewCodeFirstLine = start + Number(opening === '```' || opening === '~~~');
        }
        if (line !== undefined) {
          const block = { node, start, end };
          if (start <= line && line <= end) {
            if (!containing || end - start <= containing.end - containing.start) containing = block;
          } else if (start > line) {
            if (!following || start < following.start) following = block;
          } else if (!preceding || end >= preceding.end) {
            preceding = block;
          }
        }
      }
      node.children.forEach(visit);
    };
    tree.children.forEach(visit);
    const target = containing ?? following ?? preceding;
    if (target) target.node.properties.dataPreviewLineTarget = true;
  };
}

function markdownCodeLayout(block: HTMLElement) {
  const firstLine = Number(block.dataset.previewCodeFirstLine);
  if (!firstLine) return undefined;
  const code = block.querySelector<HTMLElement>(':scope > code');
  if (!code) return undefined;
  const lineHeight = parseFloat(getComputedStyle(code).lineHeight);
  if (!(lineHeight > 0)) return undefined;
  const { top, height } = code.getBoundingClientRect();
  const lastIndex = Math.max(0, Math.round(height / lineHeight) - 1);
  return { code, firstLine, lineHeight, top, lastIndex };
}

export function markdownLineTarget(block: HTMLElement, line: number) {
  const layout = markdownCodeLayout(block);
  if (!layout) return { node: block, offset: 0 };
  const index = Math.max(0, Math.min(layout.lastIndex, line - layout.firstLine));
  return { node: layout.code, offset: index * layout.lineHeight, height: layout.lineHeight };
}

export function markdownLineAtViewport(viewport: HTMLElement): number | undefined {
  const viewportTop = viewport.getBoundingClientRect().top;
  let visible: HTMLElement | undefined;
  let nearest: HTMLElement | undefined;
  for (const block of viewport.querySelectorAll<HTMLElement>('.workspace-preview-markdown [data-preview-source-line]')) {
    const { top, bottom } = block.getBoundingClientRect();
    if (bottom <= top) continue;
    if (bottom <= viewportTop) nearest = block;
    else if (top <= viewportTop) visible = block;
    else {
      nearest = block;
      if (visible?.contains(block)) visible = undefined;
      break;
    }
  }
  const layout = visible && markdownCodeLayout(visible);
  if (layout && viewportTop >= layout.top) {
    const index = Math.min(layout.lastIndex, Math.floor((viewportTop - layout.top) / layout.lineHeight));
    return layout.firstLine + index;
  }
  const line = (visible ?? nearest)?.dataset.previewSourceLine;
  return line === undefined ? undefined : Number(line);
}
