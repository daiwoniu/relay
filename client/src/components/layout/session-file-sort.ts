import type { SessionChangedFileDto } from '../../generated/relay-contracts';
import { splitChangedFilePath } from '../messages/changed-files-view.ts';

export const SESSION_FILE_SORT_FIELDS = [
  { field: 'change', label: '变更', name: '修改类型' },
  { field: 'type', label: '类型', name: '文件类型' },
  { field: 'name', label: '文件名', name: '文件名' },
  { field: 'path', label: '路径', name: '文件路径' },
  { field: 'size', label: '大小', name: '文件大小' },
  { field: 'time', label: '时间', name: '最后更新时间' },
] as const;

type SortField = (typeof SESSION_FILE_SORT_FIELDS)[number]['field'];
export type SessionFileSort = { field: SortField; direction: 'asc' | 'desc' } | null;

export function nextSessionFileSort(current: SessionFileSort, field: SortField): SessionFileSort {
  if (current?.field !== field) return { field, direction: 'asc' };
  return current.direction === 'asc' ? { field, direction: 'desc' } : null;
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const changeOrder = { added: 0, modified: 1, deleted: 2 };
const sortValue: Record<SortField, (file: SessionChangedFileDto) => string | number | undefined> = {
  change: file => changeOrder[file.changeType],
  name: file => splitChangedFilePath(file.path).name,
  path: file => file.path.replace(/\\/g, '/'),
  type: file => {
    const { name } = splitChangedFilePath(file.path);
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : '';
  },
  size: file => file.size,
  time: file => file.changedAt,
};

export function sortSessionFiles(files: readonly SessionChangedFileDto[], sort: SessionFileSort) {
  if (!sort) return files;
  const valueOf = sortValue[sort.field];
  const direction = sort.direction === 'asc' ? 1 : -1;
  return files.map(file => ({ file, value: valueOf(file) })).sort(({ value: left }, { value: right }) => {
    if (left === undefined) return right === undefined ? 0 : 1;
    if (right === undefined) return -1;
    const comparison = typeof left === 'number' && typeof right === 'number'
      ? left - right : collator.compare(String(left), String(right));
    return direction * comparison;
  }).map(({ file }) => file);
}
