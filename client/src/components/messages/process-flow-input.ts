import type { Message } from '../../stores/chat';
import type { SessionFollowupDto } from '../../generated/relay-contracts';
import type { FlowInput, FlowState, FlowUiState, ProcessView } from './process-flow-model';
import { followupStatusLabels } from './followup-status-labels.ts';

export function resetFlowCategoryExpansion(ui: FlowUiState, keepRoot = false, parentId?: string) {
  if (!keepRoot) ui.categoryOpen = {};
  ui.selectedNodeId = undefined;
  const scope = parentId ? `${parentId}:` : '';
  for (const key of Object.keys(ui.expanded)) if (key.startsWith(`subgroup:${scope}`) || key.startsWith(`capability:${scope}`)) delete ui.expanded[key];
}

export function parseProcessView(value: string | null): ProcessView { return value === 'time' || value === 'category' ? value : 'list'; }

export function hasFlowTextSelection(selection: Pick<Selection, 'isCollapsed' | 'anchorNode' | 'focusNode'> | null, container: Pick<Node, 'contains'>): boolean {
  return Boolean(selection && !selection.isCollapsed && (container.contains(selection.anchorNode) || container.contains(selection.focusNode)));
}

export function makeFlowInput(message: Pick<Message, 'id' | 'content' | 'replyToAsyncQuestionId' | 'attachments'> & { created_at?: number }, initial = false): FlowInput {
  return { id: `input:${message.id}`, recordedAt: message.created_at, content: message.content || '附件消息', kind: message.replyToAsyncQuestionId ? 'answer' : initial ? 'initial' : 'supplement', delivery: initial ? '请求已接收' : '消息已保存', state: 'completed', positionKnown: initial, attachments: message.attachments };
}

const STATES: Record<SessionFollowupDto['state'], FlowState> = {
  received: 'waiting', steering: 'waiting', steered: 'completed',
  queued: 'waiting', dispatching: 'waiting', delivered: 'completed',
  paused: 'waiting', uncertain: 'unknown', cancelled: 'stopped',
};
export function makeFlowFollowup(followup: SessionFollowupDto): FlowInput {
  return { ...makeFlowInput({ ...followup, created_at: followup.createdAt, replyToAsyncQuestionId: followup.replyToAsyncQuestionId || undefined }),
    delivery: followupStatusLabels[followup.state], state: STATES[followup.state] };
}
