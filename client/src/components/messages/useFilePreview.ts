import { useCallback } from 'react';
import {tracker} from '../../analytics/tracker';
import { ApiError } from '../../api/client';
import { useChatStore } from '../../stores/chat';
import { buildFilePreviewUpdate, disposeFilePreviewUpdate, getFilePreviewObjectUrl, EMPTY_FILE_PREVIEW_MODES } from '../layout/file-preview-state';
import { filePreviewRequestManager } from '../layout/file-preview-request-manager';
import { filePreviewFailureOutcome } from '../layout/file-preview-failure';
import { isMarkdownPreview } from '../layout/file-preview-view';
import { readOpenedPreviewFile } from '../layout/preview-file-access';
import { generateUUID } from '../../utils/uuid';
import type { HtmlPreviewMode } from '../../stores/chat';
import { previewPathKey, resolveFilePreviewPath } from './file-preview-path';

interface FilePreviewOptions {
  preferredMode?: HtmlPreviewMode;
  line?: number;
}

function isHtmlFilePath(filePath: string): boolean {
  return /\.html?$/i.test(filePath.split(/[?#]/, 1)[0]);
}

export function useFilePreview(projectPath?: string, { reuseOpenTab = false } = {}) {
  const openRightPanel = useChatStore((state) => state.openRightPanel);
  const selectTab = useChatStore((state) => state.setActiveTabId);
  const updateRightPanelTab = useChatStore((state) => state.updateRightPanelTab);

  return useCallback(async (filePath: string, options: FilePreviewOptions = {}) => {
    const state = useChatStore.getState();
    const resolution = resolveFilePreviewPath(filePath, state, projectPath);
    if (resolution.ok) filePath = resolution.path;
    const preferredMode = options.preferredMode ?? 'source';
    const exactTab = state.rightPanelTabs.find(tab => tab.title === filePath);
    const existing = exactTab ?? (reuseOpenTab && resolution.ok
      ? state.rightPanelTabs.find(tab => previewPathKey(tab.sourcePath || tab.title) === previewPathKey(filePath))
      : undefined);
    if (reuseOpenTab && resolution.ok && options.line === undefined && existing && !existing.previewError) {
      selectTab(existing.id, true);
      return;
    }
    const tabId = openRightPanel({
      title: existing?.title ?? filePath,
      sourcePath: filePath,
      previewLine: options.line === undefined ? undefined : { number: options.line, flash: true },
      previewView: options.line === undefined ? existing?.previewView : undefined,
      content: '',
      loading: true,
      fileAccessToken: undefined,
      fileMetadata: undefined,
      fileMetadataLoading: resolution.ok,
      fileMetadataError: resolution.ok ? undefined : resolution.reason,
      htmlPreviewMode: isHtmlFilePath(filePath)
        ? existing?.htmlPreviewMode ?? preferredMode
        : undefined,
      ...EMPTY_FILE_PREVIEW_MODES,
    });
    const request = filePreviewRequestManager.begin(tabId);
    const operationId = generateUUID();
    const report = tracker.captureResult({feature:'file_preview',action:'load',surface:'message_file',operationId});
    let accessToken: string | undefined;
    try {
      if (!resolution.ok) throw new Error(resolution.reason);
      const data = await readOpenedPreviewFile(filePath, {
        tabId, request, operationId, surface: 'message_file', onGrant: (token) => { accessToken = token; },
        onMetadata: (update) => updateRightPanelTab(tabId, update),
      });
      const update = await buildFilePreviewUpdate(data, filePath, accessToken, request.signal);
      if (options.line !== undefined) update.previewView = isMarkdownPreview(update) ? 'preview' : 'source';
      if (!filePreviewRequestManager.isCurrent(tabId, request.generation)
        || !updateRightPanelTab(tabId, { ...update, fileAccessToken: accessToken })) {
        disposeFilePreviewUpdate(update);
        report('cancelled');
        return;
      }
      const objectUrl = getFilePreviewObjectUrl(update);
      if(update.previewError)report('error',{reasonCode:'LOAD_FAILED'});
      else report('success');
      if (objectUrl) {
        filePreviewRequestManager.trackObjectUrl(tabId, request.generation, objectUrl);
      }
    } catch (error) {
      if (request.signal.aborted || !filePreviewRequestManager.isCurrent(tabId, request.generation)){report('cancelled');return;}
      if (resolution.ok) {
        const { result, reasonCode } = filePreviewFailureOutcome(error);
        report(result, { reasonCode });
      } else report('invalid_input', { reasonCode: 'INVALID_INPUT' });
      const errorMessage = error instanceof ApiError ? error.data?.error || '读取文件失败'
        : `读取文件失败: ${error instanceof Error ? error.message : '未知错误'}`;
      updateRightPanelTab(tabId, {
        ...EMPTY_FILE_PREVIEW_MODES, content: errorMessage, previewError: errorMessage,
        loading: false, sourcePath: filePath, fileAccessToken: accessToken, compressedPreviewAvailable: false,
      });
    }
  }, [openRightPanel, selectTab, updateRightPanelTab, projectPath, reuseOpenTab]);
}
