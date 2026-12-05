import type { SessionFollowupDto } from '../../generated/relay-contracts';

export const followupStatusLabels: Record<SessionFollowupDto['state'], string> = {
  received: '正在发送',
  steering: '正在发送',
  steered: '已加入当前任务',
  queued: '等待下一轮',
  dispatching: '正在发送',
  delivered: '已入队',
  paused: '已暂停',
  uncertain: '发送结果待确认',
  cancelled: '已取消',
};
