import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpenCodeAdapter, openCodeInteractionAdapter } from './adapter.js';
import type { EngineEvent } from '../engine/adapter.js';
import { EngineRegistry } from '../engine/registry.js';
import { RELAY_HOST_CONTEXT } from '../engine/host-context.js';

test('ACP 宿主说明不重复，成功和失败回合使用已保存步骤，缺步骤时不误记上下文', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'relay-opencode-usage-'));
  const filename = join(directory, 'opencode.db');
  const upstream = new DatabaseSync(filename);
  upstream.exec(`CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,time_created INTEGER,data TEXT);`);
  const addMessage = upstream.prepare('INSERT INTO message VALUES(?,?,?,?)');
  const addPart = upstream.prepare('INSERT INTO part VALUES(?,?,?,?,?)');
  const upstreamId = 'oc-host-session';
  const events: EngineEvent[] = [];
  const listeners = new Set<(message: any) => void>();
  const prompts: string[] = [];
  const marks: string[] = [];
  const transport = {
    state: 'open',
    onOpen: () => () => {}, onError: () => () => {}, onClose: () => () => {},
    onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    close() {}, terminate() {}, async closeAndWait() {}, diagnostic: () => '',
    send(message: any) {
      if (!message.method) return;
      queueMicrotask(() => {
        let result: unknown = {};
        if (message.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} };
        if (message.method === 'session/new') result = { sessionId: 'oc-host-session' };
        if (message.method === 'session/prompt') {
          const text = message.params.prompt[0].text;
          prompts.push(text);
          if (prompts.length === 1) {
            addMessage.run('prompt', upstreamId, 10, '{"role":"user"}');
            addPart.run('prompt-text', upstreamId, 'prompt', 10, JSON.stringify({ type:'text', text }));
            addMessage.run('reply', upstreamId, 11, '{"role":"assistant","parentID":"prompt","modelID":"actual"}');
            const usage = JSON.stringify({ type:'step-finish', tokens: { input: 6, output: 7, reasoning: 3, cache:{read:2,write:1}, total:19 } });
            addPart.run('step-1', upstreamId, 'reply', 12, usage);
            addPart.run('step-2', upstreamId, 'reply', 13, usage);
          }
          if (prompts.length === 3) {
            addMessage.run('failed-prompt', upstreamId, 20, '{"role":"user"}');
            addPart.run('failed-text', upstreamId, 'failed-prompt', 20, JSON.stringify({ type:'text', text }));
            addMessage.run('partial-reply', upstreamId, 21, '{"role":"assistant","parentID":"failed-prompt","modelID":"actual"}');
            addPart.run('step-before-error', upstreamId, 'partial-reply', 22, JSON.stringify({
              type:'step-finish',tokens:{input:8,output:4,reasoning:1,cache:{read:2,write:0},total:15},
            }));
            for (const listener of listeners) listener({ id:message.id, error:{code:-32603,message:'synthetic provider error'} });
            return;
          }
          for (const listener of listeners) listener({ method: 'session/update', params: {
            sessionId: upstreamId, update: { sessionUpdate: 'usage_update', used: 900, size: 2000 },
          } });
          for (const listener of listeners) listener({ method: 'session/update', params: {
            sessionId: 'oc-host-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回复' } },
          } });
          assert.deepEqual(marks, prompts.length === 1 ? [] : ['oc-host-session']);
          result = { stopReason: 'end_turn' };
        }
        for (const listener of listeners) listener({ id: message.id, result });
      });
    },
  };
  const adapter = new OpenCodeAdapter({
    usageDatabase: filename,
    getAvailability: () => ({ available: true, code: 'AVAILABLE' }),
    manager: { getOrCreate: () => transport, setBusy() {}, touch() {}, async release() {} } as never,
  });
  const connection = new EngineRegistry([adapter]).connect('opencode', {
    sessionId: 'relay', externalSessionId: null, cwd: 'D:/ws',
    hostContext: { delivered: false, onDelivered: (id) => { marks.push(id); } },
    onSessionReady() {}, onEvent(event) { events.push(event.payload); }, onClosed() {},
  });
  try {
    connection.send('用户原文');
    for (let index = 0; index < 30 && marks.length === 0; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(marks, ['oc-host-session']);
    assert.equal(prompts[0], `${RELAY_HOST_CONTEXT}\n\n用户原文`);
    const usageIndex = events.findIndex(event => event.type === 'token_usage');
    assert(usageIndex >= 0 && usageIndex < events.findIndex(event => event.type === 'message_complete'));
    const usage = events[usageIndex]!;
    assert(usage.type === 'token_usage');
    assert.deepEqual(usage.usage, { inputTokens:18, cachedInputTokens:4, outputTokens:20, reasoningOutputTokens:6, totalTokens:38, modelContextWindow:2000 });
    assert.deepEqual(usage.openCodeSteps?.map(step => step.stepId), ['step-1','step-2']);
    connection.send('第二轮');
    for (let index = 0; index < 30 && events.filter(event => event.type === 'message_complete').length < 2; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(prompts[1], '第二轮');
    const messages = events.filter(event => event.type === 'message_complete');
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.usage, undefined);
    assert.equal(events.filter(event => event.type === 'token_usage').length, 1);
    const failureStart = events.length;
    connection.send('第三轮');
    for (let index = 0; index < 30 && events.at(-1)?.type !== 'error'; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    const failureEvents = events.slice(failureStart);
    assert.deepEqual(failureEvents.map(event => event.type), ['request_forwarded','turn_start','token_usage','error']);
    const partial = failureEvents[2];
    assert(partial?.type === 'token_usage');
    assert.equal(partial.usage.outputTokens,5);
    assert.deepEqual(partial.openCodeSteps?.map(step => step.stepId), ['step-before-error']);
  } finally {
    connection.close();
    upstream.close();
    rmSync(directory, { recursive:true, force:true });
  }
});

