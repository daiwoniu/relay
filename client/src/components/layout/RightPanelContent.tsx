import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Dispatch, type RefObject, type SetStateAction } from 'react';
import ReactMarkdown from 'react-markdown';
import { featureAction } from '../../analytics/features';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import type { RightPanelTab } from '../../stores/chat';
import Tooltip from '../ui/Tooltip';
import ContextMenu, { type ContextMenuItem } from '../ui/ContextMenu';
import { useAuth } from '../../auth/AuthContext';
import IconActionButton from '../ui/IconActionButton';
import ExpandCornersIcon from '../ui/ExpandCornersIcon';
import Modal from '../ui/Modal';
import FileTypeIcon from '../messages/FileTypeIcon';
import PageHostingIcon from '../icons/PageHostingIcon';
import { MenuIcon } from '../icons/MenuIcon';
import ProgressiveCodePreview from './ProgressiveCodePreview';
import { formatGitDiffHunkHeader } from './git-diff-hunk';
import { readFileGitDiff, revealFileInExplorer, type FileGitDiffResult } from '../../api/filesystem';
import PreviewState from './PreviewState';
import ImageFilePreview from './ImageFilePreview';
import { getFilePreviewView, isMarkdownPreview, markdownLineAtViewport, markdownLineTarget, supportsRenderedPreview, type FilePreviewView } from './file-preview-view';
import { attachPreviewScrollRestoration, type PreviewScrollPosition } from './preview-scroll-restoration';
import { revealPreviewTab } from './preview-tab-scroll';
import { buildStandaloneHtmlPreview } from './html-preview-document';
import type { HtmlPreviewImages } from './html-preview-images';
import {
  buildCodePreviewMarkdown,
  buildPreviewLineNumbers,
  hasPreviewLine,
  isLargeCodePreview,
  MAX_PREVIEW_LINE_NUMBERS,
} from './file-preview-lines';
import {
  formatFileMetadataSize,
  formatFileMetadataTime,
  getFileMetadataTypeLabel,
} from './file-preview-metadata';

const SESSION_LIST_MIN_WIDTH = 264;
const SESSION_LIST_MAX_WIDTH = 520;
const SESSION_LIST_DEFAULT_WIDTH = 280;
const SESSION_LIST_DIVIDER_WIDTH = 8;
const SESSION_LIST_PREVIEW_MIN_WIDTH = 330;

const PREVIEW_ACTION_ICON_PATHS: Record<string, string> = {
  explorer: 'M2.5 4h4l1.5 1.5h5.5v6.75h-11z',
  refresh: 'M13 6a5.2 5.2 0 10.2 3M13 2.5V6H9.5',
  open: 'M9 2.5h4.5V7M13 3 7 9M6 3H3.5a1 1 0 0 0-1 1v8.5a1 1 0 0 0 1 1H12a1 1 0 0 0 1-1V10',
  download: 'M8 2v8m0 0L5 7m3 3l3-3M3 13h10',
};
const PdfDocumentPreview = lazy(() => import('./PdfDocumentPreview'));
const WordDocumentPreview = lazy(() => import('./WordDocumentPreview'));
const SpreadsheetPreview = lazy(() => import('./SpreadsheetPreview'));
const ArchivePreview = lazy(() => import('./ArchivePreview'));
const MediaFilePreview = lazy(() => import('./MediaFilePreview'));
const MarkdownFilePreview = lazy(() => import('./MarkdownFilePreview'));

function sourceLineAtViewport(viewport: HTMLElement): number | undefined {
  const code = viewport.querySelector<HTMLElement>('.right-panel-code-frame > pre > code');
  if (!code) return undefined;
  const height = parseFloat(getComputedStyle(code).lineHeight);
  if (!(height > 0)) return undefined;
  const hiddenHeight = viewport.getBoundingClientRect().top - code.getBoundingClientRect().top;
  return Math.max(1, 1 + Math.floor(hiddenHeight / height));
}

type PreviewLineLocation = { node: HTMLElement; offset: number; height?: number };

function flashPreviewLocation(viewport: HTMLElement, indicator: HTMLElement, { node, offset, height }: PreviewLineLocation) {
  const viewportBounds = viewport.getBoundingClientRect();
  const bounds = node.getBoundingClientRect();
  const top = bounds.top + offset - viewportBounds.top - viewport.clientTop;
  const left = bounds.left - viewportBounds.left - viewport.clientLeft;
  const visibleTop = Math.max(0, top);
  const visibleLeft = Math.max(0, left);
  const visibleHeight = Math.min(viewport.clientHeight, top + (height ?? bounds.height)) - visibleTop;
  const visibleWidth = Math.min(viewport.clientWidth, left + bounds.width) - visibleLeft;
  if (visibleHeight <= 0 || visibleWidth <= 0 || typeof indicator.animate !== 'function') return undefined;
  const position = {
    top: `${visibleTop + viewport.scrollTop}px`,
    left: `${visibleLeft + viewport.scrollLeft}px`,
    height: `${visibleHeight}px`,
    width: `${visibleWidth}px`,
  };
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const opacity = reducedMotion ? [1, 1, 0] : [1, 0.25, 0.85, 0];
  return indicator.animate(opacity.map((value) => ({ ...position, opacity: value })), { duration: 1000 });
}

type MobileInfo = 'file-info' | null;

interface FileMetadataContentProps {
  filePath: string;
  metadata: RightPanelTab['fileMetadata'];
  loading?: boolean;
  error?: RightPanelTab['fileMetadataError'];
  copiedPath: boolean;
  onCopyPath: (filePath: string) => void;
}

export function getFileName(filePath: string): string {
  return filePath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || filePath;
}

