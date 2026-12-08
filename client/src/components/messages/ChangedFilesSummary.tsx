import { useId, useState } from 'react';
import type { ChangedFileDto, MessageOutcome } from '../../generated/relay-contracts';
import { getChangedFilesTitle } from './changed-files-view';
import ChangedFileRow from './ChangedFileRow';
import ChangedFilesIncompleteNotice from './ChangedFilesIncompleteNotice';

interface Props {
  files: ChangedFileDto[];
  changedFilesIncomplete?: boolean;
  outcome?: MessageOutcome;
  projectPath?: string;
  mobile?: boolean;
  readOnly?: boolean;
  full?: boolean;
  onOpenFile: (filePath: string) => void;
}

export default function ChangedFilesSummary({ files, changedFilesIncomplete = false, outcome, projectPath, mobile = false, readOnly = false, full, onOpenFile }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  if (files.length === 0) return null;

  const visibleFiles = full ? files : mobile && !showAll ? files.slice(0, 6) : files;
  const remaining = files.length - visibleFiles.length;
  const displayExpanded = full || expanded;

  return (
    <section className="changed-files-summary" aria-label="此次处理修改的文件">
      <button
        type="button"
        className="changed-files-summary__toggle"
        aria-expanded={displayExpanded}
        aria-controls={listId}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="changed-files-summary__title">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" data-icon="file-stack" aria-hidden="true">
            <path d="M5 2.5h6.5a1 1 0 011 1V11" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
            <rect x="2.5" y="4.5" width="8.5" height="9" rx="1" stroke="currentColor" strokeWidth="1.25" />
            <path d="M4.5 7.5h4.5M4.5 10h4.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          </svg>
          <span>{getChangedFilesTitle(files, outcome)}</span>
        </span>
        <svg className={`changed-files-summary__chevron ${displayExpanded ? 'is-expanded' : ''}`} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {changedFilesIncomplete && (
        <div className="px-3 py-2">
          <ChangedFilesIncompleteNotice />
        </div>
      )}

      {displayExpanded && (
        <div id={listId} className="changed-files-summary__content">
          <div className="changed-files-summary__list">
            {visibleFiles.map(file => <ChangedFileRow key={file.path} file={file} projectPath={projectPath}
              readOnly={readOnly} onOpenFile={onOpenFile} />)}
          </div>
          {remaining > 0 && (
            <button type="button" className="changed-files-summary__more" onClick={() => setShowAll(true)}>
              当前显示 {visibleFiles.length} / {files.length} 个，查看其余 {remaining} 个文件
            </button>
          )}
        </div>
      )}
    </section>
  );
}
