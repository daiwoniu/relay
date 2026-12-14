import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import test from 'node:test';
import { EngineRegistry } from '../engine/registry.js';
import { DEFAULT_PROMPT_IDLE_TIMEOUT_MS, OpenCodeAdapter } from '../opencode/adapter.js';
import type { OpenCodeProcessManager } from '../opencode/process-manager.js';
import { presentProcessItem } from '../messages/presenter.js';
import type { EngineEvent } from '../engine/adapter.js';
import { extractReportedFileChanges } from '../messages/file-change-report.js';
import { buildInteractionResponse, createInteractionItem, getPendingApprovalResolution } from '../ws/frontend-interactions.js';

test('切换模型期间停止，下一轮恢复默认模型后才发送', async () => {
  let publish!: (message: unknown) => void;
  let acknowledge!: () => void;
  let actual = 'default';
  const used: string[] = [];
  const transport = {
    state: 'open', onOpen: () => () => {}, onClose: () => () => {}, onError: () => () => {},
    onMessage(callback: typeof publish) { publish = callback; return () => {}; },
    close() {},
    send(message: Record<string, any>) {
      const reply = (result: unknown) => publish({ id: message.id, result });
      queueMicrotask(() => {
        if (message.method === 'initialize') reply({ protocolVersion: 1 });
        if (message.method === 'session/new') reply({ sessionId: 'native', configOptions: [
          { id: 'model', category: 'model', currentValue: actual, options: [{ value: 'chosen' }, { value: 'default' }] },
        ] });
        if (message.method === 'session/set_config_option') {
          actual = message.params.value;
          acknowledge = () => reply({ configOptions: [{ id: 'model', currentValue: actual }] });
          if (actual === 'default') acknowledge();
        }
        if (message.method === 'session/prompt') { used.push(actual); reply({ stopReason: 'end_turn' }); }
      });
    },
  };
  const manager = { getOrCreate: () => transport, touch() {}, setBusy() {}, async release() {} } as unknown as OpenCodeProcessManager;
  const adapter = new OpenCodeAdapter({ acpEngine: 'doubao', manager, getAvailability: () => ({ available: true, code: 'DOUBAO_READY' }) });
  const connection = new EngineRegistry([adapter]).connect('doubao', {
    sessionId: 'relay-session', cwd: process.cwd(), externalSessionId: null,
    onSessionReady: async () => {}, onEvent() {}, onClosed() {},
  });
  try {
    connection.send('first', { preferences: { modelId: 'chosen', reasoningEffort: null } });
    await new Promise<void>(resolve => setImmediate(resolve));
    const stopped = connection.cancel();
    acknowledge();
    await stopped;
    connection.send('second', { preferences: { modelId: 'default', reasoningEffort: null } });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(used, ['default']);
  } finally { await connection.close(); }
});

test('豆包授权只把普通拒绝映射为拒绝，不按选项顺序选中拒绝并停止', () => {
  const { interactions } = new OpenCodeAdapter({ acpEngine: 'doubao' });
  const stop = { kind: 'reject_once', optionId: 'reject_and_stop', name: 'Reject and stop' };
  for (const optionId of ['reject', 'reject_once']) {
    const request = {
      requestId: 19,
      method: 'session/request_permission',
      params: { options: [stop, { kind: 'reject_once', optionId, name: 'Reject' }] },
    };
    const normalized = interactions.normalize(request);
    assert.deepEqual(normalized.availableActions, ['decline', 'cancel']);
    assert.deepEqual(normalized.snapshot.availableDecisions, ['decline', 'cancel']);
    assert.deepEqual(interactions.buildResponse(request, { action: 'decline' }),
      { outcome: { outcome: 'selected', optionId } });
  }

  const stopOnly = { requestId: 20, method: 'session/request_permission', params: { options: [stop] } };
  assert.deepEqual(interactions.normalize(stopOnly).availableActions, ['cancel']);
  assert.deepEqual(interactions.normalize(stopOnly).snapshot.availableDecisions, ['cancel']);
  assert.throws(() => interactions.buildResponse(stopOnly, { action: 'decline' }), /该授权决定当前不可用/);
  assert.deepEqual(interactions.buildResponse(stopOnly, { action: 'cancel' }),
    { outcome: { outcome: 'cancelled' } });
});

