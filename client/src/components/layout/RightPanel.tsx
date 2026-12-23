import { usePreviewPreferences, getEffectivePreviewPreferences } from '../../stores/preview-preferences';
import PreviewSettings from '../settings/PreviewSettings';
import { useEffect, useLayoutEffect, useRef, useCallback, useState, type ReactNode } from 'react';
import { localAction,featureAction } from '../../analytics/features';
import { tracker } from '../../analytics/tracker';
import type { RightPanelTab } from '../../stores/chat';
import { useChatStore } from '../../stores/chat';
import { readImagePreviewSource } from '../../api/filesystem';
import ConfirmDialog from '../ui/ConfirmDialog';
import FailureNotice from '../ui/FailureNotice';
import Tooltip from '../ui/Tooltip';
import { useOverlay } from '../ui/OverlayProvider';
import { copyToClipboard } from '../../utils/clipboard';
import { compressImageForPreview } from '../../utils/image-preview';
import { buildFilePreviewUpdate, disposeFilePreviewUpdate, getFilePreviewObjectUrl, EMPTY_FILE_PREVIEW_MODES } from './file-preview-state';
import { ApiError } from '../../api/client';
import type { FilePreviewView } from './file-preview-view';
import { filePreviewRequestManager } from './file-preview-request-manager';
import { completePreviewOperation, currentPreviewOperationTab, type PreviewOperationState } from './preview-operation-state';
import { filePreviewFailureOutcome } from './file-preview-failure';
import { readOpenedPreviewFile } from './preview-file-access';
import { generateUUID } from '../../utils/uuid';
import { downloadPreviewFile } from './file-preview-download';
import RightPanelContent, { getFileName } from './RightPanelContent';
import { useHtmlPreviewDocument } from './useHtmlPreviewDocument';
import { resolveCodexFileReferencePathResult } from '../messages/codex-file-directives';
import {
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  canDockRightPanel,
  clampRightPanelWidth,
  getRightPanelMaxWidth,
  getRightPanelWidthFromKey,
  storeRightPanelWidth,
} from '../../utils/right-panel-width';
import { HTML_PREVIEW_ANCHOR_MESSAGE, HTML_PREVIEW_HEIGHT_MESSAGE } from './html-preview-document';

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico'];

export function isImageFile(path: string): boolean {
  const lower = path.toLowerCase();
  return IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function getLanguageFromPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  const langMap: Record<string, string> = {
    ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx',
    py: 'python', go: 'go', rs: 'rust', java: 'java',
    c: 'c', cpp: 'cpp', cs: 'csharp', rb: 'ruby',
    php: 'php', swift: 'swift', kt: 'kotlin',
    json: 'json', yaml: 'yaml', yml: 'yaml',
    html: 'html', htm: 'html', css: 'css', scss: 'scss',
    md: 'markdown', sh: 'bash', sql: 'sql',
    xml: 'xml', toml: 'toml', ini: 'ini',
  };
  return langMap[ext] || 'plaintext';
}

interface Props {
  tabs: RightPanelTab[];
  activeTabId: string | null;
  panelVisible: boolean;
  width: number;
  dockableWidth?: number;
  onFloatingChatWidthChange?: (width: number | undefined) => void;
  onClose: () => void;
  onCloseTab: (tabId: string) => void;
  onSelectTab: (id: string) => void;
  fileOpenVersion?: number;
  sessionChanges?: {
    id: string;
    open: boolean;
    count?: number;
    incomplete?: boolean;
    returnToList: boolean;
    onToggle: () => void;
    onHide: () => void;
    list: ReactNode;
  };
}

