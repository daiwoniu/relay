import type { EngineMaintenanceStatusDto } from '../contracts/index.js';
import { doubaoProcessManager, inspectDoubaoStatus } from '../doubao/local-cli.js';
import type { EngineMaintenanceAdapter } from '../engine/maintenance.js';
import { compareCodexVersions } from './codex-version.js';

export class DoubaoMaintenanceAdapter implements EngineMaintenanceAdapter {
  readonly id = 'doubao' as const;
  private latest: string | null = null;
  private latestCheckedAt: number | null = null;
  private latestCheckStatus: 'idle' | 'success' | 'error' = 'idle';

  async getStatus(): Promise<EngineMaintenanceStatusDto> {
    const local = await inspectDoubaoStatus();
    return {
      engineId: this.id,
      label: '豆包',
      installedVersion: local.version ?? null,
      installedAt: null,
      runningVersion: null,
      latestVersion: this.latest,
      releaseOverview: null,
      releasePublishedAt: null,
      updateAvailable: this.latest && local.version ? compareCodexVersions(this.latest, local.version) > 0 : null,
      latestCheckStatus: this.latestCheckStatus,
      latestCheckedAt: this.latestCheckedAt,
      installSource: 'unknown',
      activeTaskCount: 0,
      activeInstanceCount: doubaoProcessManager.size,
      instanceVersions: [],
      readiness: local.available ? 'ready' : local.installed ? 'failed' : 'unknown',
      readinessCheckedAt: null,
      availabilityStage: local.availabilityStage,
      statusMessage: local.message,
      loginCommand: !local.installed ? 'npm install -g @bytedance/doubao-cli --foreground-scripts'
        : local.availabilityStage === 'installed_auth_required' ? 'doubao login' : null,
      recommendedAction: null,
      actions: [],
    };
  }

  async checkLatest(): Promise<EngineMaintenanceStatusDto> {
    this.latestCheckedAt = Date.now();
    try {
      const response = await fetch('https://registry.npmjs.org/-/package/@bytedance%2fdoubao-cli/dist-tags', {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('DOUBAO_REGISTRY_UNAVAILABLE');
      const { latest } = await response.json() as { latest?: unknown };
      if (typeof latest !== 'string' || !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error('DOUBAO_REGISTRY_INVALID');
      this.latest = latest;
      this.latestCheckStatus = 'success';
    } catch {
      this.latestCheckStatus = 'error';
    }
    return this.getStatus();
  }
}