test('OpenCode interactions 分面按 kind 与 rawInput 标准化权限请求', () => {
  const interactions = new OpenCodeAdapter().interactions;
  const normalized = interactions.normalize({
    requestId: 1,
    method: 'session/request_permission',
    params: {
      toolCall: {
        toolCallId: 'tool-1',
        title: 'bash',
        kind: 'execute',
        rawInput: { command: 'npm test', description: '运行测试' },
      },
      options: [
        { kind: 'allow_once', optionId: 'once-id', name: 'Allow' },
        { kind: 'allow_always', optionId: 'always-id', name: 'Always Allow' },
        { kind: 'reject_once', optionId: 'reject-id', name: 'Reject' },
      ],
    },
  });

  assert.equal(normalized.kind, 'command');
  assert.equal(normalized.autoApprovable, true);
  assert.deepEqual(normalized.availableActions, ['accept_once', 'accept_for_session', 'decline', 'cancel']);
  assert.deepEqual(normalized.snapshot.rawInput, { command: 'npm test', description: '运行测试' });
  assert.doesNotMatch(JSON.stringify(normalized.snapshot), /password|accessToken|secret|tool-1|once-id|always-id|reject-id/);
});

test('OpenCode interactions 分面分类文件、一般权限、用户输入和 unknown', () => {
  const normalizePermission = (toolCall: Record<string, unknown>) => openCodeInteractionAdapter.normalize({
    requestId: 1,
    method: 'session/request_permission',
    params: { toolCall, options: [] },
  });

  assert.equal(normalizePermission({ kind: 'edit', rawInput: { filePath: 'a.ts' } }).kind, 'file');
  assert.equal(normalizePermission({ kind: 'edit', rawInput: { path: 'a.ts' } }).kind, 'file');
  assert.equal(normalizePermission({ kind: 'execute', rawInput: { command: 'ls' } }).kind, 'command');
  assert.equal(normalizePermission({ kind: 'other', rawInput: {} }).kind, 'permissions');
  assert.equal(normalizePermission({ kind: 'other', title: 'webfetch' }).kind, 'permissions');

  const userInput = openCodeInteractionAdapter.normalize({ requestId: 2, method: 'session/request_user_input', params: { message: '请选择' } });
  const unknown = openCodeInteractionAdapter.normalize({ requestId: 3, method: 'future/request', params: {} });
  assert.equal(userInput.kind, 'user_input');
  assert.deepEqual(userInput.availableActions, ['submit', 'cancel']);
  assert.equal(unknown.kind, 'unknown');
  assert.deepEqual(unknown.availableActions, []);
});

test('OpenCode interactions 分面按 ACP optionId 构造响应且拒绝不支持动作', () => {
  const permission = {
    requestId: 1,
    method: 'session/request_permission' as const,
    params: {
      toolCall: { kind: 'execute', rawInput: { command: 'npm test' } },
      options: [
        { kind: 'allow_once', optionId: 'once-id', name: 'Allow' },
        { kind: 'allow_always', optionId: 'always-id', name: 'Always Allow' },
        { kind: 'reject_once', optionId: 'reject-id', name: 'Reject' },
      ],
    },
  };

  assert.deepEqual(openCodeInteractionAdapter.buildResponse(permission as never, { action: 'accept_once' } as never), { outcome: { outcome: 'selected', optionId: 'once-id' } });
  assert.deepEqual(openCodeInteractionAdapter.buildResponse(permission as never, { action: 'accept_for_session' } as never), { outcome: { outcome: 'selected', optionId: 'always-id' } });
  assert.deepEqual(openCodeInteractionAdapter.buildResponse(permission as never, { action: 'decline' } as never), { outcome: { outcome: 'selected', optionId: 'reject-id' } });
  assert.deepEqual(openCodeInteractionAdapter.buildResponse(permission as never, { action: 'cancel' } as never), { outcome: { outcome: 'cancelled' } });
  assert.throws(() => openCodeInteractionAdapter.buildResponse({ ...permission, params: { toolCall: {}, options: [] } } as never, { action: 'accept_once' } as never), /不可用/);

  const userInput = { requestId: 2, method: 'session/request_user_input' as const, params: { message: '请选择' } };
  assert.deepEqual(openCodeInteractionAdapter.buildResponse(userInput as never, { action: 'submit', answers: { q1: ['yes'] } } as never), { answers: { q1: ['yes'] } });
  assert.deepEqual(openCodeInteractionAdapter.buildResponse(userInput as never, { action: 'cancel' } as never), { outcome: { outcome: 'cancelled' } });
  assert.throws(() => openCodeInteractionAdapter.buildResponse({ requestId: 3, method: 'future/request', params: {} } as never, { action: 'cancel' } as never), /暂不支持/);
});