function FileMetadataContent({ filePath, metadata, loading, error, copiedPath, onCopyPath }: FileMetadataContentProps) {
  if (loading) return <PreviewState compact tone="loading" title="正在加载文件信息" />;
  if (!metadata) {
    const message = typeof error === 'string' ? error : error?.message;
    const errorTone = message?.includes('临时授权') ? 'warning' : 'danger';
    return <PreviewState compact tone={errorTone} title="文件信息不可用" error={error} description={message || '暂时无法读取文件信息'} />;
  }
  const resolvedPath = metadata.path || filePath;
  const fileName = getFileName(resolvedPath);

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex min-w-0 items-center gap-2">
        <FileTypeIcon filePath={resolvedPath} size={18} className="shrink-0 text-[var(--color-text-secondary)]" />
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-[var(--color-text)]">{fileName}</div>
          <div className="mt-0.5 text-[11px] text-[var(--color-text-tertiary)]">
            {getFileMetadataTypeLabel(resolvedPath)} · {formatFileMetadataSize(metadata.size)}
          </div>
        </div>
      </div>
      <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1.5 text-xs">
        <dt className="text-[var(--color-text-tertiary)]">修改时间</dt>
        <dd className="text-[var(--color-text-secondary)]">{formatFileMetadataTime(metadata.modifiedAt)}</dd>
        <dt className="text-[var(--color-text-tertiary)]">创建时间</dt>
        <dd className="text-[var(--color-text-secondary)]">{formatFileMetadataTime(metadata.createdAt)}</dd>
      </dl>
      <div className="border-t border-[var(--color-border-light)] pt-2">
        <div className="mb-1 text-[11px] text-[var(--color-text-tertiary)]">完整路径</div>
        <div className="flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1 break-all text-xs leading-5 text-[var(--color-text-secondary)]">{resolvedPath}</div>
          <IconActionButton
            label={copiedPath ? '路径已复制' : '复制文件路径'}
            variant="neutral"
            tooltip={false}
            onClick={() => onCopyPath(resolvedPath)}
            className="h-7 w-7 shrink-0"
          >
            {copiedPath ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8.5l3 3 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.3"/><path d="M3 10V4.5A1.5 1.5 0 014.5 3H10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg>
            )}
          </IconActionButton>
        </div>
      </div>
    </div>
  );
}

interface RightPanelContentProps {
  settingsOpen?: boolean;
  settingsPanel?: ReactNode;
  onOpenSettings?: () => void;
  onCloseSettings?: () => void;
  updating?: boolean;
  tabs: RightPanelTab[];
  activeTab: RightPanelTab | undefined;
  activeTabId: string | null;
  isMobile: boolean;
  isMaximized: boolean;
  rightPanelPinned: boolean;
  copiedPath: boolean;
  mobileInfo: MobileInfo;
  compressingTabId: string | null;
  downloading?: boolean;
  isHtmlPreview: boolean;
  htmlPreviewImages?: HtmlPreviewImages;
  htmlPreviewImagesPending: boolean;
  sandboxedHtmlDocument: string;
  htmlPreviewHeight: number;
  htmlIframeRef: RefObject<HTMLIFrameElement | null>;
  htmlPreviewScrollRef: RefObject<HTMLDivElement | null>;
  requestSignal?: AbortSignal;
  onSelectTab: (id: string) => void;
  onCloseTab: (tab: RightPanelTab) => void;
  onHidePanel: () => void;
  onTogglePinned: () => void;
  setIsMaximized: Dispatch<SetStateAction<boolean>>;
  onCloseAllTabs: () => void;
  onCopyPath: (filePath: string) => void;
  onDownload: (tab: RightPanelTab) => void;
  onCompressedPreview: (tab: RightPanelTab) => void;
  onPreviewView: (mode: FilePreviewView, previewLine?: RightPanelTab['previewLine']) => void;
  sessionChanges?: {
    id: string;
    open: boolean;
    compact: boolean;
    count?: number;
    incomplete?: boolean;
    returnToList: boolean;
    onToggle: () => void;
    list: ReactNode;
    buttonRef: RefObject<HTMLButtonElement | null>;
  };
  onRefresh: (tab: RightPanelTab) => void;
  setMobileInfo: Dispatch<SetStateAction<MobileInfo>>;
}