test('豆包经 Relay 引擎注册表创建和续接会话，并经 ACP 流式回复和接收权限选择', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const protocol = new EventEmitter();
  const events = new EventEmitter();
  const requests: Array<Record<string, any>> = [];
  const publish = (message: unknown) => protocol.emit('message', message);
  const transport = {
    state: 'open',
    onOpen: () => () => {},
    onError: () => () => {},
    onClose: () => () => {},
    onMessage: (callback: (...args: unknown[]) => void) => {
      protocol.on('message', callback);
      return () => protocol.off('message', callback);
    },
    close() { protocol.removeAllListeners('message'); },
    send(message: Record<string, any>) {
      requests.push(message);
      queueMicrotask(() => {
        if (message.id === 'confirmation' && message.result) {
          t.mock.timers.tick(2);
          protocol.emit('confirmation-response');
        }
        if (message.method === 'initialize') publish({ id: message.id, result: { protocolVersion: 1 } });
        if (message.method === 'session/new') publish({ id: message.id, result: {
          sessionId: 'doubao-native',
          configOptions: [{ id: 'model', category: 'model', currentValue: 'default', options: [{ value: 'chosen' }] }],
        } });
        if (message.method === 'session/load') publish({ id: message.id, result: {} });
        if (message.method === 'session/set_config_option') {
          assert.deepEqual(message.params, { sessionId: 'doubao-native', configId: 'model', value: 'chosen' });
          publish({ id: message.id, result: { configOptions: [{ id: 'model', currentValue: 'actual' }] } });
        }
        if (message.method === 'session/prompt') {
          const update = (value: unknown) => publish({
            method: 'session/update',
            params: { sessionId: 'doubao-native', update: value },
          });
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先' } });
          update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '检查' } });
          update({ sessionUpdate: 'plan', entries: [{ content: '读取说明', status: 'in_progress' }] });
          update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: '读取说明', kind: 'read', status: 'in_progress' });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed', content: [
            { type: 'content', content: { type: 'text', text: '读取结果' } },
          ] });
          update({ sessionUpdate: 'plan', entries: [{ content: '读取说明', status: 'completed' }] });
          publish({ id: 'permission', method: 'session/request_permission', params: {
            sessionId: 'doubao-native',
            options: [
              { kind: 'allow_once', optionId: 'allow_once', name: 'Allow once' },
              { kind: 'reject_once', optionId: 'reject_and_stop', name: 'Reject and stop' },
              { kind: 'reject_once', optionId: 'reject', name: 'Reject' },
            ],
          } });
          publish({ id: 'other-session', method: 'elicitation/create', params: { sessionId: 'another-session', mode: 'form' } });
          protocol.once('confirmation-response', () => {
            const marker = message.params.prompt[0].text.match(/<relay_file_changes_([^>]+)>/);
            assert(marker);
            const report = JSON.stringify({ version: 1, reportedFileChanges: [{ path: 'render.mp4', changeType: 'added' }] });
            for (const text of ['豆包回复<relay_', `file_changes_${marker[1]}>${report}`, `</relay_file_changes_${marker[1]}>`]) {
              update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
            }
            publish({ id: message.id, result: { stopReason: 'end_turn' } });
          });
          publish({ id: 'confirmation', method: 'elicitation/create', params: {
            sessionId: 'doubao-native', mode: 'form', message: 'Has the mock login completed?',
            requestedSchema: { type: 'object', properties: {
              question_1: { type: 'string', oneOf: [{ const: 'option_1', title: 'Done' }, { const: 'option_2', title: 'Cancel' }] },
            } },
          } });
        }
      });
    },
  };
  const manager = { getOrCreate: () => transport, touch() {}, setBusy() {}, async release() {} } as unknown as OpenCodeProcessManager;
  const adapter = new OpenCodeAdapter({ acpEngine: 'doubao', manager, getAvailability: () => ({ available: true, code: 'DOUBAO_READY' }) });
  const registry = new EngineRegistry([adapter]);
  const savedIds: string[] = [];
  const streamed: EngineEvent[] = [];
  const connect = (externalSessionId: string | null) => registry.connect('doubao', {
    sessionId: 'relay-session',
    cwd: process.cwd(),
    externalSessionId,
    onSessionReady: async (id) => { savedIds.push(id); },
    onEvent: (event) => {
      assert.equal(event.engineId, 'doubao');
      streamed.push(event.payload);
      events.emit(event.payload.type, event.payload);
    },
    onClosed() {},
  });
  for (const externalSessionId of [null, 'doubao-native']) {
    const connection = connect(externalSessionId);
    try {
      const turnStart = streamed.length;
      events.once('server_request', request => {
        const normalized = adapter.interactions.normalize(request);
        connection.respondToInteraction(request.requestId, buildInteractionResponse(adapter.interactions, request, {
          type: 'respond_interaction', sessionId: 'relay-session', operationId: 'permission-response',
          interactionId: normalized.id, action: 'decline',
        }));
        events.once('server_request', request => {
          const normalized = adapter.interactions.normalize(request);
          assert.deepEqual(normalized.availableActions, ['submit', 'decline', 'cancel']);
          assert.equal(normalized.autoApprovable, false);
          const details = presentProcessItem(createInteractionItem(normalized, request.method))?.details;
          assert.equal(details?.interactionKind, 'mcp_elicitation');
          assert.deepEqual(details?.requestedSchema, { type: 'object', properties: {
            question_1: { type: 'string', oneOf: [{ const: 'option_1', title: 'Done' }, { const: 'option_2', title: 'Cancel' }] },
          } });
          assert.equal(getPendingApprovalResolution(request.method, 'submit'), 'submitted');
          // 回包后跨过原来的截止时间，覆盖重新计时后等待模型输出的窗口。
          t.mock.timers.tick(DEFAULT_PROMPT_IDLE_TIMEOUT_MS - 1);
          connection.respondToInteraction(request.requestId, buildInteractionResponse(adapter.interactions, request, {
            type: 'respond_interaction', sessionId: 'relay-session', operationId: 'confirmation-response',
            interactionId: normalized.id, action: 'submit', formData: { question_1: 'option_1' },
          }));
        });
      });
      const reply = once(events, 'message_complete');
      connection.send('测试 ACP', externalSessionId ? undefined : { preferences: { modelId: 'chosen', reasoningEffort: null } });
      assert.equal((await reply)[0].content, '豆包回复');
      const turn = streamed.slice(turnStart);
      if (!externalSessionId) {
        const models = turn.flatMap(event => event.type === 'model_info' ? [event.model] : []);
        assert.equal(models.at(-1), 'actual');
      }
      assert.deepEqual(turn.flatMap(event => event.type === 'delta' && event.phase === 'final_answer' ? [event.content] : []), ['豆包回复']);
      assert.deepEqual(turn.flatMap(event => event.type === 'item_complete' ? extractReportedFileChanges(event.item) : []),
        [{ path: 'render.mp4', changeType: 'added' }]);
      const thoughts = turn.filter((event): event is Extract<EngineEvent, { type: 'delta' }> =>
        event.type === 'delta' && event.phase === 'commentary');
      assert.deepEqual(thoughts.map(event => event.content), ['先', '检查']);
      assert.equal(new Set(thoughts.map(event => event.itemId)).size, 1);
      const plans = turn.flatMap(event => (event.type === 'item_start' || event.type === 'item_complete') && event.item.type === 'plan' ? [event.item] : []);
      assert.equal(plans.length, 2);
      assert.equal(plans[0].id, plans[1].id);
      assert.deepEqual(plans.map(item => presentProcessItem(item)?.details.plan), [
        [{ step: '读取说明', status: 'inProgress' }],
        [{ step: '读取说明', status: 'completed' }],
      ]);
      const completedTool = turn.find(event => event.type === 'item_complete' && event.item.id === 'read');
      assert(completedTool?.type === 'item_complete');
      assert.equal(presentProcessItem(completedTool.item)?.details.output, '读取结果');
    } finally { connection.close(); }
  }
  assert.deepEqual(savedIds, ['doubao-native', 'doubao-native']);
  assert.deepEqual(requests.filter(request => request.method?.startsWith('session/')).map(request => request.method),
    ['session/new', 'session/set_config_option', 'session/prompt', 'session/load', 'session/prompt']);
  assert.deepEqual(requests.filter(request => request.id === 'permission').map(request => request.result), [
    { outcome: { outcome: 'selected', optionId: 'reject' } },
    { outcome: { outcome: 'selected', optionId: 'reject' } },
  ]);
  assert.deepEqual(requests.filter(request => request.id === 'other-session').map(request => request.error?.code), [-32602, -32602]);
  for (const request of requests.filter(request => request.method === 'initialize')) {
    assert.deepEqual(request.params.clientCapabilities.elicitation, { form: {} });
  }
  assert.deepEqual(requests.filter(request => request.id === 'confirmation').map(request => request.result), [
    { action: 'accept', content: { question_1: 'option_1' } },
    { action: 'accept', content: { question_1: 'option_1' } },
  ]);
});
