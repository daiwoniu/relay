import { ApiError, jsonBody, requestBlob, requestJson } from './client';
import { getMediaFileType, type MediaFileType } from '../utils/media-file';
import { getEffectivePreviewPreferences, usePreviewPreferences } from '../stores/preview-preferences';
import type {
  ArchivePreviewDto,
  FileAccessResponseDto,
  HostFileAuthorizationResponseDto,
  OkDto,
  PdfDocumentPreviewDto,
  SpreadsheetDocumentPreviewDto,
  SpreadsheetSheetResponseDto,
  WordDocumentPreviewDto,
} from '../generated/relay-contracts';

export interface DirectoryEntry {
  name: string;
  path: string;
  modifiedAt: number | null;
}

export interface BrowseResult {
  current: string;
  parent: string | null;
  entries: DirectoryEntry[];
}

export interface HostFileEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
  size: number | null;
  modifiedAt?: number | null;
}

export interface HostFileBrowseResult {
  current: string;
  parent: string | null;
  entries: HostFileEntry[];
}

export interface CreateDirectoryResult {
  path: string;
}

export type FileReadResult =
  | ({ type: 'media'; size: number; localPreview?: true } & MediaFileType)
  | { type: 'text'; content: string; language: string; size: number; truncated?: boolean; truncationReason?: 'file-size' | 'output-size' }
  | { type: 'image'; dataUrl: string; size: number }
  | { type: 'image-preview-source' }
  | { type: 'image-preview-required'; size: number; message: string }
  | PdfDocumentPreviewDto
  | ArchivePreviewDto
  | WordDocumentPreviewDto
  | SpreadsheetDocumentPreviewDto;

type FileReadResponse = (FileReadResult & { previewVersion?: string })
  | { type: 'text-preview-source'; language: string }
  | { type: 'preview-not-modified'; previewVersion: string };

const MAX_CACHED_PREVIEWS = 16;
const MAX_PREVIEW_CACHE_BYTES = 16 * 1024 * 1024;
const previewCache = new Map<string, { version: string; result: FileReadResult; bytes: number }>();

function cachePreview(path: string, result: FileReadResult, version: string) {
  // Count serialized UTF-16 bytes as an estimate of the size retained in memory.
  const bytes = JSON.stringify(result).length * 2;
  if (bytes > MAX_PREVIEW_CACHE_BYTES) return;
  let totalBytes = bytes;
  for (const entry of previewCache.values()) totalBytes += entry.bytes;
  for (const [oldPath, entry] of previewCache) {
    if (previewCache.size < MAX_CACHED_PREVIEWS && totalBytes <= MAX_PREVIEW_CACHE_BYTES) break;
    previewCache.delete(oldPath);
    totalBytes -= entry.bytes;
  }
  previewCache.set(path, { version, result, bytes });
}

let previewAccountGeneration = 0;
usePreviewPreferences.subscribe((state, previous) => {
  if (state.userId === previous.userId && state.admin === previous.admin) return;
  previewAccountGeneration++;
  previewCache.clear();
});

export interface FileMetadataResult {
  localPreview?: true;
  canRevealInExplorer?: true;
  path: string;
  size: number;
  createdAt: number | null;
  modifiedAt: number;
}

export interface FileGitDiffResult {
  changed: boolean;
  diff: string;
}

export function browseDirectory(path?: string): Promise<BrowseResult> {
  const query = path ? `?path=${encodeURIComponent(path)}` : '';
  return requestJson(`/api/filesystem/browse${query}`);
}

export function browseHostFiles(path?: string): Promise<HostFileBrowseResult> {
  const query = path ? `?path=${encodeURIComponent(path)}` : '';
  return requestJson(`/api/filesystem/browse-files${query}`);
}

export function authorizeHostFiles(paths: string[]): Promise<HostFileAuthorizationResponseDto> {
  return requestJson('/api/filesystem/authorize-host-files', {
    analytics:{feature:'attachments',action:'authorize',surface:'composer'},
    method: 'POST',
    ...jsonBody({ paths }),
  });
}

export function createDirectory(parentPath: string, name: string): Promise<CreateDirectoryResult> {
  return requestJson('/api/filesystem/directories', {
    analytics:{feature:'attachments',action:'create_directory',surface:'host_picker'},
    method: 'POST',
    ...jsonBody({ parentPath, name }),
  });
}

