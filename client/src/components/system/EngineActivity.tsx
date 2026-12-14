import { useEffect, useState } from 'react';
import type { EngineId, EngineMaintenanceStatusDto, SessionStatus } from '../../generated/relay-contracts';
import { useChatStore } from '../../stores/chat';
import { useEngineConcurrencyStore } from '../../stores/engine-concurrency';
import { getEngineMetrics } from './engine-maintenance-layout';

export function EngineOverview({ engines, selected, disabled, onSelect }: {
  engines: EngineMaintenanceStatusDto[];
  selected: EngineId;
  disabled: boolean;
  onSelect(id: EngineId): void;
}) {
  const capacity = useEngineConcurrencyStore(state => state.concurrencyByResourceKey);
  const metrics = getEngineMetrics(engines, Object.values(capacity));
  return <div className="engine-overview" role="group" aria-label="引擎总览">
    {metrics.map(({ label, value, targets }) => {
      const index = targets.findIndex(item => item.engineId === selected);
      const next = targets.length ? targets[(index + 1) % targets.length] : null;
      return <button type="button" key={label} disabled={disabled || !next}
        title={next ? `查看${next.label}` : undefined} onClick={() => next && onSelect(next.engineId)}>
        <strong>{value}</strong>{label}
      </button>;
    })}
  </div>;
}

const taskLabels: Partial<Record<SessionStatus, string>> = {
  queued: '排队中', pending: '启动中', processing: '执行中', stopping: '停止中',
  recovering: '恢复中', awaiting_action: '等待操作',
};

export function EngineTasks({ engineId, onOpen }: { engineId: EngineId; onOpen(id: string): void }) {
  const sessions = useChatStore(state => state.sessions);
  const queues = useEngineConcurrencyStore(state => state.queueBySessionId);
  const streamingId = useChatStore(state => state.streaming.streamingSessionId);
  const start = useChatStore(state => state.streaming.startTime);
  const tasks = sessions.filter(session => session.engine === engineId && taskLabels[session.status]);
  const [now, setNow] = useState(Date.now);
  const visible = tasks.length > 0;
  useEffect(() => {
    if (!visible) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, [visible]);
  if (!visible) return null;
  return <section className="theme-surface engine-maintenance-card">
    <h3 className="text-sm font-semibold">可见任务 · {tasks.length}</h3>
    <div className="mt-1 max-h-48 divide-y divide-[var(--color-border-light)] overflow-auto">
      {tasks.map(task => {
        const label = task.status === 'awaiting_action' && task.pending_action_kind === 'approval'
          ? '等待审批' : taskLabels[task.status];
        const since = task.status === 'queued' ? queues[task.id]?.createdAt : task.id === streamingId ? start : null;
        const minutes = since ? Math.max(0, Math.floor((now - since) / 60000)) : null;
        return <button key={task.id} type="button" onClick={() => onOpen(task.id)}
          className="flex min-h-11 w-full items-center gap-2 text-left text-xs hover:text-[var(--color-primary)]">
          <span className="min-w-0 flex-1 truncate">{task.title || '新会话'}</span>
          <span className="text-[var(--color-text-secondary)]">{label}
            {minutes !== null && (minutes ? ` · ${minutes} 分钟` : ' · 不足 1 分钟')}
          </span>
          <span aria-hidden="true">↗</span>
        </button>;
      })}
    </div>
  </section>;
}
