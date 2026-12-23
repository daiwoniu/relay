import { useEffect, useLayoutEffect, useRef, useCallback, useMemo, useState } from 'react';
import { Outlet, useMatch } from 'react-router-dom';
import Sidebar from './Sidebar';
import WorkspaceFilePreview from './WorkspaceFilePreview';
import { useChatStore } from '../../stores/chat';
import { useServiceStatus } from '../../hooks/useServiceStatus';
import { isDesktopSidebarViewport, resolveSidebarOpenAfterViewportChange } from '../../utils/sidebar-responsive';
import ThemeBackdrop from '../theme/ThemeBackdrop';
import type { ComposerFocusHandler, ComposerFocusOutletContext, ComposerFocusReason, ComposerFocusRequest } from '../chat/composer-focus';
import { appPageRoutes } from '../../../../server/src/analytics/pages';
import { featureAction } from '../../analytics/features';

export interface WorkspaceOutletContext extends ComposerFocusOutletContext {
  wideLayout: boolean;
  onToggleWideLayout: () => void;
}

export default function Layout() {
  const isChatPage = Boolean(useMatch(appPageRoutes.chat.path));
  const sidebarOpen = useChatStore(state => state.sidebarOpen);
  const setSidebarOpen = useChatStore(state => state.setSidebarOpen);
  const previewVisible = useChatStore(state => state.panelVisible);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const [floatingChatWidth, setFloatingChatWidth] = useState<number>();
  const [wideLayout, setWideLayout] = useState(false);
  const canDockPreview = isChatPage && !wideLayout && previewVisible;
  const onToggleWideLayout = useCallback(() => {
    featureAction('layout', 'toggle_wide', 'header');
    setWideLayout(value => !value);
  }, []);
  useEffect(() => {
    if (!isChatPage) setWideLayout(false);
  }, [isChatPage]);
  useLayoutEffect(() => {
    if (!canDockPreview) return;
    const workspace = workspaceRef.current;
    if (!workspace) return;
    // This row spans the chat and its preview, so docking doesn't change the measured width.
    const measure = () => setWorkspaceWidth(workspace.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, [canDockPreview]);
  const desktopViewportRef = useRef(typeof window === 'undefined' ? true : isDesktopSidebarViewport(window.innerWidth));
  const composerFocusRequestIdRef = useRef(0);
  const composerFocusHandlerRef = useRef<ComposerFocusHandler | null>(null);
  const [composerFocusRequest, setComposerFocusRequest] = useState<ComposerFocusRequest | null>(null);

  const requestComposerFocus = useCallback((reason: ComposerFocusReason) => {
    composerFocusRequestIdRef.current += 1;
    const request: ComposerFocusRequest = {
      id: composerFocusRequestIdRef.current,
      reason,
      sourceElement: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    if (composerFocusHandlerRef.current?.(request)) return;
    setComposerFocusRequest(request);
  }, []);
  const registerComposerFocusHandler = useCallback((handler: ComposerFocusHandler) => {
    composerFocusHandlerRef.current = handler;
    return () => {
      if (composerFocusHandlerRef.current === handler) composerFocusHandlerRef.current = null;
    };
  }, []);
  const outletContext = useMemo<WorkspaceOutletContext>(() => ({
    composerFocusRequest,
    requestComposerFocus,
    registerComposerFocusHandler,
    wideLayout,
    onToggleWideLayout,
  }), [composerFocusRequest, registerComposerFocusHandler, requestComposerFocus, wideLayout, onToggleWideLayout]);

  const serviceStatus = useServiceStatus();

  // 只有跨越 lg 断点时才切换侧边栏，保留同一布局内的用户手动开关状态。
  useEffect(() => {
    const handleResize = () => {
      const nextDesktop = isDesktopSidebarViewport(window.innerWidth);
      const nextOpen = resolveSidebarOpenAfterViewportChange(desktopViewportRef.current, nextDesktop, sidebarOpen);
      desktopViewportRef.current = nextDesktop;
      if (nextOpen !== sidebarOpen) setSidebarOpen(nextOpen);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [sidebarOpen, setSidebarOpen]);

  return (
    <div className="relative isolate flex h-full overflow-hidden bg-[var(--color-bg)]">
      <ThemeBackdrop />
      {/* 左侧边栏 */}
      <Sidebar serviceStatus={serviceStatus} onRequestComposerFocus={requestComposerFocus} />

      <div ref={workspaceRef} className="flex min-h-0 min-w-0 flex-1">
        <main className="theme-surface relative z-10 flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--color-bg)]"
          style={canDockPreview ? { maxWidth: floatingChatWidth } : undefined}>
          <Outlet context={outletContext} />
        </main>
        <WorkspaceFilePreview showSessionFileChanges={isChatPage}
          dockableWidth={canDockPreview ? workspaceWidth : undefined}
          onFloatingChatWidthChange={setFloatingChatWidth} />
      </div>
    </div>
  );
}