export default function RightPanel({ tabs, activeTabId, panelVisible, width, dockableWidth, onFloatingChatWidthChange, onClose, onCloseTab, onSelectTab,
  fileOpenVersion = 0, sessionChanges }: Props) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const preferencesRevision = usePreviewPreferences(s => s.revision);
  const preferencesLoaded = usePreviewPreferences(s => s.loaded);
  const preferencesUserId = usePreviewPreferences(s => s.userId);
  const previewVersions = useRef(new Map<string, string>());
  const [updatingTabs, setUpdatingTabs] = useState<Record<string, number>>({});
  const panelRef = useRef<HTMLDivElement>(null);
  const htmlIframeRef = useRef<HTMLIFrameElement>(null);
  const htmlPreviewScrollRef = useRef<HTMLDivElement>(null);
  const setRightPanelWidth = useChatStore((s) => s.setRightPanelWidth);
  const hideRightPanel = useChatStore((s) => s.hideRightPanel);
  const rightPanelPinned = useChatStore((s) => s.rightPanelPinned);
  const toggleRightPanelPinned = useChatStore((s) => s.toggleRightPanelPinned);
  const closeAllRightPanelTabs = useChatStore((s) => s.closeAllRightPanelTabs);
  const updateRightPanelTab = useChatStore((s) => s.updateRightPanelTab);
  const { closeAllOverlays, closeOverlay, openOverlay } = useOverlay();
  const [isDragging, setIsDragging] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [compressOperations, setCompressOperations] = useState<PreviewOperationState>({});
  const downloadRequests = useRef(new Map<string, AbortController>());
  const [downloadStates, setDownloadStates] = useState<Record<string, { busy: boolean; error?: unknown }>>({});
  const cancelDownload = useCallback((tabId: string) => {
    downloadRequests.current.get(tabId)?.abort();
    downloadRequests.current.delete(tabId);
    setDownloadStates(state => {
      if (!(tabId in state)) return state;
      const next = { ...state }; delete next[tabId]; return next;
    });
  }, []);
  useEffect(() => {
    const ids = new Set(tabs.map(tab => tab.id));
    for (const id of downloadRequests.current.keys()) if (!ids.has(id)) cancelDownload(id);
    setDownloadStates(state => {
      const stale = Object.keys(state).filter(id => !ids.has(id));
      if (!stale.length) return state;
      const next = { ...state }; for (const id of stale) delete next[id]; return next;
    });
  }, [tabs, cancelDownload]);
  useEffect(() => () => {
    for (const request of downloadRequests.current.values()) request.abort();
    downloadRequests.current.clear();
  }, []);
  const requestIsCurrent = (tabId: string, generation: number) => filePreviewRequestManager.isCurrent(tabId, generation);
  const compressingTabId = currentPreviewOperationTab(compressOperations, activeTabId, requestIsCurrent);
  const [copiedPath, setCopiedPath] = useState(false);
  const [mobileInfo, setMobileInfo] = useState<'file-info' | null>(null);
  const [htmlPreviewSize, setHtmlPreviewSize] = useState({ tabId: '', height: 320 });
  const htmlPreviewHeight = htmlPreviewSize.tabId === activeTabId ? htmlPreviewSize.height : 320;
  const drag = useRef<{ pointerId: number; target: HTMLDivElement; startX: number; startWidth: number; initialStoredWidth: number } | null>(null);
  const panelWidthRef = useRef(width);

  const [viewportWidth, setViewportWidth] = useState(() => typeof window === 'undefined' ? RIGHT_PANEL_MAX_WIDTH : window.innerWidth);
  const isMobile = viewportWidth < 1024;
  useLayoutEffect(() => {
    if (!panelVisible) return;
    const onResize = () => setViewportWidth(window.innerWidth);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [panelVisible]);

  const isOpen = panelVisible;
  const wasOpen = useRef(isOpen);
  const settingsWidth = settingsOpen ? 290 : 0;
  const maxWidth = isMobile ? RIGHT_PANEL_MAX_WIDTH : getRightPanelMaxWidth(viewportWidth, settingsWidth);
  const displayedWidth = clampRightPanelWidth(width, maxWidth);
  const totalWidth = displayedWidth + settingsWidth;
  const canResize = isOpen && !isMobile && !isMaximized;
  const isDocked = canResize && canDockRightPanel(dockableWidth, totalWidth);
  const dockedChatWidth = isDocked && dockableWidth !== undefined ? dockableWidth - totalWidth : undefined;
  const lastDockedChatWidth = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!isOpen || isMobile || dockableWidth === undefined) {
      lastDockedChatWidth.current = undefined;
    } else if (dockedChatWidth !== undefined) {
      lastDockedChatWidth.current = dockedChatWidth;
    }
    // Preserve the chat column before paint when the preview leaves the flex row.
    onFloatingChatWidthChange?.(canResize && !isDocked ? lastDockedChatWidth.current : undefined);
  }, [canResize, dockableWidth, dockedChatWidth, isDocked, isMobile, isOpen, onFloatingChatWidthChange]);
  const effectiveWidth = isOpen ? (isMobile || isMaximized ? '100%' : `${totalWidth}px`) : '0px';
  useEffect(() => {
    if (!isOpen || isDocked || rightPanelPinned) return;
    const handleClick = (event: MouseEvent) => {
      if (event.target instanceof Element && !event.target.closest('[data-right-panel], [data-overlay-root], [data-file-preview-trigger], .md-link-file')) {
        hideRightPanel();
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [isOpen, isDocked, rightPanelPinned, hideRightPanel]);
  const activeTab = tabs.find((t) => t.id === activeTabId);
  const compactChanges = isMobile || (!isMaximized && displayedWidth < 720);
  const changesTakeOver = compactChanges && sessionChanges?.open === true;
  const processedFileOpenVersion = useRef(fileOpenVersion);
  const changesButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (processedFileOpenVersion.current === fileOpenVersion) return;
    processedFileOpenVersion.current = fileOpenVersion;
    if (changesTakeOver) {
      const focusWasInList = document.getElementById(sessionChanges.id)?.contains(document.activeElement);
      sessionChanges.onHide();
      if (focusWasInList) changesButton.current?.focus();
    }
  }, [changesTakeOver, fileOpenVersion, sessionChanges]);
  const downloadError = activeTab ? downloadStates[activeTab.id]?.error : undefined;
  const dismissDownloadFailure = useCallback(() => {
    if (!activeTabId) return;
    setDownloadStates(state => {
      if (!state[activeTabId]?.error) return state;
      return { ...state, [activeTabId]: { ...state[activeTabId], error: undefined } };
    });
  }, [activeTabId]);
  const isHtmlPreview = activeTab?.language === 'html' || activeTab?.language === 'htm';
  const { sandboxedHtmlDocument, images: htmlPreviewImages, pending: htmlPreviewImagesPending } =
    useHtmlPreviewDocument(isOpen && !changesTakeOver && isHtmlPreview ? activeTab : undefined);

  useEffect(() => {
    panelWidthRef.current = width;
  }, [width]);

  useEffect(() => {
    if (!panelVisible) {
      setIsMaximized(false);
      setSettingsOpen(false);
    }
  }, [panelVisible]);

  useEffect(() => {
    setMobileInfo(null);
  }, [activeTabId, panelVisible]);

  useEffect(() => {
    const handlePreviewMessage = (event: MessageEvent) => {
      if (event.source !== htmlIframeRef.current?.contentWindow) return;
      if (!event.data) return;
      if (event.data.type === HTML_PREVIEW_HEIGHT_MESSAGE) {
        const height = Number(event.data.height);
        if (!Number.isFinite(height)) return;
        setHtmlPreviewSize({ tabId: activeTabId ?? '', height: Math.min(20_000, Math.max(320, Math.ceil(height))) });
        return;
      }
      if (event.data.type !== HTML_PREVIEW_ANCHOR_MESSAGE) return;
      const top = Number(event.data.top);
      const scrollContainer = htmlPreviewScrollRef.current;
      const iframe = htmlIframeRef.current;
      if (!Number.isFinite(top) || !scrollContainer || !iframe) return;
      const iframeTop = iframe.getBoundingClientRect().top
        - scrollContainer.getBoundingClientRect().top
        + scrollContainer.scrollTop;
      scrollContainer.scrollTo({ top: Math.max(0, iframeTop + top), behavior: 'smooth' });
    };
    window.addEventListener('message', handlePreviewMessage);
    return () => window.removeEventListener('message', handlePreviewMessage);
  }, [activeTabId]);

  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !isOpen || downloadError) return;
      if (settingsOpen) {
        setSettingsOpen(false);
        return;
      }
      if (isMaximized) {
        setIsMaximized(false);
        return;
      }
      hideRightPanel();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [hideRightPanel, isMaximized, isOpen, downloadError, settingsOpen]);

  const handleDragStart = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      target: event.currentTarget,
      startX: event.clientX,
      startWidth: displayedWidth,
      initialStoredWidth: panelWidthRef.current,
    };
    closeAllOverlays();
    event.currentTarget.focus({ preventScroll: true });
    openOverlay('dragging', 'right-panel-resize');
    setIsDragging(true);
  };

  const updatePanelWidth = useCallback((nextWidth: number, persist = false) => {
    const clampedWidth = clampRightPanelWidth(nextWidth, maxWidth);
    if (clampedWidth === clampRightPanelWidth(panelWidthRef.current, maxWidth)) return;
    panelWidthRef.current = clampedWidth;
    setRightPanelWidth(clampedWidth);
    if (persist) storeRightPanelWidth(clampedWidth);
  }, [maxWidth, setRightPanelWidth]);

  const handleResizeKeyDown = useCallback((event: React.KeyboardEvent) => {
    const nextWidth = getRightPanelWidthFromKey(displayedWidth, event.key, maxWidth);
    if (nextWidth === null) return;
    event.preventDefault();
    if (nextWidth === displayedWidth) return;
    featureAction('file_preview', 'resize', 'keyboard');
    updatePanelWidth(nextWidth, true);
  }, [displayedWidth, maxWidth, updatePanelWidth]);

  const handleDragMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    updatePanelWidth(current.startWidth + current.startX - event.clientX);
  };
  const finishDrag = useCallback((pointerId?: number) => {
    const current = drag.current;
    if (!current || (pointerId !== undefined && current.pointerId !== pointerId)) return;
    drag.current = null;
    if (current.target.hasPointerCapture(current.pointerId)) current.target.releasePointerCapture(current.pointerId);
    if (panelWidthRef.current !== current.initialStoredWidth) {
      featureAction('file_preview', 'resize', 'preview_toolbar');
      storeRightPanelWidth(panelWidthRef.current);
    }
    setIsDragging(false);
  }, []);
  const handleDragEnd = (event: React.PointerEvent<HTMLDivElement>) => finishDrag(event.pointerId);

  useLayoutEffect(() => {
    if (!canResize) finishDrag();
  }, [canResize, finishDrag]);

  useEffect(() => {
    if (!isDragging) return;
    const handleBlur = () => finishDrag();
    const { style } = document.body;
    const previousCursor = style.cursor;
    const previousUserSelect = style.userSelect;
    window.addEventListener('blur', handleBlur);
    style.cursor = 'col-resize';
    style.userSelect = 'none';
    return () => {
      window.removeEventListener('blur', handleBlur);
      style.cursor = previousCursor;
      style.userSelect = previousUserSelect;
      closeOverlay('dragging', 'right-panel-resize');
    };
  }, [isDragging, closeOverlay, finishDrag]);


  const handlePreviewView = useCallback((mode: FilePreviewView, previewLine?: RightPanelTab['previewLine']) => {
    if (!activeTab) return;
    if(activeTab.previewView!==mode)tracker.action({feature:'file_preview',action:'mode',surface:'preview_toolbar',mode:mode==='git-diff'?'git_diff':mode==='preview'?'rendered':'source'});
    updateRightPanelTab(activeTab.id, {
      previewView: mode,
      ...(previewLine ? { previewLine } : {}),
      ...(isHtmlPreview && mode !== 'git-diff' ? { htmlPreviewMode: mode === 'preview' ? 'visualization' as const : 'source' as const } : {}),
    });
  }, [activeTab, isHtmlPreview, updateRightPanelTab]);

  const handleRefresh = useCallback(async (tab: RightPanelTab, mode: 'manual' | 'preferences' | 'restore' = 'manual') => {
    const preserve = mode === 'preferences';
    const operationId = mode === 'manual' ? generateUUID() : undefined;
    const report=operationId?tracker.captureResult({feature:'file_preview',action:'refresh',surface:'preview_toolbar',operationId}):()=>false;
    cancelDownload(tab.id);
    const sourcePath = tab.sourcePath || tab.title;
    // Tabs must retain their original absolute path, even after switching projects.
    const resolution = resolveCodexFileReferencePathResult(sourcePath);
    if (!resolution.ok) {
      report('invalid_input',{reasonCode:'INVALID_INPUT'});
      updateRightPanelTab(tab.id, {
        loading: false, previewError: resolution.reason,
        fileMetadataLoading: false, fileMetadataError: resolution.reason,
      });
      return;
    }
    if (!preserve) setHtmlPreviewSize({ tabId: tab.id, height: 320 });
    const request = filePreviewRequestManager.begin(tab.id, { retainAccessToken: true, retainObjectUrls: preserve });
    if (preserve) setUpdatingTabs(state => ({ ...state, [tab.id]: request.generation }));
    if (tab.fileAccessToken) filePreviewRequestManager.trackAccessToken(tab.id, request.generation, tab.fileAccessToken);
    if (!preserve) updateRightPanelTab(tab.id, { ...EMPTY_FILE_PREVIEW_MODES, loading: true, fileMetadataLoading: true });
    let accessToken = tab.fileAccessToken;
    try {
      const data = await readOpenedPreviewFile(sourcePath, {
        tabId: tab.id, request, accessToken, operationId, surface: 'preview_toolbar',
        revalidate: mode === 'restore',
        onGrant: (token) => { accessToken = token; },
        onMetadata: (update) => updateRightPanelTab(tab.id, update),
      });
      const update = await buildFilePreviewUpdate(data, sourcePath, accessToken, request.signal);
      if (!filePreviewRequestManager.isCurrent(tab.id, request.generation) || !updateRightPanelTab(tab.id, { ...update, fileAccessToken: accessToken })) {
        disposeFilePreviewUpdate(update);
        report('cancelled');
        return;
      }
      filePreviewRequestManager.replaceObjectUrls(tab.id, request.generation, getFilePreviewObjectUrl(update));
      if(update.previewError)report('error',{reasonCode:'LOAD_FAILED'});
      else report('success');
    } catch (error) {
      if (!filePreviewRequestManager.isCurrent(tab.id, request.generation)) {
        report('cancelled');
        return;
      }
      const { result, reasonCode } = filePreviewFailureOutcome(error);
      report(result, { reasonCode });
      const message = error instanceof ApiError ? error.data?.error || '刷新文件失败' : '刷新文件失败，请重试';
      filePreviewRequestManager.replaceObjectUrls(tab.id, request.generation);
      updateRightPanelTab(tab.id, {
        ...EMPTY_FILE_PREVIEW_MODES, loading: false, content: message, previewError: message,
        fileAccessToken: accessToken,
      });
    }
    finally { if (preserve) setUpdatingTabs(state => completePreviewOperation(state, tab.id, request.generation)); }
  }, [updateRightPanelTab, cancelDownload]);

  const preferencesVersion = preferencesUserId + ':' + preferencesRevision;
  useLayoutEffect(() => {
    const restoring = isOpen && !wasOpen.current;
    wasOpen.current = isOpen;
    if (!restoring || !activeTab || activeTab.loading) return;
    previewVersions.current.set(activeTab.id, preferencesVersion);
    void handleRefresh(activeTab, 'restore');
  }, [isOpen, activeTab, preferencesVersion, handleRefresh]);

  useEffect(() => {
    if (!isOpen || !activeTab) return;
    const previous = previewVersions.current.get(activeTab.id);
    if (!preferencesLoaded || activeTab.loading) {
      if (previous === undefined) previewVersions.current.set(activeTab.id, preferencesVersion);
      return;
    }
    previewVersions.current.set(activeTab.id, preferencesVersion);
    if (previous !== undefined && previous !== preferencesVersion) void handleRefresh(activeTab, 'preferences');
  }, [isOpen, activeTabId, activeTab?.loading, preferencesLoaded, preferencesVersion, handleRefresh]);
  useEffect(() => {
    const ids = new Set(tabs.map(tab => tab.id));
    for (const id of previewVersions.current.keys()) if (!ids.has(id)) previewVersions.current.delete(id);
  }, [tabs]);

  const handleDownload = useCallback(async (tab: RightPanelTab) => {
    if (downloadRequests.current.has(tab.id) || !useChatStore.getState().rightPanelTabs.some(item => item.id === tab.id)) return;
    const request = new AbortController();
    const reportDownload=localAction('file_preview','download','preview_toolbar');
    downloadRequests.current.set(tab.id, request);
    const previewSignal = filePreviewRequestManager.getSignal(tab.id);
    const onPreviewReplaced = () => cancelDownload(tab.id);
    if (previewSignal?.aborted) { cancelDownload(tab.id); return; }
    previewSignal?.addEventListener('abort', onPreviewReplaced, { once: true });
    const current = () => downloadRequests.current.get(tab.id) === request
      && !request.signal.aborted && useChatStore.getState().rightPanelTabs.some(item => item.id === tab.id);
    setDownloadStates(state => ({ ...state, [tab.id]: { busy: true } }));
    try {
      await downloadPreviewFile(tab, request.signal, current);
      reportDownload(true);
    } catch (error) {
      reportDownload(false);
      if (current()) setDownloadStates(state => ({ ...state, [tab.id]: { busy: false, error } }));
    } finally {
      previewSignal?.removeEventListener('abort', onPreviewReplaced);
      if (downloadRequests.current.get(tab.id) === request) {
        downloadRequests.current.delete(tab.id);
        setDownloadStates(state => ({ ...state, [tab.id]: { ...state[tab.id], busy: false } }));
      }
    }
  }, [cancelDownload]);

  const handleCloseTab = useCallback((tab: RightPanelTab) => {
    cancelDownload(tab.id);
    setCompressOperations((state) => completePreviewOperation(state, tab.id));
    onCloseTab(tab.id);
  }, [onCloseTab, cancelDownload]);

  const handleCloseAllTabs = useCallback(() => {
    for (const id of downloadRequests.current.keys()) cancelDownload(id);
    setCompressOperations({});
    closeAllRightPanelTabs();
  }, [closeAllRightPanelTabs, cancelDownload]);

  const handleCompressedPreview = useCallback(async (tab: RightPanelTab) => {
    const request = filePreviewRequestManager.begin(tab.id, { retainAccessToken: true });
    if (tab.fileAccessToken && !filePreviewRequestManager.trackAccessToken(tab.id, request.generation, tab.fileAccessToken)) return;
    setCompressOperations((state) => ({ ...state, [tab.id]: request.generation }));
    try {
      const source = await readImagePreviewSource(tab.sourcePath || tab.title, tab.fileAccessToken, { signal: request.signal });
      const imageUrl = await compressImageForPreview(source, request.signal, getEffectivePreviewPreferences().image);
      if (!filePreviewRequestManager.isCurrent(tab.id, request.generation)) return;
      updateRightPanelTab(tab.id, {
        content: '',
        isImage: true,
        imageUrl,
        loading: false,
        compressedPreviewAvailable: false,
      });
    } catch (error) {
      if (request.signal.aborted || !filePreviewRequestManager.isCurrent(tab.id, request.generation)) return;
      updateRightPanelTab(tab.id, {
        content: `压缩预览失败：${error instanceof Error ? error.message : '未知错误'}`,
        isImage: false,
        imageUrl: undefined,
        compressedPreviewAvailable: true,
      });
    } finally {
      setCompressOperations((state) => completePreviewOperation(state, tab.id, request.generation));
    }
  }, [updateRightPanelTab]);

  const handleCopyPath = useCallback(async (filePath: string) => {
    const reportCopy=localAction('file_preview','copy_path','preview_toolbar');
    try {
      await copyToClipboard(filePath);
      reportCopy(true);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      reportCopy(false);
      setCopiedPath(false);
    }
  }, []);

  return (
    <>
      {/* Overlay for mobile */}
      {isOpen && !isDocked && (
        <div className={`workspace-preview-backdrop${rightPanelPinned ? ' is-pinned' : ''}`} onClick={rightPanelPinned ? undefined : hideRightPanel} />
      )}

      <aside
        ref={panelRef}
        data-right-panel
        aria-label="文件预览"
        aria-hidden={!isOpen}
        inert={!isOpen}
        className={`workspace-preview-panel theme-surface${isOpen ? ' is-open' : ''}${isDocked ? ' is-docked' : ''}${isMobile ? ' is-mobile' : ''}${isMaximized ? ' is-maximized' : ''}${isDragging ? ' is-resizing' : ''}`}
        style={{ width: effectiveWidth }}
      >
        {/* 拖拽手柄 —— 左边框 */}
        {canResize && (
          <Tooltip content="拖动调整预览宽度" placement="right" className="workspace-preview-resizer-wrap">
            <div
              className="workspace-preview-resizer"
              onPointerDown={handleDragStart}
              onPointerMove={handleDragMove}
              onPointerUp={handleDragEnd}
              onPointerCancel={handleDragEnd}
              onLostPointerCapture={handleDragEnd}
              onKeyDown={handleResizeKeyDown}
              role="separator"
              tabIndex={0}
              aria-label="拖动调整预览宽度"
              aria-orientation="vertical"
              aria-valuemin={RIGHT_PANEL_MIN_WIDTH}
              aria-valuemax={maxWidth}
              aria-valuenow={displayedWidth}
            >
              <div className="workspace-preview-resizer__grip" />
            </div>
          </Tooltip>
        )}

        <RightPanelContent
          settingsOpen={settingsOpen}
          onOpenSettings={() => setSettingsOpen(true)}
          onCloseSettings={() => setSettingsOpen(false)}
          settingsPanel={settingsOpen ? <PreviewSettings surface="preview_toolbar" onClose={() => setSettingsOpen(false)} /> : undefined}
          updating={Boolean(activeTab && updatingTabs[activeTab.id])}
          tabs={tabs}
          activeTab={isOpen && !changesTakeOver ? activeTab : undefined}
          activeTabId={activeTabId}
          isMobile={isMobile}
          isMaximized={isMaximized}
          rightPanelPinned={rightPanelPinned}
          copiedPath={copiedPath}
          mobileInfo={mobileInfo}
          compressingTabId={compressingTabId}
          downloading={Boolean(activeTab && downloadStates[activeTab.id]?.busy)}
          isHtmlPreview={isHtmlPreview}
          htmlPreviewImages={htmlPreviewImages}
          htmlPreviewImagesPending={htmlPreviewImagesPending}
          sandboxedHtmlDocument={sandboxedHtmlDocument}
          htmlPreviewHeight={htmlPreviewHeight}
          htmlIframeRef={htmlIframeRef}
          htmlPreviewScrollRef={htmlPreviewScrollRef}
          requestSignal={activeTab ? filePreviewRequestManager.getSignal(activeTab.id) : undefined}
          sessionChanges={sessionChanges && { ...sessionChanges, compact: compactChanges, buttonRef: changesButton }}
          onSelectTab={onSelectTab}
          onCloseTab={handleCloseTab}
          onHidePanel={hideRightPanel}
          onTogglePinned={toggleRightPanelPinned}
          setIsMaximized={setIsMaximized}
          onCloseAllTabs={handleCloseAllTabs}
          onCopyPath={(filePath) => void handleCopyPath(filePath)}
          onDownload={(tab) => void handleDownload(tab)}
          onCompressedPreview={(tab) => void handleCompressedPreview(tab)}
          onPreviewView={handlePreviewView}
          onRefresh={(tab) => void handleRefresh(tab)}
          setMobileInfo={(info) => {if(info==='file-info'&&mobileInfo!==info)featureAction('file_preview','details','preview_toolbar');setMobileInfo(info);}}
        />

      </aside>


      <ConfirmDialog
        open={Boolean(downloadError)}
        eyebrow="下载提示"
        title="文件下载失败"
        description={<FailureNotice error={downloadError} />}
        subject={activeTab ? { label: '文件', value: getFileName(activeTab.title) } : undefined}
        cancelLabel={null}
        confirmLabel="知道了"
        onConfirm={dismissDownloadFailure}
        onCancel={dismissDownloadFailure}
        tone="danger"
      />

    </>
  );
}
