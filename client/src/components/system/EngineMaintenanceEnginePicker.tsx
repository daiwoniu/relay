import { useEffect, useRef } from 'react';
import SessionEngineBadge from '../chat/SessionEngineBadge';
import { useEngineConcurrencyStore } from '../../stores/engine-concurrency';
import type { EngineId, EngineMaintenanceStatusDto } from '../../generated/relay-contracts';
import { getEngineSummary } from './engine-maintenance-layout';

interface EngineMaintenanceEnginePickerProps {
  engines: readonly EngineMaintenanceStatusDto[];
  selected: EngineId | null;
  disabled: boolean;
  maintaining?: EngineId;
  onSelect(engineId: EngineId): void;
}

function SummaryTone({ tone }: { tone: ReturnType<typeof getEngineSummary>['statusTone'] }) {
  const className = tone === 'success'
    ? 'bg-[var(--color-status-success)]'
    : tone === 'danger'
      ? 'bg-[var(--color-status-danger)]'
      : tone === 'warning'
        ? 'bg-[var(--color-status-warning)]'
        : 'bg-[var(--color-text-tertiary)]';
  return <span aria-hidden="true" className={`mt-1.5 size-2 shrink-0 rounded-full ${className}`} />;
}

export default function EngineMaintenanceEnginePicker({ engines, selected, disabled, maintaining, onSelect }: EngineMaintenanceEnginePickerProps) {
  const resources = useEngineConcurrencyStore(state => state.concurrencyByResourceKey);
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    const current = list.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (current && list.current && list.current.scrollWidth > list.current.clientWidth) {
      list.current.scrollLeft = current.offsetLeft - (list.current.clientWidth - current.offsetWidth) / 2;
    }
  }, [selected]);
  return <nav ref={list} aria-label="选择引擎" className="engine-picker">
    {engines.map(engine => {
      const summary = getEngineSummary(engine);
      const capacity = Object.values(resources).filter(item => item.engineId === engine.engineId);
      const active = capacity.reduce((sum, item) => sum + item.activeTurns, 0);
      const queued = capacity.reduce((sum, item) => sum + item.queuedTurns, 0);
      const limit = capacity.reduce((sum, item) => sum + item.maxActiveTurns, 0);
      const activity = maintaining === engine.engineId ? '维护中'
        : !capacity.length ? summary.activityLabel
        : [active ? `执行 ${active}/${limit}` : '空闲', queued ? `排队 ${queued}` : ''].filter(Boolean).join(' · ');
      return <button key={engine.engineId} type="button" disabled={disabled} aria-pressed={engine.engineId === selected}
        onClick={() => onSelect(engine.engineId)} className="engine-picker-item">
        <span className="flex items-center gap-1.5 text-sm font-semibold">
          <SessionEngineBadge engine={engine.engineId} />{engine.label}
          {engine.updateAvailable && <span aria-label="有新版本" className="ml-auto text-[var(--color-primary)]">↑</span>}
        </span>
        <span className="flex items-start gap-1.5 text-[11px] leading-5">
          <SummaryTone tone={summary.statusTone} />
          {summary.statusTone === 'success' ? activity : summary.statusLabel}
        </span>
        <span className="hidden text-[11px] tabular-nums text-[var(--color-text-tertiary)] lg:block">{summary.versionLabel}</span>
      </button>;
    })}
  </nav>;
}
