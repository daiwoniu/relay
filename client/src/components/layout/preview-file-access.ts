import { authorizeFile, readFile, revokeFile } from '../../api/filesystem';
import { canAuthorizePreview } from './file-preview-failure';
import { filePreviewRequestManager } from './file-preview-request-manager';
import { buildFileMetadataUpdate, type FilePreviewUpdate } from './file-preview-state';

/** Only explicit opens and refreshes supply an operation ID for a single-file grant. */
export async function readOpenedPreviewFile(path: string, options: {
  tabId: string;
  request: { generation: number; signal: AbortSignal };
  accessToken?: string;
  operationId?: string;
  surface: 'message_file' | 'preview_toolbar';
  revalidate?: boolean;
  onGrant: (token: string) => void;
  onMetadata: (update: FilePreviewUpdate) => void;
}) {
  const { tabId, request, operationId, surface, onGrant, onMetadata } = options;
  const { generation, signal } = request;
  let accessToken = options.accessToken;
  let receivedMetadata = false;
  const publishMetadata = (update: FilePreviewUpdate) => {
    if (filePreviewRequestManager.isCurrent(tabId, generation)) onMetadata(update);
  };
  const read = () => readFile(path, accessToken, {
    signal,
    previewCacheMode: surface === 'message_file' || options.revalidate ? 'revalidate' : 'reload',
    onMetadata: (fileMetadata) => {
      receivedMetadata = true;
      publishMetadata({ fileMetadata, fileMetadataLoading: false, fileMetadataError: undefined });
    },
  });
  try {
    try {
      return await read();
    } catch (error) {
      if (!operationId || !canAuthorizePreview(error)) throw error;
    }
    signal.throwIfAborted();
    // Let a grant already sent complete so it can be revoked if the tab closed meanwhile.
    const { accessToken: token } = await authorizeFile(path, { operationId, surface });
    if (!filePreviewRequestManager.trackAccessToken(tabId, generation, token)) {
      void revokeFile(token).catch(() => undefined);
      throw new DOMException('文件预览已取消', 'AbortError');
    }
    accessToken = token;
    onGrant(token);
    return await read();
  } finally {
    if (!receivedMetadata && filePreviewRequestManager.isCurrent(tabId, generation)) {
      void buildFileMetadataUpdate(path, accessToken, signal).then(publishMetadata).catch(() => undefined);
    }
  }
}
