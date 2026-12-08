import type { ChangedFileDto } from '../../generated/relay-contracts';
import Tooltip from '../ui/Tooltip';
import FileTypeIcon from './FileTypeIcon';
import {
  formatChangedFileSize,
  getChangedFilePresentation,
  resolveChangedFilePreviewPath,
  splitChangedFilePath,
} from './changed-files-view';
import { previewPathKey } from './file-preview-path';
import { formatContextualDateTime } from '../../utils/date-display';

export default function ChangedFileRow({
  file, projectPath, activePath, readOnly, rootLabel, changedAt, onOpenFile,
}: {
  file: ChangedFileDto;
  projectPath?: string;
  activePath?: string;
  readOnly?: boolean;
  rootLabel?: string;
  changedAt?: number;
  onOpenFile: (path: string) => void;
}) {
  const presentation = getChangedFilePresentation(file.changeType);
  const { name, directory } = splitChangedFilePath(file.path);
  const address = directory || rootLabel;
  const sizeLabel = formatChangedFileSize(file.size);
  const changedAtLabel = formatContextualDateTime(changedAt, { seconds: true, fallback: '' });
  const disabled = readOnly || file.changeType === 'deleted' || (!file.external && !projectPath);
  const target = disabled ? undefined : resolveChangedFilePreviewPath(file, projectPath);
  const selected = Boolean(activePath && target && previewPathKey(target) === previewPathKey(activePath));
  const previewLabel = file.external
    ? `点击申请单文件授权并预览：${file.path}`
    : `点击预览文件：${file.path}`;
  const row = (
    <button type="button" className={`changed-file-row changed-file-row--${presentation.tone}`}
      disabled={disabled} aria-current={selected || undefined}
      aria-label={disabled ? `${presentation.label}：${file.path}` : previewLabel}
      aria-description={[disabled ? '' : presentation.label, sizeLabel, changedAtLabel && `最后改动于 ${changedAtLabel}`].filter(Boolean).join('，') || undefined}
      onClick={() => {
        if (target) onOpenFile(target);
      }}>
      <span className="changed-file-row__marker" aria-hidden="true">{presentation.marker}</span>
      <span className="changed-file-row__path">
        <span className="changed-file-row__name inline-flex items-center gap-1">
          <FileTypeIcon filePath={file.path} className="shrink-0 text-[var(--color-text-tertiary)]" />
          <span className="min-w-0 overflow-hidden text-ellipsis">{name}</span>
        </span>
        {address && <span className="changed-file-row__directory">{address}</span>}
      </span>
      {(sizeLabel || changedAtLabel) && (
        <span className="changed-file-row__metadata">
          {sizeLabel && <span className="changed-file-row__size">{sizeLabel}</span>}
          {changedAt !== undefined && changedAtLabel && (
            <time className="changed-file-row__changed-at" dateTime={new Date(changedAt).toISOString()}>{changedAtLabel}</time>
          )}
        </span>
      )}
    </button>
  );
  return disabled ? row : <Tooltip className="w-full" content={previewLabel}>{row}</Tooltip>;
}
