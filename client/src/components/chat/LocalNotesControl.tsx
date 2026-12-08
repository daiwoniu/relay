import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useFeatureView,featureAction,localAction } from '../../analytics/features';
import { useAuth } from '../../auth/AuthContext';
import { formatClockTime } from '../../utils/date-display.ts';
import { getNotesSync } from '../../stores/synced-notes';
import {
  TEMPORARY_NOTES_LIMIT,
  TEMPORARY_NOTE_MAX_LENGTH,
  type TemporaryNote,
} from '../../../../server/src/contracts/temporary-notes.ts';
import { copyToClipboard } from '../../utils/clipboard';
import IconActionButton from '../ui/IconActionButton';
import ExpandCornersIcon from '../ui/ExpandCornersIcon';
import Popover from '../ui/Popover';
import { getLocalNoteEditorSize, getLocalNoteInitialEditorHeight, getLocalNotesPanelWidth } from './local-notes-layout';

interface Props {
  isMobile: boolean;
  onInsert: (content: string) => void;
}

function NoteIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 2.5h10v7.2L8.7 14H3a1 1 0 01-1-1V3.5a1 1 0 011-1z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M8.7 14V9.7H13M5 6h5M5 8.5h4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function formatUpdatedAt(timestamp: number) {
  return formatClockTime(timestamp);
}

function resizeTextarea(textarea: HTMLTextAreaElement, initialHeight?: number) {
  textarea.style.height = 'auto';
  const { height, scrollable } = getLocalNoteEditorSize(textarea.scrollHeight, initialHeight);
  textarea.style.height = `${height}px`;
  textarea.style.overflowY = scrollable ? 'auto' : 'hidden';
}

export default function LocalNotesControl({ isMobile, onInsert }: Props) {
  const { user } = useAuth();
  return user && <AccountNotesControl key={user.id} accountId={user.id} isMobile={isMobile} onInsert={onInsert} />;
}

