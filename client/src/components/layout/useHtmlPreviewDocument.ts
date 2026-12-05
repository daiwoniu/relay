import { useEffect, useMemo, useState } from 'react';
import { readInlineImagePreviewSource } from '../../api/filesystem';
import { useTheme } from '../../hooks/useTheme';
import type { RightPanelTab } from '../../stores/chat';
import { blobToDataUrl } from '../../utils/image-preview';
import { shouldUseHtmlVisualization } from './file-preview-lines';
import { getFilePreviewView } from './file-preview-view';
import { buildSandboxedHtmlDocument, buildVisualizationThemeVariables, type VisualizationThemeVariables } from './html-preview-document';
import { loadHtmlPreviewImages, planHtmlPreviewImages, type HtmlPreviewImages } from './html-preview-images';

function useHtmlPreviewImages(content: string | undefined, sourcePath: string, tabId: string | undefined) {
  const plan = useMemo(() => {
    if (content === undefined) return undefined;
    // A template parses HTML without running scripts or loading subresources.
    const template = document.createElement('template');
    template.innerHTML = content;
    const sources = [...template.content.querySelectorAll('img[src]')].map((image) => image.getAttribute('src')!);
    return planHtmlPreviewImages(sources, sourcePath, window.location.origin);
  }, [content, sourcePath, tabId]);
  const [result, setResult] = useState<{ plan: typeof plan; images: HtmlPreviewImages }>();

  useEffect(() => {
    setResult(undefined);
    if (!plan?.local.size) return;
    const { origins, local } = plan;
    const controller = new AbortController();
    const { signal } = controller;
    const readDeadline = Date.now() + 8_000;
    void loadHtmlPreviewImages(local,
      async (path) => {
        const remaining = readDeadline - Date.now();
        if (remaining <= 0) throw new Error('HTML 图片读取超时');
        return readInlineImagePreviewSource(path, { signal, timeoutMs: Math.min(5_000, remaining) });
      },
      (blob) => blobToDataUrl(blob, signal), signal,
    ).then((inline) => {
      if (!signal.aborted) setResult({ plan, images: { origins, inline } });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [plan]);

  const images = useMemo<HtmlPreviewImages | undefined>(() => {
    if (!plan) return undefined;
    if (!plan.local.size) return { origins: plan.origins, inline: [] };
    return result?.plan === plan ? result.images : undefined;
  }, [plan, result]);
  return { images, pending: Boolean(plan && !images) };
}

export function useHtmlPreviewDocument(activeTab: RightPanelTab | undefined) {
  const { effectiveTheme, appliedSettings, device } = useTheme();
  const [theme, setTheme] = useState<VisualizationThemeVariables>({});
  useEffect(() => {
    const root = document.documentElement;
    const updateTheme = () => {
      const style = window.getComputedStyle(root);
      setTheme(buildVisualizationThemeVariables((name) => style.getPropertyValue(name)));
    };
    updateTheme();
    const observer = new MutationObserver(updateTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-color-style', 'data-text-scale', 'data-advanced-theme', 'style'] });
    return () => observer.disconnect();
  }, [appliedSettings, device, effectiveTheme]);

  const content = activeTab && !activeTab.loading && !activeTab.previewError && !activeTab.textPreviewTruncated
    ? activeTab.content : undefined;
  const { images, pending } = useHtmlPreviewImages(
    content, activeTab?.sourcePath || activeTab?.title || '', activeTab?.id,
  );
  const showVisualization = activeTab && getFilePreviewView(activeTab) === 'preview'
    && shouldUseHtmlVisualization(activeTab.contentSize, 'visualization');
  const sandboxedHtmlDocument = useMemo(() => (
    showVisualization && content !== undefined && !pending
      ? buildSandboxedHtmlDocument(content, theme, { images })
      : ''
  ), [activeTab?.id, content, images, pending, showVisualization, theme]);
  return { sandboxedHtmlDocument, images, pending };
}
