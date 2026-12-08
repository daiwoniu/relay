import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { getSessionFileChanges } from '../../api/sessions';
import { featureAction } from '../../analytics/features';
import type { SessionFileChangesDto } from '../../generated/relay-contracts';
import ChangedFileRow from '../messages/ChangedFileRow';
import PreviewState from './PreviewState';
import { nextSessionFileSort, SESSION_FILE_SORT_FIELDS, sortSessionFiles, type SessionFileSort } from './session-file-sort';

export function useSessionFileChanges(sessionId: string | null, revision: number | null, visible: boolean) {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; data?: SessionFileChangesDto; failed?: boolean }>();
  const [attempt, retry] = useState(0);

  useEffect(() => {
    if (!sessionId || !visible) return;
    const controller = new AbortController();
    setSnapshot(previous => ({ sessionId, data: previous?.sessionId === sessionId ? previous.data : undefined }));
    void getSessionFileChanges(sessionId, controller.signal).then(data => {
      if (!controller.signal.aborted) setSnapshot({ sessionId, data });
    }, error => {
      if (controller.signal.aborted) return;
      const accessLost = error instanceof ApiError && [401, 403, 404].includes(error.status);
      setSnapshot(previous => ({ sessionId, failed: true,
        data: !accessLost && previous?.sessionId === sessionId ? previous.data : undefined }));
    });
    return () => controller.abort();
  }, [sessionId, revision, visible, attempt]);

  return {
    data: snapshot?.sessionId === sessionId ? snapshot?.data : undefined,
    failed: snapshot?.sessionId === sessionId && snapshot?.failed === true,
    retry: () => retry(value => value + 1),
  };
}

export default function SessionFileChanges({
  id, open, data, failed, retry, projectPath, activePath, onOpenFile,
}: {
  id: string;
  open: boolean;
  data?: SessionFileChangesDto;
  failed: boolean;
  retry: () => void;
  projectPath?: string;
  activePath?: string;
  onOpenFile: (path: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SessionFileSort>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const savedScroll = useRef(0);
  useLayoutEffect(() => {
    if (open && scroll.current) scroll.current.scrollTop = savedScroll.current;
  }, [open]);

  const filter = query.trim().replace(/\\/g, '/').toLowerCase();
  const files = open ? sortSessionFiles(data?.files.filter(file => file.path.replace(/\\/g, '/').toLowerCase().includes(filter)) ?? [], sort) : [];
  const resetScroll = () => {
    savedScroll.current = 0;
    if (scroll.current) scroll.current.scrollTop = 0;
  };

  return (
    <section id={id} className="session-file-changes" aria-label="本会话改动清单" hidden={!open}>
      <div className="session-file-changes__heading">
        <input type="search" className="session-file-changes__search" aria-label="搜索文件名或路径"
          placeholder="搜索文件名或路径" value={query} onChange={event => {
            setQuery(event.target.value);
            resetScroll();
          }} />
        <div className="session-file-changes__sort" role="group" aria-label="文件排序">
          {SESSION_FILE_SORT_FIELDS.map(({ field, label, name }) => {
            const direction = sort?.field === field ? sort.direction : null;
            return <button key={field} type="button" aria-pressed={direction !== null}
              aria-label={direction ? `${name}${direction === 'asc' ? '升序' : '降序'}` : `按${name}排序`}
              onClick={() => {
                setSort(current => nextSessionFileSort(current, field));
                resetScroll();
                featureAction('file_preview', 'sort_session_changes', 'preview_content');
              }}>
              {label}<span className="session-file-changes__sort-arrow" aria-hidden="true">
                {direction === 'asc' ? '↑' : direction === 'desc' ? '↓' : ''}
              </span>
            </button>;
          })}
        </div>
      </div>
      <div ref={scroll} className="session-file-changes__scroll scrollbar-thin"
        onScroll={event => { if (open) savedScroll.current = event.currentTarget.scrollTop; }}>
        {open && failed && <PreviewState tone="warning" compact title={data ? '清单更新失败' : '改动清单读取失败'}
          action={<button type="button" className="workspace-preview-state__button" onClick={retry}>重试</button>} />}
        {open && !data && !failed && <PreviewState tone="loading" compact title="正在读取改动清单" />}
        {open && data && files.length === 0 && <PreviewState compact title={filter ? '没有匹配的文件' : '本会话暂无已记录的文件改动'} />}
        {files.length > 0 && (
          <ul>
            {files.map(file => <li key={file.path}>
              <ChangedFileRow file={file} projectPath={projectPath} activePath={activePath}
                rootLabel="项目根目录" changedAt={file.changedAt} onOpenFile={onOpenFile} />
            </li>)}
          </ul>
        )}
      </div>
    </section>
  );
}
