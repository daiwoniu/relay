import Tooltip from '../ui/Tooltip';
import { useState } from 'react';
import type { SessionFollowupDto } from '../../generated/relay-contracts';
import { canCancelFollowup, isPendingFollowup } from '../../stores/session-followups';
import ConfirmDialog from '../ui/ConfirmDialog';
import MessageAttachmentList from '../messages/MessageAttachmentList';
import { featureAction } from '../../analytics/features';
import { followupStatusLabels } from '../messages/followup-status-labels';

const pauseReasons: Record<string, string> = {
  PREVIOUS_TURN_STOPPED: '上一轮已停止',
  PREVIOUS_TURN_CANCELLED: '上一轮已取消',
  PREVIOUS_TURN_FAILED: '上一轮未完成',
  PREVIOUS_TURN_UNCONFIRMED: '上一轮结果未确认',
  DISPATCH_FAILED: '未能加入发送队列',
  CONFIRMATION_CLEARED: '等待你继续发送',
};

export function SessionFollowupStatus({ followups, onCancel, onResume }: {
  followups: SessionFollowupDto[];
  onCancel?: (messageId: string) => void;
  onResume?: () => void;
}) {
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const visible = followups.filter(isPendingFollowup);
  if (visible.length === 0) return null;
  const first = visible[0];
  const paused = first.state === 'paused';
  const pauseReason = paused && first.errorCode ? pauseReasons[first.errorCode] : undefined;
  const title = followupStatusLabels[first.state];
  return <><div className="mx-auto w-full max-w-3xl space-y-2 px-4 pb-2" aria-label="后续消息状态">
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span role="status">{title} · {visible.length} 条{pauseReason ? ` · ${pauseReason}` : ''}</span>
      {paused && onResume && <button type="button" onClick={onResume} className="min-h-9 px-2 font-medium text-[var(--color-primary)]">继续发送</button>}
    </div>
    <details className="rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-secondary)]"
      onToggle={(event) => { if (event.currentTarget.open) featureAction('message', 'expand_details', 'message'); }}>
      <summary className="cursor-pointer px-3 py-2 text-xs">查看待发消息</summary>
      <div className="max-h-56 overflow-y-auto">
        {visible.map((item) => <div key={item.id} className="relative min-h-10 border-t border-[var(--color-border)] px-3 py-2 pr-11 text-sm">
          <MessageAttachmentList attachments={item.attachments} />
          <div className="whitespace-pre-wrap break-words text-[var(--color-text)]">{item.content || '附件消息'}</div>
          {item.state === 'uncertain' && <div className="mt-1 text-xs text-[var(--color-text-secondary)]">请先核对聊天记录</div>}
          {canCancelFollowup(item.state) && onCancel && <Tooltip content={item.state === 'uncertain' ? '核对后移除此消息' : '移除此待发消息'} asChild><button type="button" onClick={() => {
            if (item.state === 'uncertain') { setConfirmCancelId(item.id); return; }
            onCancel(item.id);
          }} className="absolute right-1 top-0 flex h-10 w-10 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-danger-hover)] hover:text-[var(--color-status-danger)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus-ring)]" aria-label={item.state === 'uncertain' ? '核对后移除此消息' : '移除此待发消息'}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
          </button></Tooltip>}
        </div>)}
      </div>
    </details>
  </div><ConfirmDialog
    open={confirmCancelId !== null}
    title="移除待发送消息？"
    tone="warning"
    description="这条消息可能已经送达。请先核对聊天记录。"
    confirmLabel="确认移除"
    onCancel={() => setConfirmCancelId(null)}
    onConfirm={() => {
      if (confirmCancelId) onCancel?.(confirmCancelId);
      setConfirmCancelId(null);
    }}
  /></>;
}