function AccountNotesControl({ accountId, isMobile, onInsert }: Props & { accountId: string }) {
  const store = getNotesSync(accountId);
  const { notes, ready, storageError, legacyCount, importPending, limitReached } = useSyncExternalStore(store.subscribe, store.getState);
  const {
    createNote,
    updateNote,
    removeNote,
    restoreNote,
    removeEmptyNotes,
  } = store;
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [editingViewHeight, setEditingViewHeight] = useState<number | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; ok: boolean } | null>(null);
  const [deletedNote, setDeletedNote] = useState<TemporaryNote | null>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const initialEditorHeightRef = useRef<number | undefined>(undefined);
  const notesBodyRef = useRef<HTMLDivElement>(null);
  const compactScrollTopRef = useRef<number | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const open = anchorRect !== null;
  useFeatureView('notes',open,isMobile?'mobile_sheet':'composer');
  const atLimit = notes.length >= TEMPORARY_NOTES_LIMIT;
  const panelWidth = getLocalNotesPanelWidth(notes.map((note) => note.content));

  useEffect(() => {
    const refresh = () => { if (!document.hidden) void store.sync(); };
    const onVisibilityChange = () => { if (document.hidden) store.flushPending(); else refresh(); };
    refresh();
    const interval = window.setInterval(refresh, open ? 4_000 : 10_000);
    window.addEventListener('online', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pagehide', store.flushPending);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('online', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pagehide', store.flushPending);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [open, store]);

  useEffect(() => () => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    const textarea = editorRef.current;
    if (!textarea) return;
    if (editorExpanded) {
      textarea.style.height = '';
      textarea.style.overflowY = '';
    } else {
      resizeTextarea(textarea, initialEditorHeightRef.current);
    }
  }, [editorExpanded, editingNoteId, notes]);

  useLayoutEffect(() => {
    const textarea = editorRef.current;
    if (!editingNoteId || !textarea) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, [editingNoteId]);

  useLayoutEffect(() => {
    const body = notesBodyRef.current;
    if (editorExpanded || !body || compactScrollTopRef.current === null) return;
    body.scrollTop = compactScrollTopRef.current;
    compactScrollTopRef.current = null;
  }, [editorExpanded]);

  const resetEditor = useCallback(() => {
    setEditingNoteId(null);
    setEditorExpanded(false);
    setEditingViewHeight(null);
    initialEditorHeightRef.current = undefined;
  }, []);

  useEffect(() => {
    if (editingNoteId && !notes.some(({ id }) => id === editingNoteId)) resetEditor();
  }, [editingNoteId, notes, resetEditor]);

  const closePanel = useCallback(() => {
    removeEmptyNotes();
    setAnchorRect(null);
    compactScrollTopRef.current = null;
    resetEditor();
  }, [removeEmptyNotes, resetEditor]);

  const openEditor = (id: string, viewHeight: number) => {
    const editorHeight = getLocalNoteInitialEditorHeight(viewHeight);
    initialEditorHeightRef.current = editorHeight;
    setEditingNoteId(id);
    setEditingViewHeight(editorHeight);
  };

  const handleCreate = () => {
    const note = createNote();
    featureAction('notes',note?'create':'limit_reached','composer');
    if (note) openEditor(note.id, 24);
  };

  const handleStartEditing = (id: string, viewHeight: number) => {featureAction('notes','activate','composer');
    openEditor(id, viewHeight);
  };

  const handleEditorBlur = (content: string) => {
    featureAction('notes','edit_commit','composer');
    resetEditor();
    if (!content.trim()) removeEmptyNotes();
  };

  const handleCopy = async (id: string, content: string) => {const report=localAction('notes','copy','composer');
    try {
      await copyToClipboard(content);report(true);
      setCopyFeedback({ id, ok: true });
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = setTimeout(() => setCopyFeedback(null), 1600);
    } catch {
      report(false);setCopyFeedback({ id, ok: false });
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = setTimeout(() => setCopyFeedback(null), 2000);
    }
  };

  const handleDelete = (id: string) => {
    const deleted = removeNote(id);
    if(deleted)featureAction('notes','delete','composer');
    if (id === editingNoteId) resetEditor();
    setDeletedNote(deleted);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = setTimeout(() => setDeletedNote(null), 5000);
  };

  const handleUndo = () => {
    restoreNote(deletedNote);
    setDeletedNote(null);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = null;
  };

  const handleInsert = (content: string) => {
    if (!content.trim()) return;
    onInsert(content);
    featureAction('notes','insert','composer');
    closePanel();
  };

  return (
    <>
      <IconActionButton
        label="临时便签"
        variant="neutral"
        className="relative h-[30px] w-[30px] rounded-xl"
        aria-haspopup="dialog"
        aria-expanded={open}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          if (open) closePanel();
          else setAnchorRect(event.currentTarget.getBoundingClientRect());
        }}
      >
        <NoteIcon />
        {notes.length > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex min-h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[var(--color-text)] px-1 text-[9px] font-semibold leading-none text-[var(--color-bg)]">
            {notes.length}
          </span>
        )}
      </IconActionButton>

      <Popover
        open={open}
        anchorRect={anchorRect}
        onClose={closePanel}
        placement="top"
        gap={8}
        mobile={isMobile}
        mobilePresentation="sheet"
        label="临时便签"
        className={isMobile ? 'flex flex-col' : 'max-w-[calc(100vw-24px)]'}
        desktopStyle={{ width: editorExpanded ? '48rem' : panelWidth }}
      >
        <div className={`flex min-h-0 flex-col text-[var(--color-text)] ${editorExpanded ? 'h-[min(78dvh,42rem)]' : 'max-h-[min(70vh,32rem)]'}`}>
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--color-border)] px-3 py-2.5">
            <div className="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
              <div className="shrink-0 text-sm font-semibold">临时便签</div>
              <div className="text-[11px] text-[var(--color-text-tertiary)]">全局共享 · 自动保存</div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!editorExpanded && <IconActionButton
                label={atLimit ? `已达到 ${TEMPORARY_NOTES_LIMIT} 条上限` : '新建便签'}
                variant="neutral"
                tooltipPlacement="top"
                disabled={!ready || atLimit}
                onClick={handleCreate}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </IconActionButton>}
              <IconActionButton label="关闭便签" variant="neutral" tooltip={false} onClick={closePanel}>
                <svg width="14" height="14" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </IconActionButton>
            </div>
          </div>

          {storageError && (
            <div role="status" className="mx-3 mt-2 rounded-lg border border-[var(--color-status-warning)]/30 bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text-secondary)]">
              暂时无法同步便签，连接恢复后会自动重试。
            </div>
          )}
          {limitReached && (
            <div role="status" className="mx-3 mt-2 text-xs text-[var(--color-text-secondary)]">
              已达到 {TEMPORARY_NOTES_LIMIT} 条同步上限，部分便签待保存。删除其他便签可继续同步。
            </div>
          )}
          {ready && legacyCount > 0 && (
            <div className="mx-3 mt-2 flex items-center justify-between gap-2 text-xs text-[var(--color-text-secondary)]">
              <span>此浏览器有 {legacyCount} 条旧便签</span>
              <button type="button" disabled={atLimit || importPending} className="shrink-0 rounded-md px-2 py-1 hover:bg-[var(--color-surface-hover)] disabled:opacity-40"
                onClick={() => {
                  featureAction('notes', 'import', 'composer');
                  store.importLegacyNotes();
                }}
              >{importPending ? '导入中…' : '导入当前账号'}</button>
            </div>
          )}

          <div ref={notesBodyRef} className="min-h-0 flex-1 overflow-y-auto p-3">
            {!ready && notes.length === 0 ? (
              <div role="status" className="py-4 text-center text-xs text-[var(--color-text-tertiary)]">
                {storageError ? '正在等待连接恢复' : '正在加载便签…'}
              </div>
            ) : notes.length === 0 ? (
              <button
                type="button"
                onClick={handleCreate}
                className="flex min-h-[87px] w-full flex-col items-center justify-center rounded-xl border border-dashed border-[var(--color-border)] px-4 text-center transition-colors hover:border-[var(--color-text-tertiary)] hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)]"
              >
                <span className="mb-1 text-[var(--color-text-tertiary)]"><NoteIcon /></span>
                <span className="text-sm font-medium text-[var(--color-text-secondary)]">记录一个临时想法</span>
                <span className="mt-0.5 text-xs text-[var(--color-text-tertiary)]">点击创建，输入时自动保存</span>
              </button>
            ) : (
              <div className={editorExpanded ? 'h-full' : 'space-y-2.5'}>
                {notes.map((note) => {
                  const isBlank = !note.content.trim();
                  const isEditing = editingNoteId === note.id;
                  if (editorExpanded && !isEditing) return null;
                  return (
                    <div key={note.id} className={`rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 transition-colors focus-within:border-[var(--color-text-tertiary)] ${editorExpanded ? 'flex h-full min-h-32 flex-col' : ''}`}>
                      <div
                        data-note-editor
                        className={`relative min-h-6 pr-8 ${editorExpanded ? 'flex-1' : ''}`}
                        style={isEditing && !editorExpanded && editingViewHeight ? { minHeight: editingViewHeight } : undefined}
                        onBlur={(event) => {
                          if (isEditing && !editorExpanded && !event.currentTarget.contains(event.relatedTarget)) {
                            handleEditorBlur(note.content);
                          }
                        }}
                      >
                        {isEditing ? (
                          <textarea
                            ref={editorRef}
                            value={note.content}
                            onChange={(event) => {
                              initialEditorHeightRef.current = undefined;
                              updateNote(note.id, event.target.value);
                            }}
                            enterKeyHint="enter"
                            maxLength={TEMPORARY_NOTE_MAX_LENGTH}
                            rows={1}
                            placeholder="输入临时记录或稍后要发给 AI 的想法……"
                            className={`block w-full resize-none bg-transparent text-sm leading-6 text-[var(--color-text)] outline-none placeholder:text-[var(--color-text-tertiary)] ${editorExpanded ? 'h-full' : ''}`}
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={(event) => handleStartEditing(note.id, event.currentTarget.getBoundingClientRect().height)}
                            className={`block min-h-6 w-full whitespace-pre-wrap break-words text-left text-sm leading-6 outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)] ${isBlank ? 'text-[var(--color-text-tertiary)]' : 'text-[var(--color-text)]'}`}
                          >
                            {isBlank ? '点击输入临时记录……' : note.content}
                          </button>
                        )}
                        <div className="absolute right-0 top-0">
                          <IconActionButton
                            label={editorExpanded ? '还原便签输入框' : '放大便签输入框'}
                            variant="neutral"
                            className="h-6 w-6"
                            aria-expanded={editorExpanded}
                            onPointerDown={(event) => { if (isEditing) event.preventDefault(); }}
                            onClick={(event) => {
                              if (!editorExpanded) compactScrollTopRef.current = notesBodyRef.current?.scrollTop ?? null;
                              if (isEditing) editorRef.current?.focus();
                              else {
                                const editorBounds = event.currentTarget.closest('[data-note-editor]')?.getBoundingClientRect();
                                handleStartEditing(note.id, editorBounds?.height ?? 24);
                              }
                              setEditorExpanded(!editorExpanded);
                            }}
                          >
                            <ExpandCornersIcon expanded={editorExpanded} variant="diagonal" />
                          </IconActionButton>
                        </div>
                      </div>
                      <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--color-border-light)] pt-2">
                        <div className="min-w-0 text-[10px] text-[var(--color-text-tertiary)]">
                          {note.content.length} / {TEMPORARY_NOTE_MAX_LENGTH} · {formatUpdatedAt(note.updatedAt)}
                        </div>
                        <div className="flex shrink-0 items-center gap-1 text-xs">
                          <button
                            type="button"
                            disabled={isBlank}
                            onClick={() => handleInsert(note.content)}
                            className="rounded-md px-2 py-1 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            插入
                          </button>
                          <button
                            type="button"
                            disabled={isBlank}
                            onClick={() => void handleCopy(note.id, note.content)}
                            className="rounded-md px-2 py-1 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            {copyFeedback?.id === note.id ? (copyFeedback.ok ? '已复制' : '复制失败') : '复制'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDelete(note.id)}
                            className="rounded-md px-2 py-1 text-[var(--color-danger-text)] transition-colors hover:bg-[var(--color-danger-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)]"
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex min-h-10 shrink-0 items-center justify-between gap-3 border-t border-[var(--color-border)] px-3 py-2 text-[11px] text-[var(--color-text-tertiary)]">
            {deletedNote ? (
              <>
                <span>已删除一条便签</span>
                <button
                  type="button"
                  disabled={atLimit}
                  onClick={handleUndo}
                  className="rounded-md px-2 py-1 font-medium text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)]"
                >
                  撤销
                </button>
              </>
            ) : (
              <>
                <span>{notes.length} / {TEMPORARY_NOTES_LIMIT} 条</span>
                {atLimit && <span>删除后可继续添加</span>}
              </>
            )}
          </div>
        </div>
      </Popover>
    </>
  );
}
