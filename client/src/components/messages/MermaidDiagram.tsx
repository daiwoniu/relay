import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { featureAction } from '../../analytics/features';

type Diagram = { url: string; width?: number };
const originalZoom = 100;
const minZoom = 25;
const maxZoom = 300;
const zoomStep = 25;
const zoomButtonClass = 'flex min-w-11 items-center justify-center px-2 text-xs leading-none hover:bg-[var(--color-surface-hover)] disabled:opacity-40 disabled:hover:bg-transparent';
const minViewportHeight = 72;
const resizeStep = 24;
const maxTextSize = 20_000;
let nextDiagramId = 0;
let renderer: Promise<typeof import('mermaid')['default']> | undefined;

function loadRenderer() {
  renderer ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      htmlLabels: false,
      maxTextSize,
      maxEdges: 500,
      secure: [
        'secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering',
        'htmlLabels', 'flowchart', 'dompurifyConfig', 'themeCSS', 'themeVariables', 'fontFamily',
      ],
    });
    return mermaid;
  }).catch(error => {
    renderer = undefined;
    throw error;
  });
  return renderer;
}

async function renderSvg(mermaid: Awaited<ReturnType<typeof loadRenderer>>, code: string) {
  const container = document.createElement('div');
  container.setAttribute('aria-hidden', 'true');
  Object.assign(container.style, { position: 'fixed', inset: '0', visibility: 'hidden', pointerEvents: 'none' });
  document.body.append(container);
  try {
    const { svg } = await mermaid.render(`relay-mermaid-${++nextDiagramId}`, code, container);
    return svg;
  } finally {
    container.remove();
  }
}

