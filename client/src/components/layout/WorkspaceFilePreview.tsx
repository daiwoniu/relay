import { useEffect, useId, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useChatStore } from '../../stores/chat';
import RightPanel from './RightPanel';
import SessionFileChanges, { useSessionFileChanges } from './SessionFileChanges';
import { useFilePreview } from '../messages/useFilePreview';

export default function WorkspaceFilePreview({ showSessionFileChanges = false }: { showSessionFileChanges?: boolean }) {
  const { tabs, activeTabId, visible, pinned, width, hide, closeAll, closeTab, selectTab, sessionId,
    projectPath, revision, changesOpen, setChangesOpen, fileOpenVersion } = useChatStore(useShallow(state => ({
    tabs: state.rightPanelTabs, activeTabId: state.activeTabId, visible: state.panelVisible, pinned: state.rightPanelPinned,
    width: state.rightPanelWidth, hide: state.hideRightPanel, closeAll: state.closeAllRightPanelTabs,
    closeTab: state.closeRightPanelTab, selectTab: state.setActiveTabId,
    sessionId: showSessionFileChanges ? state.activeSessionId : null,
    projectPath: showSessionFileChanges ? state.projects.find(project =>
      project.id === state.sessions.find(session => session.id === state.activeSessionId)?.project_id)?.path : undefined,
    revision: state.messageLoadBySession[state.activeSessionId ?? '']?.revision ?? null,
    changesOpen: Boolean(state.activeSessionId && state.sessionFileChangesOpenFor === state.activeSessionId),
    setChangesOpen: state.setSessionFileChangesOpen,
    fileOpenVersion: state.rightPanelFileOpenVersion,
  })));
  const changesId = useId();
  const [fileOpenedFromChanges, setFileOpenedFromChanges] = useState<number>();
  const changes = useSessionFileChanges(sessionId, revision, visible);
  const openFile = useFilePreview(projectPath, { reuseOpenTab: true });
  const activeTab = tabs.find(tab => tab.id === activeTabId);

  useEffect(() => () => closeAll({ report: false }), [closeAll]);
  useEffect(() => {
    if (!visible || pinned) return;
    const handleClick = (event: MouseEvent) => {
      if (event.target instanceof Element && !event.target.closest('[data-right-panel], [data-overlay-root], [data-file-preview-trigger], .md-link-file')) {
        hide();
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [visible, pinned, hide]);

  return <RightPanel tabs={tabs} activeTabId={activeTabId} panelVisible={visible} width={width}
    onClose={() => closeAll()} onCloseTab={closeTab} onSelectTab={selectTab}
    fileOpenVersion={fileOpenVersion}
    sessionChanges={sessionId ? {
      id: changesId,
      open: changesOpen,
      count: changes.data?.files.length,
      incomplete: changes.data?.incomplete === true,
      returnToList: fileOpenedFromChanges === fileOpenVersion,
      onToggle: () => setChangesOpen(sessionId, !changesOpen, 'preview_toolbar'),
      onHide: () => setChangesOpen(sessionId, false),
      list: <SessionFileChanges key={sessionId} id={changesId} open={changesOpen} {...changes}
        projectPath={projectPath} activePath={activeTab?.sourcePath || activeTab?.title}
        onOpenFile={path => {
          void openFile(path);
          setFileOpenedFromChanges(useChatStore.getState().rightPanelFileOpenVersion);
        }} />,
    } : undefined} />;
}