interface FileRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function assertMediaPreviewCapacity(size: number, localPreview = false): void {
  if (localPreview) return;
  const limitMb = getEffectivePreviewPreferences().capacity.fileSizeMb;
  if (size > limitMb * 1024 * 1024) {
    throw new ApiError(400, { error: `音视频文件超过当前预览容量（${limitMb} MB），请调整预览容量或下载后查看`, code: 'FILE_PREVIEW_TOO_LARGE' });
  }
}

export async function readFile(path: string, accessToken?: string, options: FileRequestOptions & {
  onMetadata?: (metadata: FileMetadataResult) => void;
  previewCacheMode?: 'revalidate' | 'reload';
} = {}): Promise<FileReadResult> {
  const mediaType = getMediaFileType(path);
  if (mediaType) {
    // Metadata uses the same authorization boundary, including temporary file grants.
    const metadata = await readFileMetadata(path, accessToken, options);
    options.signal?.throwIfAborted();
    options.onMetadata?.(metadata);
    assertMediaPreviewCapacity(metadata.size, metadata.localPreview === true);
    return {
      type: 'media', ...mediaType, size: metadata.size,
      ...(metadata.localPreview === true ? { localPreview: true } : {}),
    };
  }
  const query = new URLSearchParams({ path });
  if (accessToken) query.set('accessToken', accessToken);
  const { previewCacheMode } = options;
  const accountGeneration = previewAccountGeneration;
  const cached = previewCacheMode === 'revalidate' ? previewCache.get(path) : undefined;
  if (previewCacheMode) query.set('previewVersion', cached?.version ?? '');
  const result = await requestJson<FileReadResponse>(`/api/filesystem/read?${query.toString()}`, {
    signal: options.signal, timeoutMs: options.timeoutMs ?? 10_000, cache: 'no-store',
  });
  options.signal?.throwIfAborted();
  if (previewCacheMode && accountGeneration !== previewAccountGeneration) throw new DOMException('文件预览已取消', 'AbortError');
  if (result.type === 'preview-not-modified') {
    if (!cached || cached.version !== result.previewVersion) throw new ApiError(500, null, '文件预览版本校验失败');
    // A concurrent refresh may have already installed a newer entry.
    if (previewCache.get(path) === cached) {
      previewCache.delete(path);
      previewCache.set(path, cached);
    }
    return cached.result;
  }
  if (previewCacheMode) {
    previewCache.delete(path);
    if ('previewVersion' in result && result.previewVersion) cachePreview(path, result, result.previewVersion);
  }
  if (result.type !== 'text-preview-source') return result;

  const source = await readLocalPreviewSource(path, accessToken, options);
  options.signal?.throwIfAborted();
  const reader = source.stream().pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
  const chunks: string[] = [];
  try {
    for (;;) {
      const part = await reader.read();
      options.signal?.throwIfAborted();
      if (part.done) break;
      if (/[\u0000-\u0007\u000b\u000e-\u001a\u001c-\u001f\u007f]/.test(part.value)) throw new Error();
      chunks.push(part.value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    options.signal?.throwIfAborted();
    throw new ApiError(400, {
      error: '该文件是二进制文件或不是受支持的 UTF-8 编码，请下载后查看',
      code: 'FILE_PREVIEW_UNSUPPORTED',
    });
  } finally {
    reader.releaseLock();
  }
  return { type: 'text', size: source.size, language: result.language, content: chunks.join('') };
}

export function downloadFile(path: string, accessToken?: string, options: FileRequestOptions = {}): Promise<Blob> {
  const query = new URLSearchParams({ path });
  if (accessToken) query.set('accessToken', accessToken);
  return requestBlob(`/api/filesystem/download?${query.toString()}`, {
    signal: options.signal, timeoutMs: options.timeoutMs ?? 120_000, redirect: 'error',
  });
}

export function readLocalPreviewSource(path: string, accessToken?: string, options: FileRequestOptions = {}): Promise<Blob> {
  const query = new URLSearchParams({ path });
  if (accessToken) query.set('accessToken', accessToken);
  return requestBlob(`/api/filesystem/preview-source?${query.toString()}`, {
    signal: options.signal, timeoutMs: options.timeoutMs, redirect: 'error',
  });
}

export function readFileMetadata(path: string, accessToken?: string, options: FileRequestOptions = {}): Promise<FileMetadataResult> {
  const query = new URLSearchParams({ path });
  if (accessToken) query.set('accessToken', accessToken);
  return requestJson(`/api/filesystem/metadata?${query.toString()}`, { signal: options.signal, timeoutMs: options.timeoutMs ?? 8_000 });
}

export function revealFileInExplorer(path: string, accessToken?: string): Promise<OkDto> {
  return requestJson('/api/filesystem/reveal-in-explorer', {
    method: 'POST',
    analytics: { feature: 'file_preview', action: 'reveal_in_explorer', surface: 'preview_toolbar' },
    ...jsonBody({ path, accessToken }),
  });
}

export function readFileGitDiff(path: string, accessToken?: string, options: FileRequestOptions = {}): Promise<FileGitDiffResult> {
  const query = new URLSearchParams({ path });
  if (accessToken) query.set('accessToken', accessToken);
  return requestJson(`/api/filesystem/git-diff?${query.toString()}`, { signal: options.signal, timeoutMs: options.timeoutMs ?? 8_000 });
}

export function readImagePreviewSource(path: string, accessToken?: string, options: FileRequestOptions = {}): Promise<Blob> {
  const query = new URLSearchParams({ path });
  if (accessToken) query.set('accessToken', accessToken);
  return requestBlob(`/api/filesystem/preview-image-source?${query.toString()}`, { signal: options.signal, timeoutMs: options.timeoutMs ?? 15_000 });
}

// Leave room in the filesystem service for the document's metadata and Git diff.
const inlineImageWaiters: Array<() => void> = [];
let activeInlineImageReads = 0;

function waitForInlineImageSlot(signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
  signal?.throwIfAborted();
  if (activeInlineImageReads < 2) {
    activeInlineImageReads += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const start = () => { cleanup(); resolve(); };
    const cancel = (reason: unknown) => {
      const index = inlineImageWaiters.indexOf(start);
      if (index < 0) return;
      inlineImageWaiters.splice(index, 1);
      cleanup();
      reject(reason);
    };
    const abort = () => cancel(signal?.reason);
    const timer = setTimeout(() => cancel(new ApiError(0, null, '图片读取超时')), timeoutMs);
    inlineImageWaiters.push(start);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function readInlineImagePreviewSource(path: string, options: FileRequestOptions): Promise<Blob> {
  const { signal, timeoutMs = 15_000 } = options;
  const deadline = Date.now() + timeoutMs;
  await waitForInlineImageSlot(signal, timeoutMs);
  try {
    signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ApiError(0, null, '图片读取超时');
    return await readImagePreviewSource(path, undefined, { signal, timeoutMs: remaining });
  } finally {
    const next = inlineImageWaiters.shift();
    if (next) next();
    else activeInlineImageReads -= 1;
  }
}

export function readPdfPreviewSource(path: string, accessToken?: string, options: FileRequestOptions = {}): Promise<Blob> {
  const query = new URLSearchParams({ path });
  if (accessToken) query.set('accessToken', accessToken);
  return requestBlob(`/api/filesystem/preview-pdf-source?${query.toString()}`, { signal: options.signal, timeoutMs: options.timeoutMs ?? 15_000 });
}

export function readSpreadsheetSheet(path: string, sheet: string, accessToken?: string, options: FileRequestOptions = {}): Promise<SpreadsheetSheetResponseDto> {
  const query = new URLSearchParams({ path, sheet });
  if (accessToken) query.set('accessToken', accessToken);
  return requestJson(`/api/filesystem/preview-spreadsheet-sheet?${query.toString()}`, { signal: options.signal, timeoutMs: options.timeoutMs ?? 10_000 });
}

export function authorizeFile(path: string, options: FileRequestOptions & {
  operationId?: string;
  surface?: 'message_file' | 'preview_toolbar';
} = {}): Promise<FileAccessResponseDto> {
  return requestJson('/api/filesystem/authorize-file', {
    analytics:{feature:'file_preview',action:'authorize',surface:options.surface ?? 'preview_toolbar',operationId:options.operationId},
    method: 'POST',
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 8_000,
    ...jsonBody({ path }),
  });
}

export function revokeFile(accessToken: string, keepalive = false): Promise<OkDto> {
  return requestJson('/api/filesystem/revoke-file', {
    method: 'POST',
    keepalive,
    ...jsonBody({ accessToken }),
  });
}