export default function RightPanelContent({
  settingsOpen = false, settingsPanel, onOpenSettings, onCloseSettings, updating = false, sessionChanges,
  tabs,
  activeTab,
  activeTabId,
  isMobile,
  isMaximized,
  rightPanelPinned,
  copiedPath,
  mobileInfo,
  compressingTabId,
  downloading = false,
  isHtmlPreview,
  htmlPreviewImages,
  htmlPreviewImagesPending,
  sandboxedHtmlDocument,
  htmlPreviewHeight,
  htmlIframeRef,
  htmlPreviewScrollRef,
  requestSignal,
  onSelectTab,
  onCloseTab,
  onHidePanel,
  onTogglePinned,
  setIsMaximized,
  onCloseAllTabs,
  onCopyPath,
  onDownload,
  onCompressedPreview,
  onPreviewView,
  onRefresh,
  setMobileInfo,
}: RightPanelContentProps) {
  const { user } = useAuth();
  const [moreMenu, setMoreMenu] = useState<{tabId:string;rect:DOMRect}|null>(null);
  const [expandedActions, setExpandedActions] = useState(false);
  const [explorerStatus, setExplorerStatus] = useState<{ tabId: string; opening: boolean; error?: string } | null>(null);
  const contextRef = useRef<HTMLDivElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const pathMeasureRef = useRef<HTMLSpanElement>(null);
  const pathShieldRef = useRef<HTMLSpanElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const extraActionsRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => setMoreMenu(null), [activeTabId, activeTab?.id, settingsOpen]);
  const hasTabs = tabs.length > 0;
  const splitSessionList = !!sessionChanges?.open && !sessionChanges.compact;
  const previewLayout = useRef<HTMLDivElement>(null);
  const settingsSidebar = useRef<HTMLElement>(null);
  const [preferredListWidth, setPreferredListWidth] = useState(SESSION_LIST_DEFAULT_WIDTH);
  const [availableListWidth, setAvailableListWidth] = useState(SESSION_LIST_MAX_WIDTH);
  const listWidth = Math.min(preferredListWidth, availableListWidth);
  const listDrag = useRef<{ pointerId: number; startX: number; startWidth: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const layout = previewLayout.current;
    if (!splitSessionList || !layout) return;
    const sidebar = settingsSidebar.current;
    const measure = () => {
      const space = layout.clientWidth - (sidebar?.offsetWidth ?? 0)
        - SESSION_LIST_DIVIDER_WIDTH - SESSION_LIST_PREVIEW_MIN_WIDTH;
      setAvailableListWidth(Math.max(SESSION_LIST_MIN_WIDTH, Math.min(SESSION_LIST_MAX_WIDTH, space)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    if (sidebar) observer.observe(sidebar);
    return () => { observer.disconnect(); listDrag.current = null; };
  }, [splitSessionList, settingsOpen]);
  const tabsScrollRef = useRef<HTMLDivElement>(null);
  const selectedTabRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = tabsScrollRef.current;
    const selected = selectedTabRef.current;
    if (!activeTab || !container || !selected) return;
    const reveal = () => revealPreviewTab(container, selected);
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeTab?.id, tabs.length]);
  useLayoutEffect(() => {
    // Reopening the already selected file starts a new load without changing its id.
    if (activeTab?.loading && tabsScrollRef.current && selectedTabRef.current) revealPreviewTab(tabsScrollRef.current, selectedTabRef.current);
  }, [activeTab?.id, activeTab?.loading]);
  const previewView = activeTab ? getFilePreviewView(activeTab) : 'source';
  const largeCodePreview = Boolean(activeTab?.language && isLargeCodePreview(activeTab.contentSize));
  const canOpenStandalone = Boolean(
    isHtmlPreview && activeTab && !activeTab.loading && !activeTab.previewError && !activeTab.textPreviewTruncated && !htmlPreviewImagesPending,
  );
  const standaloneUrlRef = useRef('');
  useLayoutEffect(() => () => {
    if (standaloneUrlRef.current) URL.revokeObjectURL(standaloneUrlRef.current);
    standaloneUrlRef.current = '';
  }, [activeTab?.id, activeTab?.content, activeTab?.title, canOpenStandalone, htmlPreviewImages]);
  const externalPath = Boolean(activeTab?.fileAccessToken);
  const canAddHosting = user?.role==='admin' && /\.html?$/i.test(activeTab?.sourcePath||activeTab?.title||'') && !activeTab?.previewError;
  const canRevealInExplorer = activeTab?.fileMetadata?.canRevealInExplorer === true;
  async function openInExplorer(tab: RightPanelTab) {
    setExplorerStatus({ tabId: tab.id, opening: true });
    try {
      await revealFileInExplorer(tab.sourcePath || tab.title, tab.fileAccessToken);
      setExplorerStatus(null);
    } catch (cause) {
      setExplorerStatus({
        tabId: tab.id,
        opening: false,
        error: cause instanceof Error ? cause.message : '暂时无法在资源管理器中打开',
      });
    }
  }
  const extraActions: ContextMenuItem[] = activeTab ? [
    ...(canRevealInExplorer ? [{
      id: 'explorer',
      label: explorerStatus?.opening && explorerStatus.tabId === activeTab.id ? '正在打开资源管理器…' : '在资源管理器中打开',
      disabled: explorerStatus?.opening || activeTab.fileMetadataLoading,
      onSelect: () => openInExplorer(activeTab),
    }] : []),
    {id:'refresh',label:'刷新文件',disabled:activeTab.loading,onSelect:()=>onRefresh(activeTab)},
    ...(canOpenStandalone ? [{ id: 'open', label: '在新标签页打开 HTML', onSelect: () => {
      featureAction('file_preview', 'open_external', 'preview_toolbar');
      if (!standaloneUrlRef.current) {
        const html = buildStandaloneHtmlPreview(activeTab.content, activeTab.title, htmlPreviewImages);
        standaloneUrlRef.current = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      }
      window.open(standaloneUrlRef.current, '_blank', 'noopener,noreferrer');
    } }] : []),
    {id:'download',label:downloading?'正在下载文件':'下载文件',disabled:downloading||activeTab.loading,onSelect:()=>onDownload(activeTab)},
    ...(canAddHosting?[{id:'hosting',label:'添加托管',disabled:activeTab.loading,onSelect:()=>{window.dispatchEvent(new CustomEvent('relay:open-page-hosting',{detail:{path:activeTab.sourcePath||activeTab.title}}));}}]:[]),
  ].map(action=>({...action,icon:action.id==='hosting'?<PageHostingIcon size={15}/>:<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d={PREVIEW_ACTION_ICON_PATHS[action.id]} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>})) : [];
  useLayoutEffect(() => {
    const row=contextRef.current, input=pathInputRef.current, text=pathMeasureRef.current;
    const actions=actionsRef.current, extra=extraActionsRef.current;
    const shield=pathShieldRef.current;
    if(!row||!input||!text||!actions||!extra) return;
    const measure=()=>{
      const rowStyle=getComputedStyle(row), inputStyle=getComputedStyle(input);
      text.style.font=inputStyle.font;
      text.style.letterSpacing=inputStyle.letterSpacing;
      const pixels=(value:string)=>parseFloat(value)||0;
      const available=row.clientWidth-pixels(rowStyle.paddingLeft)-pixels(rowStyle.paddingRight);
      const shieldWidth=shield ? shield.getBoundingClientRect().width+pixels(getComputedStyle(shield).marginRight) : 0;
      const pathWidth=shieldWidth+text.getBoundingClientRect().width+pixels(inputStyle.paddingLeft)+pixels(inputStyle.paddingRight)+pixels(inputStyle.borderLeftWidth)+pixels(inputStyle.borderRightWidth);
      // Always compare the full toolbar, even while extras are collapsed, to avoid resize oscillation.
      const moreWidth=moreButtonRef.current?.getBoundingClientRect().width;
      const fullActionsWidth=actions.getBoundingClientRect().width+(moreWidth===undefined?0:extra.getBoundingClientRect().width-moreWidth);
      const fits=pathWidth+fullActionsWidth+pixels(rowStyle.columnGap)+2<=available;
      setExpandedActions(fits);
      if(fits) setMoreMenu(null);
    };
    measure();
    const resize=new ResizeObserver(measure);
    for(const element of [row,actions,extra,text])resize.observe(element);
    if(shield)resize.observe(shield);
    const theme=new MutationObserver(measure);
    theme.observe(document.documentElement,{attributes:true,attributeFilter:['class','style','data-text-scale','data-theme']});
    document.fonts?.addEventListener('loadingdone',measure);
    return()=>{resize.disconnect();theme.disconnect();document.fonts?.removeEventListener('loadingdone',measure);};
  },[activeTab?.id,activeTab?.title,externalPath,settingsOpen,isMobile,canOpenStandalone,canAddHosting,canRevealInExplorer]);
  const codeMarkdown = useMemo(
    () => largeCodePreview ? '' : activeTab?.language ? buildCodePreviewMarkdown(activeTab.content, activeTab.language) : '',
    [activeTab?.content, activeTab?.language, largeCodePreview],
  );
  const lineNumbers = useMemo(
    () => largeCodePreview ? [] : activeTab?.language ? buildPreviewLineNumbers(activeTab.content) : [],
    [activeTab?.content, activeTab?.language, largeCodePreview],
  );
  const [gitDiffResult, setGitDiffResult] = useState<{ tabId: string; result: FileGitDiffResult } | null>(null);
  const [gitDiffError, setGitDiffError] = useState<{ tabId: string; message: string } | null>(null);
  useEffect(() => {
    setGitDiffResult(null);
    setGitDiffError(null);
    if (!activeTab || activeTab.loading || activeTab.previewError || !activeTab.language || activeTab.textPreviewTruncated) return;
    const controller = new AbortController();
    const sourcePath = activeTab.sourcePath || activeTab.title;
    void readFileGitDiff(sourcePath, activeTab.fileAccessToken, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setGitDiffResult({ tabId: activeTab.id, result }); })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setGitDiffError({ tabId: activeTab.id, message: error instanceof Error ? error.message : '读取失败' });
      });
    return () => controller.abort();
  }, [activeTab?.id, activeTab?.loading, activeTab?.previewError, activeTab?.language, activeTab?.textPreviewTruncated, activeTab?.fileAccessToken, activeTab?.sourcePath, activeTab?.title]);
  const gitDiff = gitDiffResult && gitDiffResult.tabId === activeTab?.id && gitDiffResult.result.changed ? gitDiffResult.result.diff : null;
  const showGitDiff = previewView === 'git-diff';
  const imageUrl = !showGitDiff && !activeTab?.previewError && activeTab?.isImage ? activeTab.imageUrl : undefined;
  const showingImage = Boolean(imageUrl);
  const gitDiffLines = useMemo(() => {
    const start = gitDiff?.indexOf('\n@@') ?? -1;
    return start < 0 ? ['无逐行变更'] : gitDiff!.slice(start + 1).split('\n');
  }, [gitDiff]);
  const newFileDiff = gitDiff?.includes('\n--- /dev/null\n') ?? false;
  const renderedPreview = Boolean(activeTab && supportsRenderedPreview(activeTab));
  const markdownPreview = previewView === 'preview' && isMarkdownPreview(activeTab);
  const requestedLine = activeTab?.previewLine;
  const line = useMemo(
    () => activeTab && requestedLine && hasPreviewLine(activeTab.content, requestedLine.number) ? requestedLine.number : undefined,
    [activeTab?.content, requestedLine],
  );
  // Keep the position of each file/view, including while hidden or refreshing.
  const scrollPositions = useRef(new Map<string, PreviewScrollPosition>());
  const handledLineRequests = useRef({
    source: new WeakMap<NonNullable<RightPanelTab['previewLine']>, number>(),
    preview: new WeakMap<NonNullable<RightPanelTab['previewLine']>, number>(),
  });
  const consumedLineFlashes = useRef(new WeakSet<NonNullable<RightPanelTab['previewLine']>>());
  const lineFlashRef = useRef<HTMLDivElement>(null);
  const scrollKey = activeTab ? `${activeTab.id}:${previewView}` : null;
  const selectView = (mode: FilePreviewView) => {
    let request: RightPanelTab['previewLine'];
    if (mode !== previewView && requestedLine?.flash) consumedLineFlashes.current.add(requestedLine);
    const viewport = htmlPreviewScrollRef.current;
    if (viewport && scrollKey && isMarkdownPreview(activeTab) && mode !== previewView && mode !== 'git-diff' && previewView !== 'git-diff') {
      const handled = handledLineRequests.current[previewView];
      // Keep the cited line when the reader switches views without scrolling away from it.
      const aligned = requestedLine && handled.get(requestedLine) === viewport.scrollTop;
      const readLine = previewView === 'source' ? sourceLineAtViewport : markdownLineAtViewport;
      const number = aligned && line !== undefined ? line : readLine(viewport);
      if (number !== undefined) {
        request = { number };
        handled.set(request, viewport.scrollTop);
        scrollPositions.current.set(scrollKey, { top: viewport.scrollTop, left: viewport.scrollLeft });
      }
    }
    onPreviewView(mode, request);
  };
  const hasText = Boolean(activeTab?.language && !activeTab.previewError);
  const modes: FilePreviewView[] = [
    ...(renderedPreview ? ['preview'] as const : []),
    'source',
    ...(gitDiff !== null || showGitDiff ? ['git-diff'] as const : []),
  ];
  const previewModeControl = hasText && modes.length > 1 ? (
    <div className="workspace-preview-viewbar theme-region-section">
      <div className="workspace-preview-modes" role="group" aria-label={isHtmlPreview ? 'HTML 预览模式' : '文件预览模式'}>
        {modes.map((mode) => {
          const disabled = mode === 'preview' && (largeCodePreview || activeTab?.textPreviewTruncated);
          return <Tooltip key={mode} content="大文件或截断内容请使用源码视图" disabled={isMobile || !disabled} placement="bottom" className="workspace-preview-mode-hint"><button type="button" aria-pressed={previewView === mode} disabled={disabled} onClick={() => selectView(mode)}>
            {mode === 'preview' ? (isHtmlPreview ? '可视化' : '预览') : mode === 'source' ? (renderedPreview ? '源码' : '内容') : 'Git 变更'}
          </button></Tooltip>;
        })}
      </div>
    </div>
  ) : null;

  useLayoutEffect(() => {
    const element = htmlPreviewScrollRef.current;
    if (!element || !scrollKey || activeTab?.loading) return;
    if (showingImage) {
      element.scrollTo(0, 0);
      return;
    }
    const savePosition = (position: PreviewScrollPosition) => scrollPositions.current.set(scrollKey, position);
    const alignWith = (node: HTMLElement, offset = 0) => {
      const nodeTop = node.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
      return { top: Math.max(0, nodeTop + offset - element.clientHeight / 3), left: 0 };
    };
    const handled = previewView === 'git-diff' ? undefined : handledLineRequests.current[previewView];
    const saveLinePosition = (position: PreviewScrollPosition) => {
      if (requestedLine && handled && !handled.has(requestedLine)) handled.set(requestedLine, position.top);
      savePosition(position);
    };
    const shouldFlash = requestedLine?.flash && !consumedLineFlashes.current.has(requestedLine);
    if (line !== undefined && requestedLine && handled && (!handled.has(requestedLine) || shouldFlash)) {
      const resolveLocation = (): PreviewLineLocation | undefined => {
        if (markdownPreview && !activeTab?.previewError) {
          const article = element.querySelector<HTMLElement>('.workspace-preview-markdown');
          if (!article) return undefined;
          const block = article.querySelector<HTMLElement>('[data-preview-line-target]') ?? article;
          return markdownLineTarget(block, line);
        }
        if (previewView !== 'source') return undefined;
        const code = element.querySelector<HTMLElement>('.right-panel-code-frame > pre > code');
        if (!code) return undefined;
        const height = parseFloat(getComputedStyle(code).lineHeight);
        if (height > 0) return { node: code, offset: (line - 1) * height, height };
      };
      if (!activeTab?.previewError && (markdownPreview || (previewView === 'source' && activeTab?.language))) {
        let animation: Animation | undefined;
        let flashFrame: number | undefined;
        let location: PreviewLineLocation | undefined;
        const detach = attachPreviewScrollRestoration(element, () => {
          location = resolveLocation();
          if (location) return alignWith(location.node, location.offset);
        }, saveLinePosition, {
          isContentComplete: () => !largeCodePreview || Boolean(location?.node.hasAttribute('data-preview-complete')),
          onRestored: () => {
            if (!shouldFlash) return;
            flashFrame = window.requestAnimationFrame(() => {
              consumedLineFlashes.current.add(requestedLine);
              if (location && lineFlashRef.current) animation = flashPreviewLocation(element, lineFlashRef.current, location);
            });
          },
        });
        return () => {
          detach();
          if (flashFrame !== undefined) window.cancelAnimationFrame(flashFrame);
          animation?.cancel();
        };
      }
    }
    return attachPreviewScrollRestoration(element, scrollPositions.current.get(scrollKey), savePosition);
  }, [scrollKey, activeTab?.loading, activeTab?.previewError, line, requestedLine, previewView, markdownPreview, largeCodePreview, htmlPreviewScrollRef, showingImage]);
  useEffect(() => {
    const ids = new Set(tabs.map((tab) => tab.id));
    for (const key of scrollPositions.current.keys()) {
      if (!ids.has(key.slice(0, key.lastIndexOf(':')))) scrollPositions.current.delete(key);
    }
  }, [tabs]);

  return (
    <>
      <div className="workspace-preview-tabs">
        {sessionChanges && (
          <div className="session-file-changes-tab" data-open={sessionChanges.open || undefined}>
            <button type="button" ref={sessionChanges.buttonRef} className="session-file-changes-toggle"
              aria-controls={sessionChanges.id} aria-expanded={sessionChanges.open} onClick={sessionChanges.onToggle}
              data-file-preview-trigger>
              {sessionChanges.compact && !sessionChanges.open && sessionChanges.returnToList && activeTab
                ? <span aria-hidden="true">‹</span>
                : <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5 4h8M5 8h8M5 12h8M2.5 4h.1m-.1 4h.1m-.1 4h.1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>}
              <span className="session-file-changes-toggle__label">{sessionChanges.compact && !sessionChanges.open && sessionChanges.returnToList && activeTab ? '返回改动清单' : '本会话改动'}</span>
              {sessionChanges.count !== undefined && <span className="session-file-changes-toggle__count">{sessionChanges.count}</span>}
            </button>
            {sessionChanges.incomplete && (
              <Tooltip asChild pinOnClick placement="bottom" content="部分改动可能未记录，清单可能不完整。">
                <button type="button" className="session-file-changes-tab__notice" aria-label="会话改动记录说明"
                  onClick={() => featureAction('file_preview', 'details', 'preview_toolbar')}>
                  <MenuIcon type="info" size={15} />
                </button>
              </Tooltip>
            )}
          </div>
        )}
        <div ref={tabsScrollRef} className={`workspace-preview-tabs__scroll scrollbar-thin${sessionChanges?.open && sessionChanges.compact ? ' is-session-list' : ''}`}
          inert={sessionChanges?.open && sessionChanges.compact} role="group" aria-label="已打开文件">
          {!hasTabs && !sessionChanges && (
            <div className="flex items-center px-3 text-sm font-medium text-[var(--color-text-secondary)] select-none">文件预览</div>
          )}
          {tabs.map((tab) => (
            <div key={tab.id} ref={tab.id === activeTabId ? selectedTabRef : undefined} className="workspace-preview-tab-wrap">
              <div className={`workspace-preview-tab group${tab.id === activeTabId ? ' is-active theme-region-section' : ''}`}>
                <Tooltip overflowOnly content={getFileName(tab.title)} disabled={isMobile} placement="bottom" className="workspace-preview-tab-label">
                <button
                  type="button"
                  aria-pressed={tab.id === activeTabId}
                  onClick={() => onSelectTab(tab.id)}
                  className="workspace-preview-tab__trigger"
                >
                  <FileTypeIcon filePath={tab.sourcePath || tab.title} size={12} className="shrink-0 text-[var(--color-text-tertiary)]" />
                  <span className="truncate">{tab.title.split(/[\\/]/).pop() || tab.title}</span>
                </button>
                </Tooltip>
                <IconActionButton
                  label="关闭文件"
                  variant="neutral"
                  tooltip={!isMobile}
                  className={`workspace-preview-tab__close ${isMobile ? 'is-mobile' : ''}`}
                  onClick={(event) => { event.stopPropagation(); onCloseTab(tab); }}
                >
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg>
                </IconActionButton>
                {tab.id === activeTabId && <div className="workspace-preview-tab__indicator" />}
              </div>
            </div>
          ))}
        </div>
        <div className="workspace-preview-panel-actions">
          {onOpenSettings && <IconActionButton label="预览设置" variant="neutral" tooltip={!isMobile} aria-pressed={settingsOpen} onClick={settingsOpen ? onCloseSettings : onOpenSettings} className="workspace-preview-panel-action"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M10 3h4l.6 2.4 1.3.8 2.4-.7 2 3.5-1.8 1.7v2.6l1.8 1.7-2 3.5-2.4-.7-1.3.8L14 21h-4l-.6-2.4-1.3-.8-2.4.7-2-3.5 1.8-1.7v-2.6L3.7 9l2-3.5 2.4.7 1.3-.8L10 3Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/><circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.5"/></svg></IconActionButton>}
          {isMobile ? (
            <IconActionButton
              label="返回会话并保留预览文件"
              variant="neutral"
              tooltip={false}
              onClick={onHidePanel}
              className="workspace-preview-panel-action"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10.5 3.5L6 8l4.5 4.5M6.5 8H14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
            </IconActionButton>
          ) : (
            <IconActionButton
              label={rightPanelPinned ? '取消固定预览面板' : '固定预览面板'}
              variant="neutral"
              tooltip
              tooltipPlacement="bottom"
              aria-pressed={rightPanelPinned}
              onClick={onTogglePinned}
              className={`workspace-preview-panel-action${rightPanelPinned ? ' is-pressed' : ''}`}
            >
              {rightPanelPinned ? (
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9.5 1.5v3.5l3 4v2.5H3.5V9l3-4V1.5h3zM7.5 11v4" fill="currentColor"/></svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><g transform="rotate(-45 8 8)"><path d="M9.5 1.5v3.5l3 4v2.5H3.5V9l3-4V1.5h3z" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/><path d="M7.5 11v3.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></g></svg>
              )}
            </IconActionButton>
          )}
          {!isMobile && (
            <IconActionButton
              label={isMaximized ? '还原预览面板' : '最大化预览面板'}
              variant="neutral"
              tooltip
              tooltipPlacement="bottom"
              aria-pressed={isMaximized}
              onClick={() => {featureAction('file_preview',isMaximized?'restore':'maximize','preview_toolbar');setIsMaximized((maximized) => !maximized);}}
              className={`workspace-preview-panel-action${isMaximized ? ' is-pressed' : ''}`}
            >
              <ExpandCornersIcon expanded={isMaximized} />
            </IconActionButton>
          )}
          <IconActionButton
            label="清空预览文件并关闭面板"
            variant="neutral"
            tooltip={!isMobile}
            tooltipPlacement="bottom"
            onClick={onCloseAllTabs}
            className="workspace-preview-panel-action"
          >
            <svg width="14" height="14" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          </IconActionButton>
        </div>
      </div>

      <div ref={previewLayout} className={`preview-settings-layout${sessionChanges?.open && sessionChanges.compact ? ' is-session-list' : ''}`}
        style={splitSessionList ? { '--session-file-list-width': `${listWidth}px` } as CSSProperties : undefined}>
      {sessionChanges?.list}
      {splitSessionList && (
        <div className="session-file-changes-divider" tabIndex={0} role="separator" aria-orientation="vertical"
          aria-label="调整会话改动清单宽度" aria-controls={sessionChanges.id}
          aria-valuemin={SESSION_LIST_MIN_WIDTH} aria-valuemax={availableListWidth} aria-valuenow={listWidth}
          onPointerDown={event => {
            if (event.button !== 0 || listDrag.current) return;
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture(event.pointerId);
            listDrag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: listWidth, width: listWidth };
          }}
          onPointerMove={event => {
            const drag = listDrag.current;
            if (drag?.pointerId !== event.pointerId) return;
            const next = Math.max(SESSION_LIST_MIN_WIDTH, Math.min(availableListWidth, drag.startWidth + event.clientX - drag.startX));
            if (next !== drag.width) {
              drag.width = next;
              setPreferredListWidth(next);
            }
          }}
          onLostPointerCapture={event => {
            const drag = listDrag.current;
            if (drag?.pointerId !== event.pointerId) return;
            listDrag.current = null;
            if (drag.width !== drag.startWidth) featureAction('file_preview', 'resize', 'preview_content');
          }}
          onKeyDown={event => {
            const widths: Record<string, number> = { ArrowLeft: listWidth - 10, ArrowRight: listWidth + 10,
              Home: SESSION_LIST_MIN_WIDTH, End: availableListWidth };
            if (!Object.prototype.hasOwnProperty.call(widths, event.key)) return;
            event.preventDefault();
            const next = Math.max(SESSION_LIST_MIN_WIDTH, Math.min(availableListWidth, widths[event.key]));
            if (next !== listWidth) {
              setPreferredListWidth(next);
              featureAction('file_preview', 'resize', 'keyboard');
            }
          }} />
      )}
      {settingsOpen && !isMobile && <aside ref={settingsSidebar} className="preview-settings-sidebar">{settingsPanel}</aside>}
      <div className="session-file-preview-content flex-1 min-w-0 flex flex-col overflow-hidden">
        {activeTab && (
            <div ref={contextRef} className="workspace-preview-context theme-region-section">
              <div className="workspace-preview-identity">
                {externalPath && (
                  <span ref={pathShieldRef} className="workspace-preview-path-shield" role="img" aria-label="项目目录外文件" title="项目目录外文件">
                    <MenuIcon type="shield" size={15} />
                  </span>
                )}
                <Tooltip overflowOnly content={activeTab.title} disabled={isMobile} placement="bottom" className="workspace-preview-path-hint">
                <input ref={pathInputRef} type="text" readOnly value={activeTab.title} onFocus={(event) => event.currentTarget.select()} className="workspace-preview-path" aria-label="文件路径" />
                </Tooltip>
                <span ref={pathMeasureRef} className="workspace-preview-path-measure" aria-hidden="true">{activeTab.title}</span>
              </div>
              <div ref={actionsRef} className="workspace-preview-file-actions">
              <IconActionButton label={copiedPath ? '路径已复制' : '复制文件路径'} variant="neutral" tooltip={!isMobile} onClick={() => onCopyPath(activeTab.sourcePath || activeTab.title)} className={isMobile ? 'h-10 w-10' : 'h-7 w-7'}>
                {copiedPath ? <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 8.5l3 3 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg> : <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.3"/><path d="M3 10V4.5A1.5 1.5 0 014.5 3H10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg>}
              </IconActionButton>
              <IconActionButton label="文件信息" variant="neutral" tooltip={!isMobile} onClick={() => setMobileInfo('file-info')} className={isMobile ? 'h-10 w-10' : 'h-7 w-7'}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" data-icon="file-metadata-info"><circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.3"/><path d="M8 7v4M8 4.8v.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
              </IconActionButton>
              <div ref={extraActionsRef} className={`workspace-preview-extra-actions${expandedActions?'':' is-measuring'}`} aria-hidden={!expandedActions} inert={!expandedActions}>
                {extraActions.map(action=><IconActionButton key={action.id} label={action.label} disabled={action.disabled} variant="neutral" tooltip={expandedActions&&!isMobile} onClick={()=>void action.onSelect()}>
                  {action.icon}
                </IconActionButton>)}
              </div>
              {!expandedActions&&<button ref={moreButtonRef} type="button" aria-label="更多文件操作" aria-haspopup="menu" aria-expanded={moreMenu?.tabId===activeTab.id} className={isMobile ? 'h-10 w-10 rounded-lg hover:bg-[var(--color-surface-hover)]' : 'h-7 w-7 rounded-lg hover:bg-[var(--color-surface-hover)]'} onClick={event=>setMoreMenu(moreMenu?null:{tabId:activeTab.id,rect:event.currentTarget.getBoundingClientRect()})}>⋯</button>}
              {!expandedActions&&moreMenu?.tabId===activeTab.id&&<ContextMenu open anchorRect={moreMenu.rect} mobile={isMobile} label="更多文件操作" onClose={()=>setMoreMenu(null)} items={extraActions} />}
              </div>
            </div>
        )}
        {explorerStatus?.error && explorerStatus.tabId === activeTab?.id && (
          <div role="alert" className="px-2.5 py-1 text-xs text-[var(--color-status-danger)]">{explorerStatus.error}</div>
        )}
        {!hasTabs ? (
          <PreviewState title="还没有打开文件" description={sessionChanges
            ? '从「本会话改动」选择文件，或在会话消息中点击文件链接。'
            : '在会话消息中点击文件链接，即可在这里预览内容。'} />
        ) : !activeTab ? null : activeTab.loading ? (
          <div className="flex-1 min-h-0 overflow-auto">
            <PreviewState tone="loading" title="正在读取文件" description="文件准备好后会自动显示。" />
          </div>
        ) : (
          <>
            {previewModeControl}
            {updating && <div className="workspace-preview-git-status" role="status">正在更新预览…</div>}
            {!showGitDiff && gitDiffError?.tabId === activeTab.id && <div className="workspace-preview-git-status" role="status">Git 变更暂不可用<button type="button" onClick={() => onRefresh(activeTab)}>重试</button></div>}
            <div ref={htmlPreviewScrollRef} className="workspace-preview-viewport flex-1 min-h-0 overflow-auto"
              role={showingImage ? undefined : 'region'} aria-label={showingImage ? undefined : '文件内容'} tabIndex={showingImage ? undefined : 0}>
              <div ref={lineFlashRef} className="workspace-preview-line-flash" aria-hidden="true" />
              {activeTab.textPreviewTruncated && !activeTab.previewError && <div className="workspace-preview-notice is-warning is-compact" role="status">文件 {formatFileMetadataSize(activeTab.contentSize ?? activeTab.fileMetadata?.size ?? NaN)}，{activeTab.textPreviewTruncationReason === 'output-size' ? '转换后的内容超过输出保护上限，请下载查看完整文件' : '超过当前预览容量'}；仅显示开头（最多 100 行 / 64 KB）。{activeTab.textPreviewTruncationReason !== 'output-size' && <button type="button" onClick={onOpenSettings}>调整预览容量</button>}</div>}
              {activeTab.previewError ? (
                <PreviewState
                  tone="danger"
                  title="文件预览失败"
                  description={activeTab.previewError}
                  action={/上限|过大|预览容量/.test(activeTab.previewError) && onOpenSettings ? <button type="button" className="workspace-preview-state__button" onClick={onOpenSettings}>调整预览容量</button> : undefined}
                />
              ) : showGitDiff && gitDiffError?.tabId === activeTab.id ? (
                <PreviewState tone="danger" title="Git 变更不可用" description={gitDiffError.message} action={<button type="button" className="workspace-preview-state__button" onClick={() => onRefresh(activeTab)}>刷新重试</button>} />
              ) : showGitDiff && gitDiffResult?.tabId !== activeTab.id ? (
                <PreviewState tone="loading" title="正在读取 Git 变更" />
              ) : showGitDiff && gitDiff === null ? (
                <PreviewState title="相对 HEAD 没有变更" action={<button type="button" className="workspace-preview-state__button" onClick={() => onPreviewView(renderedPreview ? 'preview' : 'source')}>返回文件内容</button>} />
              ) : showGitDiff ? (
                <div className="py-2 font-mono text-xs leading-5">
                  <div className="workspace-preview-diff-caption">当前文件相对 HEAD 的变更</div>
                  {gitDiffLines.length > 4000 && <div className="workspace-preview-notice is-info">仅显示前 4000 行。</div>}
                  {gitDiffLines.slice(0, 4000).map((line, index) => {
                    const hunk = line[0] === '@';
                    return <div key={index} className={`git-diff-row ${line[0] === '+' ? 'added' : line[0] === '-' ? 'removed' : hunk ? 'hunk' : ''}`}>{hunk ? formatGitDiffHunkHeader(line, newFileDiff) : line}</div>;
                  })}
                </div>
              ) : activeTab.mediaPreview ? (
                <Suspense fallback={<PreviewState tone="loading" title="正在加载播放器" />}>
                  <MediaFilePreview key={activeTab.mediaPreview.previewUrl} media={activeTab.mediaPreview} title={getFileName(activeTab.title)} downloading={downloading} onDownload={() => onDownload(activeTab)} />
                </Suspense>
              ) : activeTab.documentPreview ? (
              <Suspense fallback={<PreviewState tone="loading" title="正在加载文档预览" />}>
                  {activeTab.documentPreview.type === 'pdf-document' ? (
                  <PdfDocumentPreview document={activeTab.documentPreview} downloading={downloading} onDownload={() => onDownload(activeTab)} />
                  ) : activeTab.documentPreview.type === 'word-document' ? (
                    <WordDocumentPreview document={activeTab.documentPreview} />
                  ) : activeTab.documentPreview.type === 'archive' ? (
                    <ArchivePreview key={activeTab.id} archive={activeTab.documentPreview} />
                  ) : (
                    <SpreadsheetPreview document={activeTab.documentPreview} sourcePath={activeTab.sourcePath || activeTab.title} accessToken={activeTab.fileAccessToken} requestSignal={requestSignal} />
                  )}
                </Suspense>
              ) : imageUrl ? (
                <ImageFilePreview key={activeTab.id} src={imageUrl} title={activeTab.title} />
              ) : activeTab.compressedPreviewAvailable ? (
                <PreviewState
                  tone="warning"
                  title="需要生成轻量预览"
                  description={activeTab.content}
                  action={<button type="button" disabled={compressingTabId === activeTab.id} onClick={() => onCompressedPreview(activeTab)} className="workspace-preview-state__button">
                      {compressingTabId === activeTab.id ? '压缩中…' : '压缩后预览'}
                  </button>}
                />
              ) : previewView === 'preview' && isMarkdownPreview(activeTab) ? (
                <Suspense fallback={<PreviewState tone="loading" title="正在排版 Markdown" />}>
                  <MarkdownFilePreview content={activeTab.content} sourcePath={activeTab.sourcePath || activeTab.title} line={line} />
                </Suspense>
              ) : isHtmlPreview && previewView === 'preview' && htmlPreviewImagesPending ? (
                <PreviewState tone="loading" title="正在加载 HTML 图片" />
              ) : sandboxedHtmlDocument ? (
                <div className="min-h-full bg-transparent">
                  <iframe key={activeTab.id} ref={htmlIframeRef} className="block min-h-[20rem] w-full border-0 bg-transparent" sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={sandboxedHtmlDocument} style={{ height: `${htmlPreviewHeight}px` }} aria-label={`HTML 可视化：${activeTab.title}`} />
                </div>
              ) : activeTab.language ? (
                <div className="right-panel-code-preview markdown-body">
                  {largeCodePreview && !activeTab.textPreviewTruncated && <div className="workspace-preview-notice is-info right-panel-line-number-notice">大文件已关闭语法高亮和行号，正在分帧加载完整内容</div>}
                  {lineNumbers === null && <div className="workspace-preview-notice is-info right-panel-line-number-notice">行数超过 {MAX_PREVIEW_LINE_NUMBERS.toLocaleString()}，已隐藏行号以保证预览性能</div>}
                  <div className={`right-panel-code-frame ${largeCodePreview || lineNumbers === null ? 'is-line-number-hidden' : ''}`}>
                    {largeCodePreview ? (
                      <ProgressiveCodePreview key={activeTab.id} content={activeTab.content} />
                    ) : (
                      <>
                        {lineNumbers !== null && <pre className="right-panel-line-numbers" aria-hidden="true">{lineNumbers}</pre>}
                        <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>{codeMarkdown}</ReactMarkdown>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <div className="p-4 text-sm leading-relaxed text-[var(--color-text)] whitespace-pre-wrap break-words">{activeTab.content}</div>
              )}
            </div>
          </>
        )}
      </div>

      </div>
      <Modal open={settingsOpen && isMobile} onClose={() => onCloseSettings?.()} labelledBy="mobile-preview-settings-title" containerClassName="!items-end !p-0" contentClassName="preview-settings-mobile"><h2 id="mobile-preview-settings-title" className="sr-only">预览设置</h2>{settingsPanel}</Modal>
      <Modal open={mobileInfo === 'file-info' && Boolean(activeTab)} onClose={() => setMobileInfo(null)} labelledBy="preview-mobile-info-title" containerClassName={isMobile ? '!items-end !p-0' : ''} contentClassName={`w-full border border-[var(--color-overlay-border)] bg-[var(--color-overlay-surface)] p-4 shadow-[var(--color-overlay-shadow)] ${isMobile ? 'max-w-none rounded-t-2xl border-b-0' : 'max-w-sm rounded-2xl'}`}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <div id="preview-mobile-info-title" className="text-sm font-medium text-[var(--color-text)]">文件信息</div>
          <IconActionButton label="关闭文件信息" variant="neutral" tooltip={false} onClick={() => setMobileInfo(null)}><svg width="14" height="14" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg></IconActionButton>
        </div>
        {activeTab && <FileMetadataContent filePath={activeTab.sourcePath || activeTab.title} metadata={activeTab.fileMetadata} loading={activeTab.fileMetadataLoading} error={activeTab.fileMetadataError} copiedPath={copiedPath} onCopyPath={onCopyPath} />}
      </Modal>
    </>
  );
}
