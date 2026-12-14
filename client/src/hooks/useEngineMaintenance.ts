import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import {tracker} from '../analytics/tracker';
import {featureAction} from '../analytics/features';
import type { EngineId, EngineMaintenanceAction, EngineMaintenanceOperationDto, EngineMaintenanceResponseDto, EngineMaintenanceStatusDto } from '../generated/relay-contracts';
import { checkEngineMaintenanceLatest, abortEngineMaintenanceOperation, confirmEngineMaintenance, getEngineMaintenance, getEngineMaintenanceOperation, reserveEngineMaintenance } from '../api/engine-maintenance';
import { clearExpiredOperation, pollEngineMaintenanceOperation, recoverRememberedEngineMaintenanceOperation, rememberEngineMaintenanceOperation } from '../recovery/engine-maintenance-operation';
import { disconnectMaintenanceOutput, emptyMaintenanceOutputState, receiveMaintenanceOutput } from '../recovery/maintenance-output-state';
import { useEngineModelsStore } from '../stores/engine-models';
import { getEngineConcurrency } from '../api/engine-concurrency';
import { useEngineConcurrencyStore } from '../stores/engine-concurrency';

const synchronizedOperations = new Map<EngineId, string>();

async function syncCompleted(terminal: EngineMaintenanceOperationDto, signal: AbortSignal) {
  if (terminal.status === 'completed' && !signal.aborted) {
    const { engineId, operationId } = terminal;
    if (synchronizedOperations.get(engineId) === operationId) return;
    useEngineModelsStore.getState().invalidate(terminal.engineId);
    const before = useEngineConcurrencyStore.getState();
    try {
      const concurrency = await getEngineConcurrency(signal);
      const current = useEngineConcurrencyStore.getState();
      if (signal.aborted || current.savingResourceKeys.length ||
        before.concurrencyByResourceKey !== current.concurrencyByResourceKey) return;
      current.replaceConcurrencySnapshot(concurrency);
      synchronizedOperations.set(engineId, operationId);
    } catch {
      // 保留维护成功结果，重新打开时可重试同步。
    }
  }
}

