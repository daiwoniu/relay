import type { WorkspaceConsoleResponsibilityDto } from '../../generated/relay-contracts';
import { responsibilityClassificationNotice, responsibilityEvidenceReasons } from './workspace-console-view-model.ts';

const reasonLabels: Record<string, string> = {
  unmapped_role: '尚未取得飞书角色定义',
  unverified_role_responsibility: '已识别参与角色，当前处理责任待核实',
  missing_responsibility_fields: '飞书返回的责任字段不完整',
  unknown_workflow: '缺少可识别的流程节点',
  unknown_node_status: '本人负责的节点状态待核实',
  unknown_subtask_node: '未完成子任务的所属节点状态待核实',
  invalid_archived_flag: '归档状态待核实',
};

export default function WorkspaceResponsibilityNotice({ responsibility }: {
  responsibility: Pick<WorkspaceConsoleResponsibilityDto, 'complete' | 'unverifiedCount'> &
    Partial<Pick<WorkspaceConsoleResponsibilityDto, 'relationCoverage' | 'items' | 'workbenchItems'>> | null;
}) {
  const notice = responsibilityClassificationNotice(responsibility);
  const relation = responsibility && responsibility.relationCoverage !== 'complete' ? '部分飞书关联尚未核实；未显示的关联项不代表不存在。' : null;
  if (!notice && !relation) return null;

  const classifiedIds = new Set(responsibility?.items?.map(item => item.workItemId));
  const candidates = notice ? (responsibility?.workbenchItems ?? []).filter(item =>
    responsibilityEvidenceReasons(item).some(reason => reason !== 'unmapped_role'
      || (!item.isArchivedState && !item.flowFinished && !classifiedIds.has(item.workItemId)))) : [];
  return <div role="status" className="rounded-lg border border-amber-400/25 bg-amber-950/25 px-3 py-2 text-sm">
    {notice && <p>{notice}</p>}
    {candidates.length > 0 && <ul className="mt-2 list-disc space-y-2 pl-5">
      {candidates.map(item => {
        const reasons = responsibilityEvidenceReasons(item);
        const subtasks = reasons.includes('unknown_subtask_node')
          ? (item.mySubtasks ?? []).filter(task => !task.passed && task.phase === 'unknown') : [];
        return <li key={item.workItemId} className="break-words">
          <p className="font-medium">{item.title}（工作项 {item.workItemId}）</p>
          <p>{reasons.map(reason => reasonLabels[reason] ?? '责任证据待核实').join('、')}</p>
          {subtasks.map(task => <p key={task.id} className="text-xs">
            子任务「{task.title}」（{task.id}）{task.nodeName && ` · 节点「${task.nodeName}」`}
          </p>)}
        </li>;
      })}
    </ul>}
    {relation && <p className={notice ? 'mt-2' : undefined}>{relation}</p>}
  </div>;
}
