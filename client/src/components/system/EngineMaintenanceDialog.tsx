import Tooltip from '../ui/Tooltip';
import { featureAction, localAction, useFeatureView } from '../../analytics/features';
import { EngineOverview, EngineTasks } from './EngineActivity';
import FailureNotice from '../ui/FailureNotice';
import { useEffect, useState } from 'react';
import { useAuth } from '../../auth/AuthContext';
import { useEngineMaintenance } from '../../hooks/useEngineMaintenance';
import type { EngineMaintenanceAction, EngineMaintenanceActionDto, EngineMaintenanceStatusDto } from '../../generated/relay-contracts';
import ConfirmDialog from '../ui/ConfirmDialog';
import PanelShell from '../ui/PanelShell';
import { copyToClipboard } from '../../utils/clipboard';
import MaintenanceProgress from './MaintenanceProgress';
import MaintenanceOutput from './MaintenanceOutput';
import SessionEngineBadge from '../chat/SessionEngineBadge';
import EngineConcurrencySection from '../settings/EngineConcurrencySection';
import EngineMaintenanceEnginePicker from './EngineMaintenanceEnginePicker';
import { selectEngineId } from './engine-maintenance-layout';
import { formatEngineMaintenanceVersion, formatEngineReleaseTime, getEngineMaintenancePresentation, getReleaseOverviewPresentation } from './engine-maintenance-presentation';
import { engineLabel } from '../../engine/catalog';

const operationLabel: Record<EngineMaintenanceAction, string> = { install: '正在安装', restart: '正在重启', upgrade: '正在升级', upgrade_and_restart: '正在升级并重启', recheck: '正在检测' };
const engineConfigLabel = (engineId: EngineMaintenanceStatusDto['engineId']) => engineLabel(engineId);

function MaintenanceActionButton({ action, primary = false, disabled, onAction, className = '' }: { action: EngineMaintenanceActionDto; primary?: boolean; disabled: boolean; onAction(action: EngineMaintenanceAction): void; className?: string }) {
  return <Tooltip content={action.reason || undefined} asChild><button type="button" disabled={disabled || !action.enabled} onClick={() => onAction(action.action)} className={`${primary ? 'engine-maintenance-primary' : 'engine-maintenance-control'} min-h-11 rounded-lg px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-45 ${className}`}>
    {action.label}{action.reason && !action.enabled && <span className="mt-0.5 block text-[11px] font-normal opacity-75">{action.reason}</span>}
  </button></Tooltip>;
}