export function useEngineMaintenance(enabled: boolean, engineId: EngineId) {
  const { user } = useAuth();
  const [snapshot, setSnapshot] = useState<EngineMaintenanceResponseDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState<EngineId | null>(null);
  const [pending, setPending] = useState<{ engine: EngineMaintenanceStatusDto; action: EngineMaintenanceAction } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [tracking, setTracking] = useState(false);
  const [operation, setOperation] = useState<EngineMaintenanceOperationDto | null>(null);
  const [aborting, setAborting] = useState(false);
  const [operationOutput, setOperationOutput] = useState(emptyMaintenanceOutputState);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [checkSummary, setCheckSummary] = useState('');
  const checkRef = useRef<AbortController | null>(null);
  const recoveryRef = useRef<AbortController | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const operationAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    checkRef.current?.abort();
    operationAbortRef.current?.abort();
  }, [user?.id]);
  const refresh = useCallback(async (quiet = false) => {
    if (checkRef.current || (quiet && abortRef.current)) return;
    const controller = new AbortController(); abortRef.current?.abort(); abortRef.current = controller;
    setLoading(true);
    if (!quiet) { setError(null); setCheckSummary(''); }
    try {
      const snapshot = await getEngineMaintenance(controller.signal);
      if (!controller.signal.aborted) {
        setRefreshError(null);
        setSnapshot(snapshot);
        setUpdatedAt(Date.now());
      }
    }
    catch (next) { if (!controller.signal.aborted) setRefreshError(next instanceof Error ? next.message : '读取引擎维护状态失败'); }
    finally { if (abortRef.current === controller) { abortRef.current = null; setLoading(false); } }
  }, []);
  useEffect(() => { if (enabled) void refresh(); return () => { abortRef.current?.abort(); }; }, [enabled, refresh]);
  useEffect(() => {
    if (!enabled || tracking || pending || submitting) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh(true);
    }, 60000);
    return () => window.clearInterval(timer);
  }, [enabled, tracking, pending, submitting, refresh]);

  const checkLatest = useCallback(async (target?: EngineId) => {
    if (!snapshot || checkRef.current || abortRef.current) return;
    const controller = new AbortController();
    checkRef.current = controller;
    const targets = snapshot.engines.filter(item => !target || item.engineId === target);
    const failed: string[] = [];
    let updates = 0;
    setCheckSummary('');
    setError(null);
    try {
      for (const item of targets) {
        if (controller.signal.aborted) return;
        setChecking(item.engineId);
        try {
          const next = await checkEngineMaintenanceLatest(item.engineId, controller.signal);
          if (controller.signal.aborted) return;
          if (next.latestCheckStatus !== 'success') failed.push(item.label);
          else if (next.updateAvailable) updates++;
          setSnapshot(current => current && ({ ...current, engines: current.engines.map(entry => entry.engineId === item.engineId ? next : entry) }));
        } catch {
          if (controller.signal.aborted) return;
          failed.push(item.label);
        }
      }
      const result = target ? targets[0]?.label : '全部引擎';
      setCheckSummary(`${result} · 已检查 ${targets.length} 项，${updates} 项可更新`
        + (failed.length ? `，未能确认：${failed.join('、')}` : ''));
    } finally {
      if (checkRef.current === controller) {
        checkRef.current = null;
        setChecking(null);
      }
    }
  }, [snapshot]);
  const trackOperation = useCallback(async (reserved: EngineMaintenanceOperationDto, resumed = false) => {
    const controller = new AbortController(); operationAbortRef.current?.abort(); operationAbortRef.current = controller;
    setTracking(true);
    setOperation(resumed ? reserved : { ...reserved, status: 'processing', message: '维护操作正在执行' });
    setOperationOutput(resumed ? receiveMaintenanceOutput(emptyMaintenanceOutputState(), reserved.output) : emptyMaintenanceOutputState());
    try {
      const terminal = await pollEngineMaintenanceOperation({
        signal: controller.signal,
        probe: (signal) => getEngineMaintenanceOperation(reserved.operationId, signal),
        onOperation: (next) => {
          setOperation(next);
          setOperationOutput((current) => receiveMaintenanceOutput(current, next.output));
        },
        onDisconnected: () => setOperationOutput(disconnectMaintenanceOutput),
      });
      if (controller.signal.aborted) return;
      if (!terminal) {
        setError('进度跟踪超时，操作可能仍在执行。请重新获取维护进度。');
      } else {
        setOperation(terminal);
        await syncCompleted(terminal, controller.signal);
        if (controller.signal.aborted) return;
      }
      await refresh(true);
    } catch (next) {
      if (controller.signal.aborted) return;
      if (user?.id && clearExpiredOperation(next, typeof sessionStorage === 'undefined' ? undefined : sessionStorage, user.id, reserved)) {
        setOperation(null);
        setOperationOutput(emptyMaintenanceOutputState());
        useEngineModelsStore.getState().invalidate(reserved.engineId);
        await refresh();
        if (!controller.signal.aborted) setError('维护记录已过期，无法确认操作结果。请核对引擎状态和版本。');
      } else {
        setError(next instanceof Error ? next.message : '读取引擎维护结果失败');
      }
    } finally {
      if (operationAbortRef.current === controller) {
        operationAbortRef.current = null;
        setTracking(false);
      }
    }
  }, [refresh, user?.id]);
  useEffect(() => {
    if (!enabled || !user?.id) return;
    if (operationAbortRef.current) return;
    setTracking(false);
    setOperation(null);
    setOperationOutput(emptyMaintenanceOutputState());
    setError(null);
    const controller = new AbortController();
    recoveryRef.current = controller;
    const storage = typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
    void recoverRememberedEngineMaintenanceOperation({
      storage, userId: user.id, engineId,
      probe: getEngineMaintenanceOperation, signal: controller.signal,
    }).then((remembered) => {
      if (controller.signal.aborted || !remembered) return;
      if (remembered.status === 'completed' || remembered.status === 'failed') {
        setOperation(remembered);
        void syncCompleted(remembered, controller.signal);
        setOperationOutput(receiveMaintenanceOutput(emptyMaintenanceOutputState(), remembered.output));
      } else {
        void trackOperation(remembered, true);
      }
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '读取维护进度失败');
    });
    return () => controller.abort();
  }, [enabled, engineId, user?.id, trackOperation]);
  const confirm = useCallback(async () => {
    if (!pending || submitting || tracking) return;
    featureAction('maintenance','confirm','admin');
    recoveryRef.current?.abort();
    setSubmitting(true); setError(null);
    try {
      const capability = pending.engine.actions.find((item) => item.action === pending.action);
      const operation = await reserveEngineMaintenance(pending.engine.engineId, pending.action, capability?.interruptsActiveTasks === true);
      tracker.action({feature:'maintenance',action:pending.action,surface:'admin',engine:pending.engine.engineId,operationId:operation.operationId});
      if (user?.id) rememberEngineMaintenanceOperation(typeof sessionStorage === 'undefined' ? undefined : sessionStorage, user.id, operation);
      await confirmEngineMaintenance(operation.operationId, operation.engineId, operation.action);
      setPending(null);
      void trackOperation(operation);
    } finally { setSubmitting(false); }
  }, [pending, submitting, tracking, trackOperation, user?.id]);
  const abort = useCallback(async () => {
    if (!operation || operation.status !== 'processing') return;
    tracker.action({feature:'maintenance',action:'abort',surface:'admin',engine:operation.engineId});setAborting(true); setError(null);
    try {
      await abortEngineMaintenanceOperation(operation.operationId);
    } catch (next) {
      setError(next instanceof Error ? next.message : '中止维护操作失败');
    } finally {
      setAborting(false);
      // 超时后仍允许请求中止，此时需要恢复轮询，确认实际结果。
      if (!tracking && !operationAbortRef.current) void trackOperation(operation, true);
    }
  }, [operation, tracking, trackOperation]);
  return { snapshot, loading, checking, updatedAt, checkSummary, pending, submitting, tracking, aborting, operation, operationOutput: operationOutput.snapshot, operationOutputDisconnected: operationOutput.disconnected, error: error ?? refreshError, refresh, checkLatest, request: (engine: EngineMaintenanceStatusDto, action: EngineMaintenanceAction) => {recoveryRef.current?.abort(); featureAction('maintenance','select_action','admin'); setOperation(null); setOperationOutput(emptyMaintenanceOutputState()); setPending({ engine, action }); }, cancel: () => {featureAction('maintenance','cancel','admin');setPending(null);}, confirm, abort, resume: () => {
    if (!operation || operationAbortRef.current) return;
    featureAction('maintenance', 'refresh', 'admin');
    setError(null);
    void trackOperation(operation, true);
  } };
}
