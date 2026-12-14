import type { EngineConcurrencyDto, EngineId, EngineMaintenanceStatusDto } from '../../generated/relay-contracts.ts';
import { formatEngineMaintenanceVersion, needsVersionRestart, getEngineMaintenancePresentation } from './engine-maintenance-presentation.ts';

export interface EngineMaintenanceSummary {
  label: string;
  statusLabel: string;
  statusTone: ReturnType<typeof getEngineMaintenancePresentation>['statusTone'];
  versionLabel: string;
  activityLabel: string;
  statusMessage: string | null;
}

export function getEngineSummary(engine: EngineMaintenanceStatusDto): EngineMaintenanceSummary {
  const presentation = getEngineMaintenancePresentation(engine);
  const versionLabel = engine.availabilityStage === 'not_installed' ? '未安装'
    : !engine.installedVersion ? '版本未知'
    : engine.updateAvailable && engine.latestVersion
    ? `${formatEngineMaintenanceVersion(engine.installedVersion)} → ${formatEngineMaintenanceVersion(engine.latestVersion)}`
    : `当前 ${formatEngineMaintenanceVersion(engine.installedVersion)}`;
  const activity = [
    engine.activeTaskCount > 0 ? `${engine.activeTaskCount} 个任务` : null,
    engine.activeInstanceCount > 0 ? `${engine.activeInstanceCount} 个实例` : null,
  ].filter((value): value is string => Boolean(value));
  return {
    label: engine.label,
    statusLabel: presentation.statusLabel,
    statusTone: presentation.statusTone,
    versionLabel,
    activityLabel: activity.length > 0 ? activity.join(' · ') : '无活动任务或实例',
    statusMessage: engine.statusMessage ?? null,
  };
}

export function selectEngineId(
  requested: EngineId | null,
  engines: readonly EngineMaintenanceStatusDto[],
): EngineId | null {
  if (requested && engines.some((engine) => engine.engineId === requested)) return requested;
  return engines[0]?.engineId ?? null;
}

export function getEngineMetrics(
  engines: readonly EngineMaintenanceStatusDto[],
  capacity: readonly Pick<EngineConcurrencyDto, 'engineId' | 'activeTurns' | 'queuedTurns'>[],
) {
  const resources = capacity.filter(item => engines.some(engine => engine.engineId === item.engineId));
  const available = engines.filter(engine => getEngineMaintenancePresentation(engine).statusTone === 'success');
  const attention = engines.filter(engine => !available.includes(engine) || needsVersionRestart(engine));
  const updates = engines.filter(engine => engine.updateAvailable);
  return [
    { label: '可用', value: `${available.length}/${engines.length}`, targets: available },
    ...(['activeTurns', 'queuedTurns'] as const).map(field => ({
      label: field === 'activeTurns' ? '执行中' : '排队中',
      value: resources.length ? resources.reduce((total, item) => total + item[field], 0) : '—',
      targets: engines.filter(engine => resources.some(item => item.engineId === engine.engineId && item[field] > 0)),
    })),
    { label: '可更新', value: updates.length, targets: updates },
    { label: '需处理', value: attention.length, targets: attention },
  ];
}