export default function MermaidDiagram({ code, source }: { code: string; source: ReactNode }) {
  const [diagram, setDiagram] = useState<Diagram | 'failed' | null>(null);
  const [zoom, setZoom] = useState(originalZoom);
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const resize = useRef<{ pointerId: number; y: number; height: number } | null>(null);
  const objectUrl = useRef<string | null>(null);
  const releaseUrl = useCallback(() => {
    if (!objectUrl.current) return;
    URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
  }, []);

  useEffect(() => {
    let active = true;

    async function render() {
      try {
        if (!code.trim() || code.length > maxTextSize) {
          setDiagram('failed');
          return;
        }
        const mermaid = await loadRenderer();
        if (!active) return;
        const svg = await renderSvg(mermaid, code);
        if (!active) return;
        // Mermaid's HTML serialization can emit nonbreaking spaces as an HTML-only entity.
        const xml = svg.replace(/&nbsp;/g, '&#160;');
        const root = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement;
        if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('Invalid Mermaid SVG');
        const width = Number(root.getAttribute('viewBox')?.trim().split(/[\s,]+/)[2]);
        // SVG image mode keeps the result out of the chat document's DOM and interaction context.
        const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
        objectUrl.current = url;
        setDiagram({ url, width: Number.isFinite(width) && width > 0 ? Math.ceil(width) : undefined });
      } catch {
        if (active) setDiagram('failed');
      }
    }

    void render();
    return () => {
      active = false;
      releaseUrl();
    };
  }, [code, releaseUrl]);

  const failed = diagram === 'failed';
  function startDrag(event: PointerEvent<HTMLDivElement>) {
    const viewport = event.currentTarget;
    if (event.pointerType === 'touch' || !event.isPrimary || event.button !== 0
      || (viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight)) return;
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    viewport.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const previous = drag.current;
    if (!previous || previous.pointerId !== event.pointerId) return;
    event.currentTarget.scrollBy(previous.x - event.clientX, previous.y - event.clientY);
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  }

  function adjustHeight(height: number) {
    const maxHeight = Math.max(minViewportHeight, Math.round(window.innerHeight * 0.85));
    setViewportHeight(Math.max(minViewportHeight, Math.min(maxHeight, Math.round(height))));
  }

  function startResize(event: PointerEvent<HTMLDivElement>) {
    const height = viewportRef.current?.getBoundingClientRect().height;
    if (!height || !event.isPrimary || event.button !== 0) return;
    resize.current = { pointerId: event.pointerId, y: event.clientY, height };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function moveResize(event: PointerEvent<HTMLDivElement>) {
    const start = resize.current;
    if (start?.pointerId === event.pointerId) adjustHeight(start.height + event.clientY - start.y);
  }

  function endResize(event: PointerEvent<HTMLDivElement>) {
    if (resize.current?.pointerId === event.pointerId) resize.current = null;
  }

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-[var(--color-code-border)]">
      {diagram && !failed ? (
        <div data-static-share-exclude data-message-copy-exclude>
          {diagram.width && (
            <div className="box-border flex h-[20px] justify-end border-b border-[var(--color-code-border)] bg-[var(--color-code-header)] text-[var(--color-code-text)]" role="group" aria-label="图表缩放">
              <button type="button" className={zoomButtonClass} aria-label="缩小图表" title="缩小图表" disabled={zoom <= minZoom}
                onClick={() => setZoom(value => Math.max(minZoom, value - zoomStep))}>−</button>
              <button type="button" className={zoomButtonClass} aria-label={`当前 ${zoom}%，恢复原始大小`} title="恢复原始大小" disabled={zoom === originalZoom}
                onClick={() => setZoom(originalZoom)}>{zoom}%</button>
              <button type="button" className={zoomButtonClass} aria-label="放大图表" title="放大图表" disabled={zoom >= maxZoom}
                onClick={() => setZoom(value => Math.min(maxZoom, value + zoomStep))}>+</button>
            </div>
          )}
          <div ref={viewportRef} style={{ height: viewportHeight ?? undefined, maxHeight: viewportHeight === null ? '65vh' : '85vh' }}
            className="cursor-grab overflow-auto bg-white p-3 active:cursor-grabbing" tabIndex={0} role="region" aria-label="Mermaid 图表查看区"
            onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
            <img src={diagram.url} width={diagram.width ? Math.round(diagram.width * zoom / originalZoom) : undefined}
              style={{ maxWidth: 'none' }} alt="Mermaid 图表" draggable={false}
              onLoad={event => {
                const width = event.currentTarget.naturalWidth;
                if (!diagram.width && width > 0) setDiagram({ ...diagram, width });
              }}
              onError={() => {
                releaseUrl();
                setDiagram('failed');
              }} />
          </div>
          <div role="separator" tabIndex={0} aria-orientation="horizontal" aria-label="调整图表查看区高度"
            aria-valuetext={viewportHeight === null ? '自动高度' : `${viewportHeight} 像素`}
            aria-keyshortcuts="ArrowUp ArrowDown Home" title="拖动调整高度，双击恢复自动高度"
            className="flex h-5 w-full cursor-ns-resize touch-none items-center justify-center border-t border-[var(--color-code-border)] bg-[var(--color-code-header)] hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--color-focus-ring)]"
            onPointerDown={startResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} onLostPointerCapture={endResize}
            onDoubleClick={() => setViewportHeight(null)} onKeyDown={event => {
              if (event.key === 'Home') {
                setViewportHeight(null);
              } else {
                const height = viewportRef.current?.getBoundingClientRect().height;
                if (!height || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
                adjustHeight(height + (event.key === 'ArrowDown' ? resizeStep : -resizeStep));
              }
              event.preventDefault();
            }}>
            <span aria-hidden="true" className="h-0.5 w-8 rounded-full bg-[var(--color-code-muted)] opacity-60" />
          </div>
        </div>
      ) : (
        <div data-message-copy-exclude data-static-share-exclude role="status" className="px-3 pt-3 text-xs text-[var(--color-text-secondary)]">
          {failed ? '图表无法渲染，已显示源码。' : '正在绘制 Mermaid 图表…'}
        </div>
      )}
      {failed ? source : (
        <details data-message-embedded-code-source className="px-3 py-2 text-xs">
          <summary data-message-copy-exclude className="cursor-pointer" onClick={event => {
            if (event.currentTarget.closest('details')?.open === false) featureAction('message', 'source', 'message');
          }}>查看 Mermaid 源码</summary>
          {source}
        </details>
      )}
    </div>
  );
}
