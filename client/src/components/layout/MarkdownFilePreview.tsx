import Tooltip from '../ui/Tooltip';
import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { readInlineImagePreviewSource } from '../../api/filesystem';
import { blobToDataUrl } from '../../utils/image-preview';
import { useFilePreview } from '../messages/useFilePreview';
import { markdownHeadingIds, markdownLinkedImages, markdownPreviewLine, resolveMarkdownReference } from './file-preview-view';

function MarkdownImage({ target, local, alt, fallback, loadLocalImage }: {
  target: string;
  local: boolean;
  alt: string;
  fallback: string;
  loadLocalImage: (path: string) => Promise<string>;
}) {
  const [src, setSrc] = useState(local ? '' : target);
  const placeholder = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    // Require a click for Windows network shares before the server touches the path.
    if (!local || target.startsWith('//') || !placeholder.current) return;
    let disposed = false;
    const load = async () => {
      if (disposed) return;
      try {
        const url = await loadLocalImage(target);
        if (!disposed) setSrc(url);
      } catch {
        // Keep the file-opening fallback for missing files and permission prompts.
      }
    };
    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer?.disconnect();
      void load();
    });
    if (observer) observer.observe(placeholder.current);
    else void load();
    return () => {
      disposed = true;
      observer?.disconnect();
    };
  }, [loadLocalImage, local, target]);

  return src
    ? <img src={src} alt={alt} loading={local ? 'eager' : 'lazy'} decoding="async" referrerPolicy="no-referrer" onError={() => setSrc('')} />
    : <span ref={placeholder}>{fallback}</span>;
}

export default function MarkdownFilePreview({ content, sourcePath, line }: { content: string; sourcePath: string; line?: number }) {
  const openFile = useFilePreview();
  const localImages = useMemo(() => {
    const requests = new Map<string, Promise<string>>();
    let controller: AbortController | undefined;
    return {
      load(path: string) {
        const existing = requests.get(path);
        if (existing) return existing;
        controller ??= new AbortController();
        const { signal } = controller;
        const request = readInlineImagePreviewSource(path, { signal }).then((image) => blobToDataUrl(image, signal));
        requests.set(path, request);
        return request;
      },
      dispose() {
        controller?.abort();
        controller = undefined;
        requests.clear();
      },
    };
  }, [content, sourcePath]);
  useEffect(() => localImages.dispose, [localImages]);
  const components = useMemo<Components>(() => {
    return {
      a: ({ href, children }) => {
        const link = resolveMarkdownReference(sourcePath, href ?? '');
        if (link.kind === 'blocked') return <span>{children}</span>;
        if (link.kind === 'file') return <Tooltip overflowOnly content={link.target} asChild><button type="button" data-tooltip-full-text={link.target} className="md-link-file preview-file-link" onClick={() => void openFile(link.target)}>{children}</button></Tooltip>;
        if (link.kind === 'anchor') return <a href={link.target} onClick={(event) => {
          event.preventDefault();
          let id: string;
          try { id = decodeURIComponent(link.target.slice(1)); } catch { return; }
          const article = event.currentTarget.closest('article');
          const heading = [...(article?.querySelectorAll('[id]') ?? [])].find((item) => item.id === id);
          heading?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        }}>{children}</a>;
        return <a href={link.target} target="_blank" rel="noopener noreferrer">{children}</a>;
      },
      img: ({ src, alt, node }) => {
        const image = resolveMarkdownReference(sourcePath, src ?? '');
        const local = image.kind === 'file';
        if (!local && (image.kind !== 'external' || !/^https?:\/\//i.test(image.target))) {
          return <span>{alt || '图片不可用'}</span>;
        }
        const linked = Boolean(node?.properties.dataPreviewLinkedImage);
        const label = alt || (local ? image.target.split('/').pop() : '外部图片') || '图片';
        const preview = <MarkdownImage key={image.target} target={image.target} local={local} alt={linked ? label : alt ?? ''} fallback={linked ? label : `查看图片：${label}`} loadLocalImage={localImages.load} />;
        if (linked) return preview;
        if (local) return <Tooltip content={image.target} asChild><button type="button" aria-label={`查看图片：${label}`} className="md-link-file preview-file-link preview-image-link" onClick={() => void openFile(image.target)}>{preview}</button></Tooltip>;
        return <a className="preview-image-link" aria-label={`查看图片：${label}`} href={image.target} target="_blank" rel="noopener noreferrer">{preview}</a>;
      },
    };
  }, [localImages, openFile, sourcePath]);
  return <article className="markdown-body workspace-preview-markdown"><ReactMarkdown skipHtml remarkPlugins={[remarkGfm, markdownHeadingIds, markdownLinkedImages]} rehypePlugins={[rehypeHighlight, [markdownPreviewLine, line]]} components={components} urlTransform={(url) => resolveMarkdownReference(sourcePath, url).kind === 'blocked' ? '' : url}>{content}</ReactMarkdown></article>;
}
