import assert from 'node:assert/strict';
import test from 'node:test';
import { getEngineMaintenanceSendError, getPendingActionKind, resolveInteractionSessionStatus } from './frontend-runtime-policy.js';
import type { SessionRuntime } from '../engine/runtime.js';
import { DESKTOP_BROWSER_HANDOFF } from '../browser/handoff-guidance.js';

test('维护提示使用会话实际引擎的显示名称', () => {
  assert.equal(getEngineMaintenanceSendError('maintenance', 'doubao')?.message, '豆包 正在维护，请稍后再发送消息');
});

test('处理单个交互后依据剩余请求汇总状态，停止状态优先', () => {
  const runtime = { isStopping: false, isRecovering: false, pendingInteractions: new Map() } as unknown as SessionRuntime;
  runtime.pendingInteractions.set('approval', { request: { method: 'item/commandExecution/requestApproval' }, interaction: { kind: 'command' } } as never);
  runtime.pendingInteractions.set('question', { request: { method: 'item/tool/requestUserInput' }, interaction: { kind: 'user_input' } } as never);
  assert.equal(getPendingActionKind(runtime), 'mixed');
  runtime.pendingInteractions.delete('approval');
  assert.equal(resolveInteractionSessionStatus(runtime), 'awaiting_action');
  assert.equal(getPendingActionKind(runtime), 'input');
  runtime.pendingInteractions.set('desktop', { request: { method: DESKTOP_BROWSER_HANDOFF }, interaction: { kind: 'user_input', desktopAction: true } } as never);
  assert.equal(getPendingActionKind(runtime), 'mixed');
  runtime.pendingInteractions.delete('question');
  assert.equal(getPendingActionKind(runtime), 'desktop');
  runtime.isStopping = true;
  assert.equal(resolveInteractionSessionStatus(runtime), 'stopping');
  runtime.isStopping = false;
  runtime.pendingInteractions.clear();
  assert.equal(resolveInteractionSessionStatus(runtime), 'processing');
  assert.equal(getPendingActionKind(runtime), null);
  runtime.isRecovering = true;
  assert.equal(resolveInteractionSessionStatus(runtime), 'recovering');
});