function ReleaseOverviewCard({ engine, releaseTime, releaseDateTime }: { engine: EngineMaintenanceStatusDto; releaseTime: string | null; releaseDateTime: string | null }) {
  const overview = engine.releaseOverview;
  const content = overview ? getReleaseOverviewPresentation(overview) : null;
  const officialUrl = overview?.officialUrl;
  return <div className="mt-3 rounded-lg border border-[var(--color-notice-info-border)] bg-[var(--color-notice-info-bg)] px-2.5 py-2 text-xs text-[var(--color-text-secondary)]">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5"><p className="font-medium text-[var(--color-text)]">版本概览</p>{releaseTime && releaseDateTime && <time dateTime={releaseDateTime} className="text-[11px] text-[var(--color-text-tertiary)]">发布于 {releaseTime}</time>}</div>
    {content ? <div className="mt-1.5 leading-5">
      <p className="font-medium text-[var(--color-text)]">{content.headline}</p>
      <p>{content.detail}</p>
      {content.supplemental && <p className="text-[var(--color-text-tertiary)]">{content.supplemental}</p>}
      {officialUrl && <a href={officialUrl} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex min-h-7 items-center font-medium text-[var(--color-primary)] underline-offset-2 hover:underline focus-visible:underline">查看官方说明<span className="sr-only">（在新窗口打开）</span></a>}
    </div> : <p className="mt-1.5 leading-5">该引擎暂未提供结构化版本说明。</p>}
  </div>;
}

function MaintenanceCommand({ command, label }: { command: string; label: string }) {
  const [feedback, setFeedback] = useState('');
  const copy = async () => {
    const report = localAction('maintenance', 'copy', 'admin');
    try { await copyToClipboard(command); setFeedback('已复制'); report(true); }
    catch { setFeedback('请手动复制'); report(false); }
  };
  return <div className="mt-3 rounded-lg bg-[var(--color-bg-secondary)] p-2 text-xs">
    <div className="flex items-center justify-between gap-2">
      <span>{label} · 在服务器终端运行</span>
      <button type="button" onClick={() => void copy()} className="engine-maintenance-control min-h-9 shrink-0 rounded-md px-2">{feedback || '复制'}</button>
    </div>
    <code className="mt-1 block select-all break-all">{command}</code>
  </div>;
}

function EngineVersionSection({ engine, admin, checking, disabled, onCheck, onAction }: { engine: EngineMaintenanceStatusDto; admin: boolean; checking: boolean; disabled: boolean; onCheck(): void; onAction(action: EngineMaintenanceAction): void }) {
  const presentation = getEngineMaintenancePresentation(engine);
  const releaseTime = formatEngineReleaseTime(engine.releasePublishedAt);
  const releaseDateTime = releaseTime && engine.releasePublishedAt !== null && engine.releasePublishedAt !== undefined
    ? new Date(engine.releasePublishedAt).toISOString()
    : null;
  const [installationOpen, setInstallationOpen] = useState(presentation.openInstallationDetails);
  useEffect(() => { if (presentation.openInstallationDetails) setInstallationOpen(true); }, [presentation.openInstallationDetails]);
  return <section className="theme-surface engine-maintenance-card">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0"><h3 className="text-sm font-semibold text-[var(--color-text)]">版本维护</h3><p className={`mt-1 text-sm font-medium ${engine.updateAvailable ? 'text-[var(--color-status-processing)]' : 'text-[var(--color-text)]'}`}>{presentation.versionHeadline}</p></div>
      <button type="button" onClick={onCheck} disabled={checking || disabled} className="engine-maintenance-control min-h-11 shrink-0 rounded-lg px-3 text-xs disabled:opacity-40">{checking ? '检查中…' : '检查更新'}</button>
    </div>
    <dl className="engine-version-list mt-3 grid gap-2 text-xs">
        {engine.engineId === 'codex' && engine.activeInstanceCount > 0 && <div><dt className="text-[var(--color-text-tertiary)]">运行版本</dt><dd className="mt-0.5 text-[var(--color-text)]">{engine.runningVersion ? formatEngineMaintenanceVersion(engine.runningVersion) : '未知'}</dd></div>}
        <div><dt className="text-[var(--color-text-tertiary)]">安装版本</dt><dd className="mt-0.5 text-[var(--color-text)]">{engine.availabilityStage === 'not_installed' ? '未安装' : formatEngineMaintenanceVersion(engine.installedVersion)}{engine.installedAt ? <span className="mt-0.5 block text-[11px] text-[var(--color-text-tertiary)]">安装于 {formatEngineReleaseTime(engine.installedAt)}</span> : null}</dd></div>
        <div><dt className="text-[var(--color-text-tertiary)]">最新版本</dt><dd className="mt-0.5 text-[var(--color-text)]">{engine.latestVersion ? formatEngineMaintenanceVersion(engine.latestVersion) : '未检测'}{engine.latestVersion && releaseTime && releaseDateTime ? <time dateTime={releaseDateTime} className="mt-0.5 block text-[11px] text-[var(--color-text-tertiary)]">发布于 {releaseTime}</time> : null}</dd></div>
    </dl>
    {engine.latestCheckedAt && <p className="mt-2 text-[11px] text-[var(--color-text-tertiary)]">上次检查 {formatEngineReleaseTime(engine.latestCheckedAt)}</p>}
    {engine.latestCheckStatus === 'error' && <p role="status" className="mt-3 rounded-lg border border-[var(--color-notice-attention-border)] bg-[var(--color-notice-attention-bg)] px-2.5 py-2 text-xs text-[var(--color-status-warning)]">{engine.latestVersion ? '检查失败，显示上次获取的版本。' : '检查失败，暂时无法确认最新版本。'}</p>}
    {engine.updateAvailable && engine.releaseOverview && <details className="mt-2">
      <summary className="engine-maintenance-summary">更新内容</summary>
      <ReleaseOverviewCard engine={engine} releaseTime={releaseTime} releaseDateTime={releaseDateTime} />
    </details>}
    {engine.engineId === 'zcode' && engine.updateAvailable && (
      <p role="status" className="mt-3 rounded-lg border border-[var(--color-notice-info-border)] bg-[var(--color-notice-info-bg)] px-2.5 py-2 text-xs text-[var(--color-text-secondary)]">
        ZCode 为桌面应用，请在标题栏「帮助 → 检查更新」，或右键托盘图标选择「检查更新」。
        <a href="https://zcode.z.ai/changelog" target="_blank" rel="noopener noreferrer" className="ml-1 inline-flex min-h-7 items-center font-medium text-[var(--color-primary)] underline-offset-2 hover:underline focus-visible:underline">查看发布说明<span className="sr-only">（在新窗口打开）</span></a>
      </p>
    )}
    {engine.engineId === 'zcode' && <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <a href="zcode://" className="engine-maintenance-control inline-flex min-h-11 items-center rounded-lg px-3 py-2 text-sm font-medium">打开此设备上的 ZCode</a>
      <span className="text-xs text-[var(--color-text-tertiary)]">需当前设备已安装 ZCode；浏览器可能请求确认。</span>
    </div>}
    {engine.loginCommand && <MaintenanceCommand key={engine.loginCommand} command={engine.loginCommand}
      label={engine.availabilityStage === 'not_installed' ? '安装' : '登录'} />}
    {admin && engine.engineId === 'doubao' && engine.updateAvailable && engine.installSource === 'official_npm_global' && !engine.activeInstanceCount && !engine.activeTaskCount &&
      <MaintenanceCommand label="更新 npm 全局安装的豆包" command="npm install -g @bytedance/doubao-cli@latest --foreground-scripts" />}
    {engine.engineId === 'doubao' && engine.updateAvailable && engine.installSource !== 'official_npm_global' &&
      <p className="mt-2 text-xs text-[var(--color-text-secondary)]">未确认豆包来自 npm 全局安装。请管理员核对服务器上的 CLI 路径，按原安装方式更新，避免重复安装。</p>}
    {engine.engineId === 'doubao' && engine.updateAvailable && (engine.activeInstanceCount > 0 || engine.activeTaskCount > 0) &&
      <p className="mt-2 text-xs text-[var(--color-status-warning)]">豆包仍有活动任务或实例，请等它们结束后再更新。</p>}
    <details open={installationOpen} onToggle={(event) => setInstallationOpen(event.currentTarget.open)} className="mt-3 border-t border-[var(--color-border-light)] pt-1">
      <summary className="engine-maintenance-summary">版本与安装详情</summary>
      <dl className="engine-version-list grid gap-2 border-t border-[var(--color-border-light)] pt-3 text-xs">
        <div><dt className="text-[var(--color-text-tertiary)]">安装来源</dt><dd className="mt-0.5 text-[var(--color-text)]">{engine.installSource === 'official_npm_global' ? '官方 npm 全局安装' : engine.installSource === 'desktop' ? '桌面应用安装' : '来源未确认'}</dd></div>
        {engine.readinessCheckedAt && <div><dt>状态检测</dt><dd>{formatEngineReleaseTime(engine.readinessCheckedAt)}</dd></div>}
      </dl>
      {engine.instanceVersions.length > 0 && <p className="mt-3 text-xs text-[var(--color-text-secondary)]">实例版本：{engine.instanceVersions.map((item) => `${formatEngineMaintenanceVersion(item.version)} × ${item.count}`).join('，')}</p>}
      {engine.statusMessage && <p role="status" className="mt-3 rounded-lg border border-[var(--color-border-light)] bg-[var(--color-bg-secondary)] px-2.5 py-2 text-xs text-[var(--color-text-secondary)]">{engine.statusMessage}</p>}
    </details>
    {admin && presentation.secondaryActions.length > 0 &&
      <div aria-label="更多维护操作" className="grid gap-2 border-t border-[var(--color-border-light)] pt-3">
        {presentation.secondaryActions.map(action => <MaintenanceActionButton key={action.action} action={action}
          disabled={disabled} onAction={onAction} className="w-full" />)}
      </div>}
  </section>;
}

type EngineRequest = { engineId: EngineMaintenanceStatusDto['engineId'] };

function EngineMaintenanceDialogContent({ requestedEngine, mobile, onOpenSession, onClose }: { requestedEngine: EngineRequest | null; mobile: boolean; onOpenSession(id: string): void; onClose(): void }) {
  const initialEngineId = requestedEngine?.engineId ?? 'codex';
  const [handledRequest, setHandledRequest] = useState(requestedEngine);
  const { user } = useAuth();
  const [engineId, setEngineId] = useState(initialEngineId);
  const state = useEngineMaintenance(true, engineId);
  useEffect(() => {
    const selected = selectEngineId(engineId, state.snapshot?.engines ?? []);
    if (selected !== engineId) setEngineId(selected ?? initialEngineId);
  }, [engineId, state.snapshot]);
  const engine = state.snapshot?.engines.find((item) => item.engineId === engineId);
  const presentation = engine ? getEngineMaintenancePresentation(engine) : null;
  const pendingCapability = state.pending?.engine.actions.find((action) => action.action === state.pending?.action);
  const operationName = state.operation ? engineLabel(state.operation.engineId) : '';
  const select = (id: EngineRequest['engineId']) => {
    if (id !== engineId) featureAction('maintenance', 'select_engine', 'admin');
    setEngineId(id);
  };
  // stalled 不依赖 tracking：前端轮询超时后操作仍在后台执行，提示条和中止入口必须保留。
  const stalled = state.operation?.status === 'processing' && state.operation.stalled === true;
  const upgrading = state.operation?.action === 'upgrade' || state.operation?.action === 'upgrade_and_restart';
  const interactionLocked = state.submitting || state.aborting;
  const maintenanceBusy = interactionLocked || state.tracking || state.operation?.status === 'processing';
  const checkDisabled = maintenanceBusy || state.loading || !!state.checking;
  useEffect(() => {
    if (interactionLocked || requestedEngine === handledRequest) return;
    setHandledRequest(requestedEngine);
    if (requestedEngine) setEngineId(requestedEngine.engineId);
  }, [handledRequest, interactionLocked, requestedEngine]);
  const admin = user?.role === 'admin';
  const minimizedDescription = state.operation?.status === 'completed'
    ? `已完成 · ${state.operation.message}`
    : state.operation?.status === 'failed' ? `失败 · ${state.operation.message}`
      : state.error ? `维护异常 · ${state.error}`
      : state.tracking && state.operation
        ? `${operationLabel[state.operation.action]} · ${state.operationOutputDisconnected
          ? '进度暂时中断，等待恢复'
          : state.operationOutput?.lines.slice(-1)[0]?.trim() || state.operation.message}`
        : state.submitting ? '正在提交维护操作…' : undefined;
  return <>
    <PanelShell open mobile={mobile} onClose={() => { if (!interactionLocked) onClose(); }}
      closeDisabled={interactionLocked} closeOnBackdrop={!interactionLocked} closeOnEscape={!interactionLocked && !state.pending}
      title={`${engine?.label || engineId} ${admin ? '维护' : '状态'}`}
      description={<span className="flex items-center gap-2">
        {presentation && <span role="status" className={`engine-maintenance-status ${presentation.statusTone}`}>● {presentation.statusLabel}</span>}
        {engine && <span>{engine.engineId === 'codex' ? '独立服务' : engine.engineId === 'zcode' ? '工作区共享' : '按需启动'} · {engine.activeInstanceCount} 个实例</span>}
      </span>}
      minimizedDescription={state.operation ? `${operationName} · ${minimizedDescription || state.operation.message}` : minimizedDescription}
      minimizedDescriptionActive={state.submitting || state.tracking} titleId="engine-maintenance-title"
      icon={<SessionEngineBadge engine={engineId} />} size="operations"
      bodyClassName={`engine-maintenance-scroll space-y-3 p-3 ${admin && presentation?.primaryAction ? 'has-primary' : ''}`}
      footer={admin && engine && presentation?.primaryAction ? <MaintenanceActionButton action={presentation.primaryAction} primary
        disabled={checkDisabled} onAction={action => state.request(engine, action)} className="w-full" /> : undefined}
      footerClassName="engine-maintenance-footer">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-[var(--color-text-secondary)]">{state.updatedAt ? `更新于 ${new Date(state.updatedAt).toLocaleTimeString('zh-CN', {hour12:false})}` : '引擎总览'}</span>
        <div className="flex gap-2">
          <button type="button" disabled={checkDisabled} className="engine-maintenance-control min-h-10 rounded-lg px-3 disabled:opacity-50"
            onClick={() => { featureAction('maintenance', 'refresh', 'admin'); void state.refresh(); }}>{state.loading ? '刷新中…' : '刷新状态'}</button>
          <button type="button" disabled={!state.snapshot || checkDisabled} className="engine-maintenance-control min-h-10 rounded-lg px-3 disabled:opacity-50"
            onClick={() => void state.checkLatest()}>{state.checking ? `检查 ${engineLabel(state.checking)}…` : '全部检查更新'}</button>
        </div>
      </div>
      {state.checkSummary && !state.checking && <p role="status" className="text-xs text-[var(--color-text-secondary)]">{state.checkSummary}</p>}
      {state.snapshot && <EngineOverview engines={state.snapshot.engines} selected={engineId} disabled={interactionLocked} onSelect={select} />}
      {!state.snapshot && state.loading && <p role="status" className="py-10 text-center text-sm">正在读取引擎状态…</p>}
      {!state.snapshot && state.error && <FailureNotice error={state.error} />}
      {state.snapshot && <div className="flex flex-col gap-3 lg:flex-row">
        <EngineMaintenanceEnginePicker engines={state.snapshot.engines} selected={engineId} disabled={interactionLocked}
          maintaining={state.operation?.status === 'processing' ? state.operation.engineId : undefined} onSelect={select} />
        <div className="min-w-0 flex-1 space-y-3">
        {state.operation?.status === 'processing' && !state.tracking && <button type="button" className="engine-maintenance-control min-h-10 rounded-lg px-3 text-xs" disabled={interactionLocked} onClick={state.resume}>重新获取 {operationName} 维护进度</button>}
        {state.tracking && state.operation && <MaintenanceProgress key={state.operation.operationId} title={`${operationName} · ${operationLabel[state.operation.action]}`} detail={state.operation.message} output={state.operationOutput} outputDisconnected={state.operationOutputDisconnected} />}
        {stalled && <div role="status" className="rounded-xl border border-[var(--color-notice-attention-border)] bg-[var(--color-notice-attention-bg)] px-3 py-2 text-xs">
          <strong className="block text-[var(--color-text)]">{operationName} · 长时间无进展</strong>
          <span className="mt-0.5 block text-[var(--color-text-secondary)]">已至少 5 分钟未收到新输出。可继续等待。
            {upgrading ? '中止后可能需要手动恢复原版本。' : state.operation?.action === 'install'
              ? '中止后可能需要重新安装。' : state.operation?.action === 'restart'
                ? '中止后请检查引擎是否可用。' : '中止后需重新检测可用性。'}
          </span>
          <div className="mt-2 flex flex-wrap gap-2">
            {admin && <button type="button" disabled={state.aborting} onClick={() => void state.abort()} className="engine-maintenance-control min-h-9 rounded-lg px-3 text-xs font-medium disabled:opacity-40">{state.aborting ? '正在中止…' : '请求中止'}</button>}
            <button type="button" disabled={interactionLocked} onClick={onClose} className="engine-maintenance-control min-h-9 rounded-lg px-3 text-xs">关闭面板继续等待</button>
          </div>
        </div>}
        {state.operation?.status === 'completed' && <div role="status" aria-live="polite" className="rounded-xl border border-[var(--color-status-success)]/35 bg-[var(--color-notice-info-bg)] px-3 py-2 text-xs text-[var(--color-status-success)]"><strong className="block text-[var(--color-text)]">{operationName} · 已完成</strong><span className="mt-0.5 block">{state.operation.message}</span></div>}
        {state.operation?.status === 'failed' && <div role="alert" className="rounded-xl border border-[var(--color-status-danger)]/35 bg-[var(--color-danger-hover)] px-3 py-2 text-xs text-[var(--color-status-danger)]"><strong className="block text-[var(--color-text)]">{operationName} · 失败</strong><FailureNotice error={state.operation.message} /></div>}
        {!state.tracking && state.operationOutput && <MaintenanceOutput snapshot={state.operationOutput} disconnected={state.operationOutputDisconnected} />}
        {state.error && <div role="alert" className="rounded-xl border border-[var(--color-status-danger)]/35 bg-[var(--color-danger-hover)] px-3 py-2 text-xs text-[var(--color-status-danger)]"><FailureNotice error={state.error} /></div>}
          {engine && <div className="grid items-start gap-3 lg:grid-cols-2">
            <div className="min-w-0 space-y-3">
              <EngineConcurrencySection engineId={engineId} admin={admin} disabled={maintenanceBusy} updatedAt={state.updatedAt} />
              <EngineTasks engineId={engineId} onOpen={id => {
                if (interactionLocked) return;
                featureAction('maintenance', 'open_session', 'admin');
                onClose();
                onOpenSession(id);
              }} />
            </div>
            <EngineVersionSection key={engineId} engine={engine} admin={admin} checking={state.checking === engine.engineId}
              disabled={maintenanceBusy || !!state.checking || state.loading} onCheck={() => void state.checkLatest(engine.engineId)}
              onAction={action => state.request(engine, action)} />
          </div>}
        </div>
      </div>}
        {!admin && <p className="text-center text-xs text-[var(--color-text-tertiary)]">当前账号为只读模式，可查看状态与诊断；仅管理员可以调整并发或执行维护操作。</p>}
    </PanelShell>
    <ConfirmDialog open={Boolean(state.pending)} title="确认引擎维护" tone={pendingCapability?.interruptsActiveTasks ? 'danger' : 'warning'} description={state.pending ? `即将执行：${pendingCapability?.label || state.pending.action}` : undefined} subject={state.pending ? { label: '引擎', value: state.pending.engine.label, detail: `安装版本 ${formatEngineMaintenanceVersion(state.pending.engine.installedVersion)}` } : undefined} impacts={pendingCapability?.interruptsActiveTasks ? [`将中断 ${state.pending?.engine.activeTaskCount} 个活动任务`, '未完成输出可能丢失'] : state.pending?.action === 'install' ? ['只安装固定官方 npm 全局包', '安装后可能仍需在终端完成登录'] : state.pending?.action === 'recheck' ? ['独立检测引擎是否可用', `不会升级或修改 ${engineConfigLabel(state.pending.engine.engineId)} 配置`] : state.pending?.action === 'restart' ? ['重启期间该引擎暂时不可用', '重启后加载当前安装版本'] : ['操作期间该引擎暂时不可用', '升级仅使用适配器确认的官方最新稳定版']} notice={state.pending?.engine.engineId === 'codebuddy' && state.pending.action === 'upgrade' ? { tone: 'info', title: '升级后检测可用性', description: '新会话会使用新版本；验证失败时启动器会尝试回退。' } : state.pending?.engine.engineId === 'codex' && state.pending.action === 'upgrade_and_restart' ? { tone: 'info', title: '升级后需要重启', description: 'Codex app-server 是常驻进程，重启后才会加载新版本。' } : state.pending?.engine.engineId === 'opencode' && state.pending.action === 'upgrade' ? { tone: 'info', title: '升级后按需生效', description: 'OpenCode 为按需启动，升级后新会话使用新版本。' } : undefined} confirmLabel={pendingCapability?.label || '确认'} onCancel={state.cancel} onConfirm={state.confirm} />
  </>;
}

export default function EngineMaintenanceDialog({ requestedEngine, open, mobile, surface, onOpenSession, onClose }: { requestedEngine: EngineRequest | null; open: boolean; mobile: boolean; onOpenSession(id: string): void; surface: 'user_menu' | 'composer'; onClose(): void }) {
  useFeatureView('maintenance',open,surface,'open_engine');
  if (!open) return null;
  return <EngineMaintenanceDialogContent mobile={mobile} requestedEngine={requestedEngine} onOpenSession={onOpenSession} onClose={onClose} />;
}
